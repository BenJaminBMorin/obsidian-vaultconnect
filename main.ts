import { Plugin, Notice, TFile, TAbstractFile, Menu } from 'obsidian';
import { isIgnoredPath, isSafeServerPath } from './src/utils/helpers';
import { io, Socket } from 'socket.io-client';
import { SyncService, SyncMode } from './src/services/SyncService';
import { FileSyncService } from './src/services/FileSyncService';
import { LargeFileService, UploadProgress } from './src/services/LargeFileService';
import { ConflictService } from './src/services/ConflictService';
import { SyncLogService } from './src/services/SyncLogService';
import { EmptyFolderService } from './src/services/EmptyFolderService';
import { SyncLogModal } from './src/ui/SyncLogModal';
import { UploadProgressModal } from './src/ui/UploadProgressModal';
import { ConflictListView, CONFLICT_LIST_VIEW_TYPE } from './src/ui/ConflictListView';
import { ConflictResolutionModal } from './src/ui/ConflictResolutionModal';
import { SearchModal } from './src/ui/SearchModal';
import { CopyMoveModal } from './src/ui/CopyMoveModal';
import { APIClient } from './src/api/APIClient';
import { EventBus, EVENTS } from './src/core/EventBus';
import { StorageManager } from './src/core/StorageManager';
import { showConfirmationModal } from './src/ui/ConfirmationModal';
import { InitialSyncService } from './src/services/InitialSyncService';
import { logger, LogLevel } from './src/utils/logger';
import { VaultService } from './src/services/VaultService';
import { AuthService } from './src/services/AuthService';
import { PluginSettings } from './src/types';
import { DEFAULT_SETTINGS } from './src/utils/constants';
import { VaultSyncSettingTab } from './src/ui/SettingsTab';

// Event data types
interface SyncEventData {
	file_path: string;
	operation: 'create' | 'modify' | 'delete' | 'rename';
	device_id?: string;
	old_path?: string;
	hash?: string;
	timestamp?: string;
}

interface ConflictEventData {
	file_path: string;
	local_hash: string;
	remote_hash: string;
}

export default class VaultSyncPlugin extends Plugin {
	settings: PluginSettings;
	socket: Socket | null = null;
	statusBarItem: HTMLElement;
	ribbonIconEl: HTMLElement | null = null;
	isConnected: boolean = false;
	isSyncing: boolean = false;
	// Notification batching
	private notificationBatch: Map<string, { files: string[], timeout: NodeJS.Timeout }> = new Map();
	private readonly BATCH_DELAY_MS = 3000; // 3 second delay for batching

	// Suppress notifications during initial connection/reconnection
	private suppressNotifications: boolean = false;

	// Pause sync while settings tab is open
	syncPaused: boolean = false;

	// Services
	apiClient: APIClient | null = null; // Public for settings tab
	private eventBus: EventBus | null = null;
	private storage: StorageManager | null = null;
	private syncService: SyncService | null = null;
	private fileSyncService: FileSyncService | null = null;
	private largeFileService: LargeFileService | null = null;
	vaultService: VaultService | null = null; // Public for settings tab
	private conflictService: ConflictService | null = null;
	private syncLogService: SyncLogService | null = null;
	private emptyFolderService: EmptyFolderService | null = null;
	initialSyncService: InitialSyncService | null = null; // Public for SettingsTab access
	authService: AuthService | null = null; // Public for SettingsTab access
	
	// Upload progress tracking
	private uploadProgressModal: UploadProgressModal | null = null;
	private uploadStatusBarItem: HTMLElement | null = null;

	// Track recently uploaded files to detect our own sync_event echoes
	// Key: file path, Value: timestamp of upload completion
	private recentUploads: Map<string, number> = new Map();
	private readonly UPLOAD_ECHO_WINDOW_MS = 10000; // 10 second window to detect echoes
	private recentUploadsCleanupInterval: NodeJS.Timeout | null = null;

	async onload() {
		await this.loadSettings();

		// Initialize logger with user's log level
		logger.setLevel(this.settings.logLevel as LogLevel);
		logger.info('VaultConnect plugin loading...');

		// Generate device ID if not exists
		if (!this.settings.deviceId) {
			this.settings.deviceId = `obsidian-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
			await this.saveSettings();
		}

		// Initialize services
		this.initializeServices();

		// Restore auth state from storage (API key persists across reloads)
		if (this.authService) {
			await this.authService.initialize();
		}

		// Add status bar item
		this.statusBarItem = this.addStatusBarItem();
		this.updateStatusBar('disconnected');

		// Register conflict list view
		this.registerView(
			CONFLICT_LIST_VIEW_TYPE,
			(leaf) => new ConflictListView(leaf, this.conflictService!)
		);

		// Add ribbon icon with menu
		this.ribbonIconEl = this.addRibbonIcon('sync', 'Vaultconnect', (evt: MouseEvent) => {
			this.showSyncMenu(evt);
		});
		this.updateRibbonIcon();

		// Add settings tab
		this.addSettingTab(new VaultSyncSettingTab(this.app, this));

		// Register file events
		this.registerFileEvents();

		// Register context menus (copy/move to vault)
		this.registerContextMenus();

		// Register all commands
		this.registerCommands();

		// Connect if settings are configured
		const activeVaultId = this.settings.selectedVaultId || this.settings.vaultId;
		if (this.settings.apiKey && activeVaultId && this.settings.autoSync) {
			await this.connect();
		}

		logger.info('VaultConnect plugin loaded');
	}

	/**
	 * Initialize services
	 */
	private initializeServices(): void {
		// Initialize core services
		this.eventBus = new EventBus();
		this.storage = new StorageManager(this);

		// Initialize auth service
		this.authService = new AuthService(this, this.eventBus);

		this.apiClient = new APIClient(this.authService, this.settings.apiBaseURL || this.settings.apiUrl);
		// Pass the persistent device ID so every authenticated REST request
		// carries an X-Device-Id header — server uses this to attribute
		// activity to a specific device in logs and the devices table.
		this.apiClient.setDeviceId(this.settings.deviceId);

		// Initialize vault service
		this.vaultService = new VaultService(
			this,
			this.apiClient,
			this.storage,
			this.eventBus
		);

		// Initialize sync log service
		this.syncLogService = new SyncLogService(this.eventBus, this.storage);

		// Initialize empty-folder cleanup helper
		this.emptyFolderService = new EmptyFolderService(this.app.vault);

		// Initialize large file service for chunked uploads
		this.largeFileService = new LargeFileService(
			this.apiClient,
			this.eventBus,
			{
				chunkSize: this.settings.chunkSize,
				largeFileThreshold: 5 * 1024 * 1024, // 5MB threshold
				maxConcurrentChunks: 3,
				retryAttempts: 3,
				retryDelayMs: 1000
			}
		);

		// Initialize file sync service (used by both SyncService and InitialSyncService)
		this.fileSyncService = new FileSyncService(
			this.app.vault,
			this.apiClient,
			this.eventBus,
			this.storage,
			this.largeFileService
		);

		// Initialize conflict service (shares FileSyncService to keep in-memory state in sync)
		this.conflictService = new ConflictService(
			this.app.vault,
			this.apiClient,
			this.eventBus,
			this.storage,
			this.fileSyncService
		);

		// Initialize sync service — share the FileSyncService instance
		// so hash maps stay in sync between downloads and uploads
		this.syncService = new SyncService(
			this.app.vault,
			this.apiClient,
			this.eventBus,
			this.storage,
			{
				mode: this.settings.syncMode,
				autoSync: this.settings.autoSync,
				includedFolders: this.settings.includedFolders,
				excludedFolders: this.settings.excludedFolders,
				configDir: this.app.vault.configDir,
				debounceDelay: 1000,
				maxRetries: 3,
				retryDelayMs: 1000,
				maxRetryDelayMs: 30000,
				maxConcurrent: 5
			},
			this.fileSyncService  // Share instance so hash maps stay consistent
		);

		// Plumb the persistent device ID — SyncService uses it for the
		// per-device inventory ack endpoint (so the server can tell us
		// what files we should have).
		this.syncService.setDeviceId(this.settings.deviceId);

		// vault.rename, not fileManager.renameFile: the device that renamed already rewrote and uploaded
		// its links, and rewriting our possibly older copies here could overwrite those on the server.
		this.fileSyncService.setRenameFileFn(
			(file, newPath) => this.app.vault.rename(file, newPath),
			(file) => this.app.fileManager.trashFile(file)
		);

		// Initialize initial sync service
		this.initialSyncService = new InitialSyncService(
			this.app,
			this.apiClient,
			this.fileSyncService, // Use the dedicated FileSyncService instance
			this.storage,
			this.eventBus,
			{
				excludedFolders: this.settings.excludedFolders
			}
		);

		// Setup upload progress handlers
		this.setupUploadProgressHandlers();

		// Track recent uploads to detect our own sync_event echoes
		this.eventBus.on(EVENTS.SYNC_COMPLETED, (result: { path?: string; operation?: string }) => {
			if (result?.path && result?.operation === 'upload') {
				this.recentUploads.set(result.path, Date.now());
			}
		});

		// When a file is deleted or renamed (i.e. moved to a new folder), the
		// source folder may now be empty. If the user opted into auto-cleanup,
		// walk up from that folder and remove any empty ancestors. Filtered to
		// delete/rename so we don't fire on every create/modify event.
		this.eventBus.on(EVENTS.FILE_SYNCED, (event: { path: string; oldPath?: string; action: string }) => {
			if (!this.settings.autoDeleteEmptyFolders || !this.emptyFolderService) return;
			if (event.action !== 'delete' && event.action !== 'rename') return;
			const sourcePath = event.action === 'rename' ? (event.oldPath ?? event.path) : event.path;
			void this.emptyFolderService.pruneEmptyAncestors(sourcePath).then(removed => {
				if (removed > 0) {
					logger.debug(`[EmptyFolders] Auto-cleaned ${removed} empty folder(s) above ${sourcePath}`);
				}
			});
		});

		// Periodic TTL-based cleanup of stale recentUploads entries (every 30s)
		this.recentUploadsCleanupInterval = setInterval(() => {
			const cutoff = Date.now() - this.UPLOAD_ECHO_WINDOW_MS;
			for (const [path, time] of this.recentUploads) {
				if (time < cutoff) this.recentUploads.delete(path);
			}
		}, 30000);

		logger.debug('Services initialized');
	}

	/**
	 * Setup upload progress event handlers
	 */
	private setupUploadProgressHandlers(): void {
		if (!this.eventBus) return;

		// Handle upload started
		this.eventBus.on(EVENTS.UPLOAD_STARTED, (data: { uploadId: string; filePath: string }) => {
			logger.debug(`[Upload] Started: ${data.filePath}`);
		});

		// Handle upload progress
		this.eventBus.on(EVENTS.UPLOAD_PROGRESS, (progress: UploadProgress) => {
			this.updateUploadProgress(progress);
		});

		// Handle upload completed
		this.eventBus.on(EVENTS.UPLOAD_COMPLETED, (data: { uploadId: string; filePath: string; size: number }) => {
			logger.debug(`[Upload] Completed: ${data.filePath}`);
			this.clearUploadProgress();
			new Notice(`Upload completed: ${data.filePath}`);
		});

		// Handle upload failed
		this.eventBus.on(EVENTS.UPLOAD_FAILED, (data: { uploadId: string; filePath: string; error: string }) => {
			logger.error(`[Upload] Failed: ${data.filePath}`, data.error);
			this.clearUploadProgress();
			new Notice(`Upload failed: ${data.filePath}\n${data.error}`, 10000);
		});

		// Handle upload cancelled
		this.eventBus.on(EVENTS.UPLOAD_CANCELLED, (data: { uploadId: string }) => {
			logger.debug(`[Upload] Cancelled: ${data.uploadId}`);
			this.clearUploadProgress();
			new Notice('Upload cancelled');
		});
	}

	/**
	 * Update upload progress UI
	 */
	private updateUploadProgress(progress: UploadProgress): void {
		// Update status bar
		if (!this.uploadStatusBarItem) {
			this.uploadStatusBarItem = this.addStatusBarItem();
			this.uploadStatusBarItem.addClass('status-bar-upload-progress');
		}

		const percent = progress.percentComplete.toFixed(0);
		const speed = this.formatBytes(progress.speed);
		const eta = this.formatTime(progress.estimatedTimeRemaining);

		this.uploadStatusBarItem.setText(`⬆️ ${percent}% • ${speed}/s • ${eta}`);

		// Show modal for large uploads (>20MB)
		if (progress.totalSize > 20 * 1024 * 1024 && !this.uploadProgressModal) {
			this.uploadProgressModal = new UploadProgressModal(
				this.app,
				progress,
				() => {
					if (this.largeFileService) {
						this.largeFileService.cancelUpload(progress.uploadId);
					}
				}
			);
			this.uploadProgressModal.open();
		}

		// Update existing modal
		if (this.uploadProgressModal) {
			this.uploadProgressModal.updateProgress(progress);
		}
	}

	/**
	 * Clear upload progress UI
	 */
	private clearUploadProgress(): void {
		if (this.uploadStatusBarItem) {
			this.uploadStatusBarItem.remove();
			this.uploadStatusBarItem = null;
		}

		if (this.uploadProgressModal) {
			this.uploadProgressModal.close();
			this.uploadProgressModal = null;
		}
	}

	/**
	 * Format bytes to human readable
	 */
	private formatBytes(bytes: number): string {
		if (bytes === 0) return '0 B';
		const k = 1024;
		const sizes = ['B', 'KB', 'MB', 'GB'];
		const i = Math.floor(Math.log(bytes) / Math.log(k));
		return Math.round((bytes / Math.pow(k, i)) * 10) / 10 + ' ' + sizes[i];
	}

	/**
	 * Format time to human readable
	 */
	private formatTime(seconds: number): string {
		if (seconds < 0 || !isFinite(seconds)) return '...';
		if (seconds < 60) return `${Math.round(seconds)}s`;
		const minutes = Math.floor(seconds / 60);
		const secs = Math.round(seconds % 60);
		return `${minutes}m ${secs}s`;
	}

	/**
	 * Register all commands
	 */
	private registerCommands(): void {
		// Connect command
		this.addCommand({
			id: 'connect',
			name: 'Connect',
			icon: 'plug-zap',
			callback: async () => {
				try {
					await this.connect();
				} catch (error) {
					logger.error('Connect command failed:', error);
					new Notice('Failed to connect');
				}
			}
		});

		// Disconnect command
		this.addCommand({
			id: 'disconnect',
			name: 'Disconnect',
			icon: 'plug-zap-off',
			callback: () => {
				try {
					this.disconnect();
				} catch (error) {
					logger.error('Disconnect command failed:', error);
					new Notice('Failed to disconnect');
				}
			}
		});

		// Pull all command
		this.addCommand({
			id: 'pull-all',
			name: 'Pull all',
			icon: 'download',
			callback: async () => {
				try {
					await this.performPullAll();
				} catch (error) {
					logger.error('Pull all command failed:', error);
					new Notice('Pull all failed');
				}
			}
		});

		// Push all command
		this.addCommand({
			id: 'push-all',
			name: 'Push all',
			icon: 'upload',
			callback: async () => {
				try {
					await this.performPushAll();
				} catch (error) {
					logger.error('Push all command failed:', error);
					new Notice('Push all failed');
				}
			}
		});

		// Force sync command
		this.addCommand({
			id: 'force-sync',
			name: 'Force sync',
			icon: 'zap',
			callback: async () => {
				try {
					await this.performForceSync();
				} catch (error) {
					logger.error('Force sync command failed:', error);
					new Notice('Force sync failed');
				}
			}
		});

		// Reconcile from server command — recovery for stuck sync state
		this.addCommand({
			id: 'reconcile-from-server',
			name: 'Reconcile from server',
			icon: 'cloud-download',
			callback: async () => {
				try {
					await this.performReconcileFromServer();
				} catch (error) {
					logger.error('Reconcile from server command failed:', error);
					new Notice('Reconcile from server failed');
				}
			}
		});

		// Delete all empty folders — manual one-shot vault-wide cleanup
		this.addCommand({
			id: 'delete-empty-folders',
			name: 'Delete all empty folders',
			icon: 'folder-x',
			callback: async () => {
				try {
					await this.performDeleteAllEmptyFolders();
				} catch (error) {
					logger.error('Delete all empty folders command failed:', error);
					new Notice('Delete all empty folders failed');
				}
			}
		});

		// View conflicts command
		this.addCommand({
			id: 'view-conflicts',
			name: 'View conflicts',
			icon: 'alert-triangle',
			callback: () => this.viewConflicts()
		});

		// View sync log command
		this.addCommand({
			id: 'view-sync-log',
			name: 'View sync log',
			icon: 'file-text',
			callback: () => this.viewSyncLog()
		});

		// Smart sync command
		this.addCommand({
			id: 'smart-sync',
			name: 'Smart sync',
			icon: 'refresh-cw',
			callback: async () => {
				try {
					await this.performSmartSync();
				} catch (error) {
					logger.error('Smart sync command failed:', error);
					new Notice('Smart sync failed');
				}
			}
		});

		// Search command
		this.addCommand({
			id: 'search',
			name: 'Search vaults',
			icon: 'search',
			callback: () => {
				if (!this.apiClient || !this.vaultService) {
					new Notice('Not connected. Please configure VaultConnect first.');
					return;
				}
				const activeVaultId = this.settings.selectedVaultId || this.settings.vaultId || null;
				new SearchModal(this.app, this.apiClient, this.vaultService, activeVaultId).open();
			}
		});

		logger.debug('Commands registered');
	}

	onunload() {
		this.disconnect();

		// Clear notification batch timers
		for (const [, batch] of this.notificationBatch) {
			clearTimeout(batch.timeout);
		}
		this.notificationBatch.clear();

		// Clear recent uploads tracking
		if (this.recentUploadsCleanupInterval) {
			clearInterval(this.recentUploadsCleanupInterval);
			this.recentUploadsCleanupInterval = null;
		}
		this.recentUploads.clear();

		// Clear event bus to remove all remaining listeners
		if (this.eventBus) {
			this.eventBus.clear();
		}

		logger.info('VaultConnect plugin unloaded');
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());

		// Ensure configDir is always in excludedFolders
		const configDir = this.app.vault.configDir;
		if (!this.settings.excludedFolders.includes(configDir)) {
			// Add the correct configDir
			this.settings.excludedFolders = this.settings.excludedFolders.concat([configDir]);
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	registerFileEvents() {
		// File created
		this.registerEvent(
			this.app.vault.on('create', (file: TAbstractFile) => {
				if (file instanceof TFile) {
					logger.debug(`[VaultConnect] File created: ${file.path}`);
					// Forward to SyncService which handles selective sync internally
					if (this.syncService) {
						this.syncService.handleFileCreate(file);
					}
				}
			})
		);

		// File modified
		this.registerEvent(
			this.app.vault.on('modify', (file: TAbstractFile) => {
				if (file instanceof TFile) {
					logger.debug(`[VaultConnect] File modified: ${file.path}`);
					// Forward to SyncService which handles selective sync internally
					if (this.syncService) {
						this.syncService.handleFileModify(file);
					}
				}
			})
		);

		// File deleted
		this.registerEvent(
			this.app.vault.on('delete', (file: TAbstractFile) => {
				if (file instanceof TFile) {
					// Forward to SyncService which handles selective sync internally
					if (this.syncService) {
						this.syncService.handleFileDelete(file);
					}
				}
			})
		);

		// File or folder renamed
		this.registerEvent(
			this.app.vault.on('rename', (file: TAbstractFile, oldPath: string) => {
				if (!this.syncService) return;

				if (file instanceof TFile) {
					// Single file rename
					this.syncService.handleFileRename(file, oldPath);
				} else {
					// Folder rename — Obsidian fires one event for the folder,
					// not per-child. Enqueue a rename for every file inside so
					// the server-side rename API updates each path atomically.
					const filePaths: string[] = [];
					this.collectFilesInFolder(file, filePaths);

					for (const newFilePath of filePaths) {
						// Compute old path by replacing the new folder prefix with old
						const oldFilePath = oldPath + newFilePath.slice(file.path.length);
						const childFile = this.app.vault.getAbstractFileByPath(newFilePath);
						if (childFile instanceof TFile) {
							this.syncService.handleFileRename(childFile, oldFilePath);
						}
					}

					logger.debug(`[VaultConnect] Folder renamed: ${oldPath} → ${file.path} (${filePaths.length} files)`);
				}
			})
		);
	}

	/**
	 * Register context menu items for copy/move to vault
	 */
	private registerContextMenus(): void {
		// File context menu (right-click on a file)
		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				const activeVaultId = this.settings.selectedVaultId || this.settings.vaultId;
				if (!this.apiClient || !this.vaultService || !activeVaultId) return;

				const filePaths: string[] = [];
				let folderName: string | undefined;

				if (file instanceof TFile) {
					filePaths.push(file.path);
				} else if (file instanceof TAbstractFile) {
					// It's a folder — collect all files inside and remember folder name
					folderName = file.path;
					const folder = this.app.vault.getAbstractFileByPath(file.path);
					if (folder) {
						this.collectFilesInFolder(folder, filePaths);
					}
				}

				if (filePaths.length === 0) return;

				menu.addSeparator();

				menu.addItem((item) => {
					item
						.setTitle('Copy to vault...')
						.setIcon('copy')
						.onClick(() => {
							new CopyMoveModal(
								this.app,
								this.apiClient!,
								this.vaultService!,
								{
									operation: 'copy',
									sourceVaultId: activeVaultId,
									filePaths,
									defaultDestination: folderName
								},
								() => {
									new Notice('Copy complete');
								}
							).open();
						});
				});

				menu.addItem((item) => {
					item
						.setTitle('Move to vault...')
						.setIcon('folder-input')
						.onClick(() => {
							new CopyMoveModal(
								this.app,
								this.apiClient!,
								this.vaultService!,
								{
									operation: 'move',
									sourceVaultId: activeVaultId,
									filePaths,
									defaultDestination: folderName
								},
								() => {
									new Notice('Move complete — files will sync shortly');
								}
							).open();
						});
				});
			})
		);
	}

	/**
	 * Recursively collect all file paths in a folder
	 */
	private collectFilesInFolder(abstractFile: TAbstractFile, paths: string[]): void {
		if (abstractFile instanceof TFile) {
			paths.push(abstractFile.path);
		} else {
			// TFolder — iterate children
			const children = (abstractFile as any).children;
			if (Array.isArray(children)) {
				for (const child of children) {
					this.collectFilesInFolder(child, paths);
				}
			}
		}
	}

	/**
	 * Show initial sync wizard for first-time connection
	 * Analyzes files and presents sync options to the user
	 */
	async showInitialSyncWizard(): Promise<void> {
		const vaultId = this.settings.selectedVaultId || this.settings.vaultId;
		if (!this.initialSyncService || !vaultId || !this.eventBus) {
			logger.error('[VaultConnect] Cannot show initial sync wizard: service or vault ID not available');
			throw new Error('Initial sync service not available');
		}

		try {
			logger.debug('[VaultConnect] Starting file analysis for initial sync...');
			new Notice('Analyzing files for first-time setup...');

			// Analyze files
			const analysis = await this.initialSyncService.analyzeFiles(vaultId);

			logger.debug('[VaultConnect] File analysis complete:', {
				localOnly: analysis.localFiles.length,
				remoteOnly: analysis.remoteFiles.length,
				both: analysis.commonFiles.length,
				excluded: analysis.excludedFiles.length
			});

			// Import the wizard modal
			const { InitialSyncWizardModal } = await import('./src/ui/InitialSyncWizardModal');

			// Store references for use in closure
			const initialSyncService = this.initialSyncService;
			const eventBus = this.eventBus;

			// Show wizard modal
			return new Promise<void>((resolve, reject) => {
				const modal = new InitialSyncWizardModal(
					this.app,
					{
						vaultId: vaultId,
						vaultName: vaultId.substring(0, 8) + '...', // Show truncated ID
						analysis,
						onComplete: (option) => {
							logger.debug('[VaultConnect] Initial sync completed with option:', option);
							resolve();
							return Promise.resolve();
						},
						onCancel: () => {
							logger.debug('[VaultConnect] Initial sync cancelled by user');
							reject(new Error('Initial sync cancelled by user'));
						}
					},
					initialSyncService,
					eventBus
				);

				modal.open();
			});
		} catch (error) {
			logger.error('[VaultConnect] Error during initial sync wizard:', error);
			new Notice(`Initial sync setup failed: ${error.message}`);
			throw error;
		}
	}

	async connect() {
		if (!this.settings.apiKey) {
			new Notice('Please configure your API key in settings');
			return;
		}

		const vaultId = this.settings.selectedVaultId || this.settings.vaultId;
		if (!vaultId) {
			new Notice('Please select a vault in settings');
			return;
		}

		if (this.socket && this.socket.connected) {
			new Notice('Already connected');
			return;
		}

		try {
			logger.debug('[VaultConnect] Connecting with vault ID:', vaultId);
			this.updateStatusBar('connecting');

			// Get vault information for cross-tenant detection
			let isCrossTenant = false;
			let permission: 'read' | 'write' | 'admin' = 'admin';

			if (this.vaultService) {
				try {
					await this.vaultService.selectVault(vaultId);
					isCrossTenant = this.vaultService.isCrossTenantVault();
					permission = this.vaultService.getCurrentVaultPermission() || 'admin';
					logger.debug('[VaultConnect] Vault info:', { isCrossTenant, permission });
				} catch (error) {
					logger.warn('[VaultConnect] Failed to get vault info:', error);
				}
			}

			// Initialize fileSyncService early so it can be used by initial sync wizard
			if (this.fileSyncService) {
				logger.debug('[VaultConnect] Pre-initializing FileSyncService for initial sync');
				await this.fileSyncService.initialize(vaultId, isCrossTenant, permission);
			}

			// Check if this is first-time connection
			let completedInitialSync = false;
			if (this.initialSyncService) {
				const isFirstTime = await this.initialSyncService.isFirstTimeConnection(vaultId);
				
				if (isFirstTime) {
					logger.debug('[VaultConnect] First-time connection detected, showing initial sync wizard');
					try {
						// Show initial sync wizard and wait for completion
						await this.showInitialSyncWizard();
						completedInitialSync = true;
						logger.debug('[VaultConnect] Initial sync wizard completed successfully');
					} catch (error) {
						// User cancelled or error occurred
						logger.debug('[VaultConnect] Initial sync wizard was cancelled or failed:', error.message);
						this.updateStatusBar('disconnected');
						return; // Don't proceed with connection
					}
				}
			}

			// Initialize remaining services with vault
			if (this.syncService && this.conflictService) {
				logger.debug('[VaultConnect] Initializing remaining services with vault ID:', vaultId);
				await this.syncService.initialize(vaultId, isCrossTenant, permission);
				await this.conflictService.initialize(vaultId, isCrossTenant, permission);
				this.syncService.start();
				logger.debug('[VaultConnect] Services initialized successfully');
			}

			this.socket = io(this.settings.wsBaseURL || this.settings.wsUrl, {
				auth: {
					token: this.settings.apiKey
				},
				transports: ['websocket'],
				reconnection: true,
				reconnectionDelay: 1000,
				reconnectionDelayMax: 5000,
				reconnectionAttempts: Infinity
			});

			// Suppress notifications during initial connection burst
			this.suppressNotifications = true;

			this.socket.on('connect', () => {
				void (async () => {
				logger.debug('Connected to VaultConnect');
				this.isConnected = true;
				this.updateStatusBar('connected');

				// Single quiet connection message
				if (completedInitialSync) {
					new Notice('Connected — initial sync complete');
				}
				// Skip notice for routine reconnections — status bar is enough

				// Subscribe to vault
				if (this.socket) {
					const activeVaultId = this.settings.selectedVaultId || this.settings.vaultId;
					this.socket.emit('subscribe', {
						vault_id: activeVaultId,
						device_id: this.settings.deviceId
					});
				}

				// Trigger reconnection sync check
				if (this.syncService && !completedInitialSync) {
					logger.debug('[VaultConnect] Triggering reconnection sync check...');
					await this.syncService.handleReconnection();
				}

				// Re-enable notifications after a short delay for the initial burst to settle
				setTimeout(() => { this.suppressNotifications = false; }, 5000);
				})();
			});

			this.socket.on('disconnect', () => {
				logger.debug('Disconnected from VaultConnect');
				this.isConnected = false;
				this.updateStatusBar('disconnected');
			});

			this.socket.on('subscribed', (data: { vault_id: string }) => {
				logger.debug('Subscribed to vault:', data);
			});

			this.socket.on('sync_event', (data: SyncEventData) => {
				void (async () => {
					logger.debug('Received sync event:', data);
					await this.handleRemoteChange(data);
				})();
			});

			this.socket.on('conflict', (data: ConflictEventData) => {
				logger.debug('Conflict detected:', data);
				this.handleConflict(data);
			});

			this.socket.on('connect_error', (error: Error) => {
				logger.error('Connection error:', error);
				this.updateStatusBar('error');
				new Notice(`Connection error: ${error.message}`);
			});

			this.socket.on('heartbeat', (data: { timestamp: number }) => {
				logger.debug('Heartbeat:', data.timestamp);
			});

		} catch (error) {
			logger.error('Failed to connect:', error);
			new Notice(`Failed to connect: ${error.message}`);
			this.updateStatusBar('error');
		}
	}

	disconnect() {
		if (this.socket) {
			this.socket.disconnect();
			this.socket = null;
		}

		// Destroy sync service (stops timers and removes event listeners)
		if (this.syncService) {
			this.syncService.destroy();
		}

		this.isConnected = false;
		this.updateStatusBar('disconnected');
	}

	/**
	 * Batch notifications to avoid notification spam during bulk operations
	 * Collects multiple operations of the same type and shows a single consolidated notification
	 */
	private batchNotification(operation: string, filePath: string): void {
		// Check if sync notifications are enabled or suppressed
		if (!this.settings.notifyOnSync || this.suppressNotifications) {
			return;
		}

		const batch = this.notificationBatch.get(operation);

		if (batch) {
			// Add to existing batch and reset timeout
			batch.files.push(filePath);
			clearTimeout(batch.timeout);

			// Set new timeout to show notification
			batch.timeout = setTimeout(() => {
				this.showBatchedNotification(operation, batch.files);
				this.notificationBatch.delete(operation);
			}, this.BATCH_DELAY_MS);
		} else {
			// Create new batch
			const timeout = setTimeout(() => {
				const currentBatch = this.notificationBatch.get(operation);
				if (currentBatch) {
					this.showBatchedNotification(operation, currentBatch.files);
					this.notificationBatch.delete(operation);
				}
			}, this.BATCH_DELAY_MS);

			this.notificationBatch.set(operation, {
				files: [filePath],
				timeout
			});
		}
	}

	/**
	 * Show a consolidated notification for batched operations
	 */
	private showBatchedNotification(operation: string, files: string[]): void {
		const count = files.length;

		if (count === 1) {
			// Single file - show regular notification
			const operationLabels: Record<string, string> = {
				delete: 'deleted',
				create: 'created',
				update: 'updated',
				rename: 'renamed'
			};
			const label = operationLabels[operation] || operation;
			new Notice(`File ${label} from remote: ${files[0]}`);
		} else {
			// Multiple files - show batched notification
			const operationLabels: Record<string, string> = {
				delete: 'Deleted',
				create: 'Created',
				update: 'Updated',
				rename: 'Renamed'
			};
			const label = operationLabels[operation] || operation;
			new Notice(`${label} ${count} files from remote`);
		}
	}

	async handleRemoteChange(data: SyncEventData) {
		// Queue changes while sync is paused (settings open) — don't process them
		if (this.syncPaused) {
			logger.debug(`[VaultConnect] Sync paused, skipping remote change: ${data.file_path}`);
			return;
		}

		try {
			const { file_path, operation, device_id, old_path } = data;

			// Nothing is read, written, moved or removed at a path that could leave the vault.
			// A rename to such a path still takes the file away from its old, usable path: handled below.
			const renamedAway = operation === 'rename' && !!old_path && isSafeServerPath(old_path);
			if ((!isSafeServerPath(file_path) && !renamedAway) || (old_path && !isSafeServerPath(old_path))) {
				logger.warn(`[VaultConnect] Ignoring remote change with an unsafe path: ${file_path}`);
				return;
			}

			// Another app's folder. A rename into or out of it still has one side to apply.
			if (isIgnoredPath(file_path) && (!old_path || isIgnoredPath(old_path))) {
				return;
			}

			// Skip if change is from this device
			if (device_id === this.settings.deviceId) {
				logger.debug(`[VaultConnect] Skipping sync event from own device: ${file_path}`);
				return;
			}

			// Skip echo: if we recently uploaded this file, this sync_event is likely
			// our own upload echoing back (server uses device_id 'web-${userId}' for HTTP
			// uploads which doesn't match our obsidian-... device ID)
			const recentUploadTime = this.recentUploads.get(file_path);
			if (recentUploadTime && (Date.now() - recentUploadTime) < this.UPLOAD_ECHO_WINDOW_MS) {
				logger.debug(`[VaultConnect] Skipping echo for ${file_path} - uploaded ${Date.now() - recentUploadTime}ms ago`);
				return;
			}

			logger.debug(`[VaultConnect] Processing remote change for: ${file_path}, operation: ${operation}`);

			// Handle delete operation
			if (operation === 'delete') {
				// Same rules as deletions found by a sync check: see SyncService.applyLiveRemoteDelete.
				const outcome = this.syncService
					? await this.syncService.applyLiveRemoteDelete(file_path, data.timestamp)
					: 'kept';
				if (outcome === 'trashed') {
					// Batch notifications for multiple deletes
					this.batchNotification('delete', file_path);

					// Clean up sync state
					if (this.fileSyncService) {
						this.fileSyncService.clearSyncState(file_path);
					}
				} else {
					logger.debug(`[VaultConnect] Remote delete not applied (${outcome}): ${file_path}`);
				}
				return;
			}

			// Handle rename operation
			if (operation === 'rename' && old_path) {
				if (this.fileSyncService) {
					// A move to a path this device does not use removes the local file, as a delete does.
					if (await this.fileSyncService.applyRemoteRename(old_path, file_path, data.timestamp)) {
						this.batchNotification('rename', `${old_path} → ${file_path}`);
					} else if (!this.app.vault.getAbstractFileByPath(file_path)) {
						// Nothing to move here, treat as create
						const result = await this.fileSyncService.downloadFile(file_path);
						if (result.success && !result.skipped) {
							this.batchNotification('create', file_path);
						}
					}
				}
				return;
			}

			// For create/update operations, check if we need to download
			if (this.fileSyncService) {
				const { hash: remoteHash } = data;

				// Check if user is actively editing this file (pending debounce in file watcher)
				// If so, skip the download to avoid overwriting their work — their edit will
				// be uploaded after the debounce completes, and the next sync cycle will reconcile
				if (this.syncService && this.syncService.hasPendingChange(file_path)) {
					logger.debug(`[VaultConnect] Deferring download for ${file_path} - user is actively editing`);
					return;
				}

				// Check if file exists locally
				const localFile = this.app.vault.getAbstractFileByPath(file_path);

				if (localFile instanceof TFile && remoteHash) {
					// Compute local file hash
					const content = await this.app.vault.read(localFile);
					const localHash = await this.fileSyncService.computeHash(content);

					// If hashes match, skip download - file is already up to date
					if (localHash === remoteHash) {
						logger.debug(`[VaultConnect] Skipping download for ${file_path} - hash matches (${remoteHash.substring(0, 8)})`);
						// Update stored hash to prevent unnecessary uploads
						this.fileSyncService.updateFileHash(file_path, remoteHash);
						return;
					}

					// Check if local content has diverged from last known sync state
					// (user has unsaved edits not yet uploaded)
					const storedHash = this.fileSyncService.getStoredHash(file_path);
					if (storedHash && localHash !== storedHash && localHash !== remoteHash) {
						logger.debug(`[VaultConnect] Deferring download for ${file_path} - local edits pending upload (stored=${storedHash.substring(0, 8)}, local=${localHash.substring(0, 8)}, remote=${remoteHash.substring(0, 8)})`);
						// Local file has been modified since last sync — the user's edit
						// will be uploaded soon. Let the upload happen first; the next
						// periodic sync check will reconcile if needed.
						return;
					}

					logger.debug(`[VaultConnect] Hash mismatch for ${file_path}: local=${localHash.substring(0, 8)}, remote=${remoteHash.substring(0, 8)}`);
				}

				// Ignore the file watcher during download to prevent re-upload loops.
				// Without this, vault.modify() triggers a modify event that the SyncService
				// catches and re-uploads — causing unnecessary server round-trips.
				if (this.syncService) {
					this.syncService.ignorePath(file_path);
				}

				try {
					const result = await this.fileSyncService.downloadFile(file_path);
					if (result.success) {
						logger.debug(`[VaultConnect] Successfully synced remote change: ${file_path}`);

						// Batch notification for create/update
						const action = operation === 'create' ? 'create' : 'update';
						this.batchNotification(action, file_path);
					} else {
						logger.error(`[VaultConnect] Failed to sync remote change: ${file_path}`, result.error);
						new Notice(`Failed to sync remote change: ${result.error}`);
					}
				} finally {
					// Unignore after a short delay to let the modify event pass through
					if (this.syncService) {
						setTimeout(() => {
							this.syncService!.unignorePath(file_path);
						}, 2000);
					}
				}
			} else {
				logger.error(`[VaultConnect] FileSyncService not available to handle remote change`);
			}
		} catch (error) {
			logger.error('Error handling remote change:', error);
			new Notice(`Error syncing remote change: ${error.message}`);
		}
	}

	handleConflict(data: ConflictEventData) {
		const { file_path } = data;
		if (isIgnoredPath(file_path)) return;
		new Notice(`Conflict detected in ${file_path}. Please resolve manually.`, 10000);
		// TODO: Implement conflict resolution UI
	}

	/**
	 * Perform Smart Sync
	 */
	async performSmartSync(): Promise<void> {
		if (!this.isConnected) {
			new Notice('Not connected to vault connect');
			return;
		}

		if (!this.syncService) {
			new Notice('Sync service not initialized');
			return;
		}

		try {
			if (this.settings.notifyOnSync) {
				new Notice('Starting smart sync...');
			}
			const result = await this.syncService.smartSync({ userStarted: true });

			if (this.settings.notifyOnSync) {
				if (result.success) {
					new Notice(
						`Smart sync completed: ${result.filesUploaded} uploaded, ${result.filesDownloaded} downloaded`
					);
				} else {
					new Notice(
						`Smart sync completed with ${result.errors.length} error(s). Check sync log for details.`
					);
				}
			}
		} catch (error) {
			logger.error('Smart Sync error:', error);
			new Notice(`Smart sync failed: ${error.message}`);
		}
	}

	/**
	 * Perform Pull All
	 */
	async performPullAll(): Promise<void> {
		if (!this.isConnected) {
			new Notice('Not connected to vault connect');
			return;
		}

		if (!this.syncService) {
			new Notice('Sync service not initialized');
			return;
		}

		const confirmed = await showConfirmationModal(
			this.app,
			'Pull all will download all remote files and create conflict copies for any local differences. Continue?',
			{ title: 'Pull all', confirmText: 'Pull all', confirmClass: 'mod-warning' }
		);

		if (!confirmed) {
			return;
		}

		try {
			new Notice('Starting pull all...');
			const result = await this.syncService.pullAll();

			if (result.success) {
				new Notice(
					`Pull all completed: ${result.filesDownloaded} files downloaded`
				);
			} else {
				new Notice(
					`Pull all completed with ${result.errors.length} error(s). Check sync log for details.`
				);
			}
		} catch (error) {
			logger.error('Pull All error:', error);
			new Notice(`Pull all failed: ${error.message}`);
		}
	}

	/**
	 * Perform Push All
	 */
	async performPushAll(): Promise<void> {
		if (!this.isConnected) {
			new Notice('Not connected to vault connect');
			return;
		}

		if (!this.syncService) {
			new Notice('Sync service not initialized');
			return;
		}

		const confirmed = await showConfirmationModal(
			this.app,
			'Push all will upload all local files and overwrite remote versions. Continue?',
			{ title: 'Push all', confirmText: 'Push all', confirmClass: 'mod-warning' }
		);

		if (!confirmed) {
			return;
		}

		try {
			new Notice('Starting push all...');
			const result = await this.syncService.pushAll();

			if (result.success) {
				new Notice(
					`Push all completed: ${result.filesUploaded} files uploaded`
				);
			} else {
				new Notice(
					`Push all completed with ${result.errors.length} error(s). Check sync log for details.`
				);
			}
		} catch (error) {
			logger.error('Push All error:', error);
			new Notice(`Push all failed: ${error.message}`);
		}
	}

	/**
	 * Perform Force Sync
	 */
	async performForceSync(): Promise<void> {
		if (!this.isConnected) {
			new Notice('Not connected to vault connect');
			return;
		}

		if (!this.syncService) {
			new Notice('Sync service not initialized');
			return;
		}

		const confirmed = await showConfirmationModal(
			this.app,
			'Force sync will clear sync state and re-sync all files. Continue?',
			{ title: 'Force sync', confirmText: 'Force sync', confirmClass: 'mod-warning' }
		);

		if (!confirmed) {
			return;
		}

		try {
			if (this.settings.notifyOnSync) {
				new Notice('Starting force sync...');
			}
			const result = await this.syncService.forceSync();

			if (this.settings.notifyOnSync) {
				if (result.success) {
					new Notice(
						`Force sync completed: ${result.filesProcessed} files processed`
					);
				} else {
					new Notice(
						`Force sync completed with ${result.errors.length} error(s). Check sync log for details.`
					);
				}
			}
		} catch (error) {
			logger.error('Force Sync error:', error);
			new Notice(`Force sync failed: ${error.message}`);
		}
	}

	/**
	 * Perform Reconcile from Server
	 *
	 * Stronger than Force Sync: also clears the locally-deleted set and the
	 * pending-downloads queue, so any path the server still has lands locally
	 * even if this client previously recorded it as deleted. Use when sync
	 * state has gotten stuck (files exist on server but won't sync down).
	 */
	async performReconcileFromServer(): Promise<void> {
		if (!this.isConnected) {
			new Notice('Not connected to vault connect');
			return;
		}

		if (!this.syncService) {
			new Notice('Sync service not initialized');
			return;
		}

		const confirmed = await showConfirmationModal(
			this.app,
			'Reconcile from server will:\n\n' +
			'• Pull every file the server has that is missing locally — including any you previously deleted on this device.\n' +
			'• Clear the local "deleted" memory and the pending-downloads queue.\n' +
			'• Keep your local-only files (they will upload as normal).\n\n' +
			'Use this when sync state is stuck and Force Sync did not bring missing files down. Continue?',
			{ title: 'Reconcile from server', confirmText: 'Reconcile', confirmClass: 'mod-warning' }
		);

		if (!confirmed) {
			return;
		}

		try {
			if (this.settings.notifyOnSync) {
				new Notice('Reconciling from server...');
			}
			const result = await this.syncService.reconcileFromServer();

			if (this.settings.notifyOnSync) {
				if (result.success) {
					new Notice(
						`Reconcile completed: ${result.filesDownloaded} downloaded, ${result.filesUploaded} uploaded`
					);
				} else {
					new Notice(
						`Reconcile completed with ${result.errors.length} error(s). Check sync log for details.`
					);
				}
			}
		} catch (error) {
			logger.error('Reconcile from server error:', error);
			new Notice(`Reconcile failed: ${error.message}`);
		}
	}

	/**
	 * Walk the entire vault bottom-up and delete every empty folder. Confirms
	 * with the user first because this is destructive (folders that hold no
	 * notes today might still be intentional placeholders).
	 */
	async performDeleteAllEmptyFolders(): Promise<void> {
		if (!this.emptyFolderService) {
			new Notice('Empty-folder service not initialized');
			return;
		}

		const confirmed = await showConfirmationModal(
			this.app,
			'Delete every empty folder in this vault?\n\n' +
			'• Folders with no notes inside them (recursively) will be removed.\n' +
			'• Operation runs bottom-up so a folder that becomes empty after its empty children are removed is also deleted.\n' +
			'• Vault root and folders that contain at least one file are kept.\n\n' +
			'This is irreversible — empty placeholder folders you wanted to keep will be gone.',
			{ title: 'Delete all empty folders', confirmText: 'Delete', confirmClass: 'mod-warning' }
		);
		if (!confirmed) return;

		try {
			const removed = await this.emptyFolderService.pruneAllEmptyFolders();
			new Notice(
				removed === 0
					? 'No empty folders found.'
					: `Deleted ${removed} empty folder${removed === 1 ? '' : 's'}.`
			);
		} catch (error) {
			logger.error('Delete all empty folders error:', error);
			new Notice(`Delete empty folders failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * View Conflicts
	 */
	viewConflicts(): void {
		if (!this.conflictService) {
			new Notice('Conflict service not initialized');
			return;
		}

		const conflicts = this.conflictService.getConflicts();
		
		if (conflicts.length === 0) {
			new Notice('No conflicts to resolve');
			return;
		}

		// Open conflict resolution modal
		const modal = new ConflictResolutionModal(
			this.app,
			this.conflictService,
			() => {
				// Refresh callback
				logger.debug('Conflicts resolved');
			}
		);
		modal.open();
	}

	/**
	 * View Sync Log
	 */
	viewSyncLog(): void {
		if (!this.syncLogService) {
			new Notice('Sync log service not initialized');
			return;
		}

		const modal = new SyncLogModal(this.app, this.syncLogService, this.manifest.version);
		modal.open();
	}

	/**
	 * Show sync menu
	 */
	private showSyncMenu(evt: MouseEvent): void {
		const menu = new Menu();

		// Connection status
		menu.addItem((item) => {
			item
				.setTitle(this.isConnected ? '🟢 Connected' : '⚫ Disconnected')
				.setDisabled(true);
		});

		menu.addSeparator();

		// Connect/Disconnect
		if (this.isConnected) {
			menu.addItem((item) => {
				item
					.setTitle('Disconnect')
					.setIcon('plug-zap-off')
					.onClick(() => this.disconnect());
			});
		} else {
			menu.addItem((item) => {
				item
					.setTitle('Connect')
					.setIcon('plug-zap')
					.onClick(() => this.connect());
			});
		}

		menu.addSeparator();

		// Sync operations
		menu.addItem((item) => {
			item
				.setTitle('Smart sync')
				.setIcon('refresh-cw')
				.setDisabled(!this.isConnected)
				.onClick(() => this.performSmartSync());
		});

		menu.addItem((item) => {
			item
				.setTitle('Pull all')
				.setIcon('download')
				.setDisabled(!this.isConnected)
				.onClick(() => this.performPullAll());
		});

		menu.addItem((item) => {
			item
				.setTitle('Push all')
				.setIcon('upload')
				.setDisabled(!this.isConnected)
				.onClick(() => this.performPushAll());
		});

		menu.addItem((item) => {
			item
				.setTitle('Force sync')
				.setIcon('zap')
				.setDisabled(!this.isConnected)
				.onClick(() => this.performForceSync());
		});

		menu.addSeparator();

		// View options
		menu.addItem((item) => {
			const conflictCount = this.conflictService?.getConflictCount() || 0;
			item
				.setTitle(`View conflicts ${conflictCount > 0 ? `(${conflictCount})` : ''}`)
				.setIcon('alert-triangle')
				.onClick(() => this.viewConflicts());
		});

		menu.addItem((item) => {
			item
				.setTitle('View sync log')
				.setIcon('file-text')
				.onClick(() => this.viewSyncLog());
		});

		menu.showAtMouseEvent(evt);
	}

	showSyncStatus() {
		const status = this.isConnected ? 'Connected' : 'Disconnected';
		const vault = this.settings.selectedVaultId || this.settings.vaultId || 'Not configured';
		new Notice(`VaultConnect Status: ${status}\nVault: ${vault}`, 5000);
	}

	updateStatusBar(status: 'connected' | 'disconnected' | 'syncing' | 'connecting' | 'error') {
		const icons = {
			connected: '🟢',
			disconnected: '⚫',
			syncing: '🔄',
			connecting: '🟡',
			error: '🔴'
		};

		const labels = {
			connected: 'VaultConnect: Connected',
			disconnected: 'VaultConnect: Disconnected',
			syncing: 'VaultConnect: Syncing...',
			connecting: 'VaultConnect: Connecting...',
			error: 'VaultConnect: Error'
		};

		// Add cross-tenant indicator if applicable
		let crossTenantIndicator = '';
		if (this.vaultService && status === 'connected') {
			const isCrossTenant = this.vaultService.isCrossTenantVault();
			const permission = this.vaultService.getCurrentVaultPermission();
			
			if (isCrossTenant) {
				if (permission === 'read') {
					crossTenantIndicator = ' 🔗👁️';
				} else if (permission === 'write') {
					crossTenantIndicator = ' 🔗✏️';
				} else {
					crossTenantIndicator = ' 🔗';
				}
			}
		}

		this.statusBarItem.setText(`${icons[status]} ${labels[status]}${crossTenantIndicator}`);
		this.updateRibbonIcon();
	}

	/**
	 * Update ribbon icon to reflect sync status
	 */
	updateRibbonIcon(): void {
		if (!this.ribbonIconEl) {
			return;
		}

		// Remove existing status classes
		this.ribbonIconEl.removeClass('vaultsync-connected');
		this.ribbonIconEl.removeClass('vaultsync-disconnected');
		this.ribbonIconEl.removeClass('vaultsync-syncing');
		this.ribbonIconEl.removeClass('vaultsync-error');

		// Add appropriate status class
		if (this.isSyncing) {
			this.ribbonIconEl.addClass('vaultsync-syncing');
			this.ribbonIconEl.setAttribute('aria-label', 'Vaultconnect: syncing...');
		} else if (this.isConnected) {
			this.ribbonIconEl.addClass('vaultsync-connected');
			const conflictCount = this.conflictService?.getConflictCount() || 0;
			const label = conflictCount > 0
				? `Vaultconnect: connected (${conflictCount} conflicts)`
				: 'Vaultconnect: connected';
			this.ribbonIconEl.setAttribute('aria-label', label);
		} else {
			this.ribbonIconEl.addClass('vaultsync-disconnected');
			this.ribbonIconEl.setAttribute('aria-label', 'Vaultconnect: disconnected');
		}
	}
}

