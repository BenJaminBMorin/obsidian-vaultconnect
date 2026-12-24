import { Notice, TFile } from 'obsidian';
import { FileSyncService } from '../FileSyncService';
import { SyncService, SyncMode, MAX_AUTOMATIC_REMOTE_DELETES } from '../SyncService';

jest.mock('obsidian', () => ({ ...jest.requireActual('../../__mocks__/obsidian'), Notice: jest.fn() }));

const DELETED_AT = '2026-01-02T00:00:00.000Z';
const BEFORE = Date.parse('2026-01-01T00:00:00.000Z');
const AFTER = Date.parse('2026-01-03T00:00:00.000Z');

type Deletion = { file_path: string; deleted_at?: string; is_folder?: boolean };

function setup(localPaths: string[], options: { excluded?: string[]; changed?: string[]; remote?: string[] } = {}) {
  const files = new Map<string, TFile>();
  for (const path of localPaths) {
    const file = new (TFile as any)(path);
    file.stat.mtime = BEFORE;
    files.set(path, file);
  }
  const vault = {
    getFiles: () => [...files.values()],
    getAbstractFileByPath: (p: string) => files.get(p) ?? null,
    delete: jest.fn(),
    read: jest.fn(async () => ''),
  };
  const storage = { get: jest.fn(async () => null), set: jest.fn(async () => undefined) };
  const eventBus = { emit: jest.fn(), on: jest.fn(() => () => undefined) };
  let deletions: Deletion[] = [];
  const listed = (paths: string[] = []) => paths.map(path => ({ path, hash: 'h' }));
  const api = {
    getDeletedFiles: jest.fn(async () => deletions.map(d => ({ deleted_at: DELETED_AT, deleted_by: 'u', ...d }))),
    getChangedFiles: jest.fn(async () => listed(options.changed)),
    listFiles: jest.fn(async () => listed(options.remote)),
    reconcileDeviceInventory: jest.fn(async () => null),
  };

  const fileSync = new FileSyncService(vault as any, api as any, eventBus as any, storage as any);
  const trash = jest.fn(async (file: TFile) => { files.delete(file.path); });
  fileSync.setRenameFileFn(jest.fn(), trash);
  const upload = jest.spyOn(fileSync, 'uploadFile').mockImplementation(async (file: TFile) => (
    { success: true, path: file.path, operation: 'upload', timestamp: 0 } as any
  ));
  jest.spyOn(fileSync, 'hasLocalChanges').mockResolvedValue(false);
  jest.spyOn(fileSync, 'hasRemoteChanges').mockResolvedValue(false);

  const service = new SyncService(vault as any, api as any, eventBus as any, storage as any, {
    mode: SyncMode.SMART_SYNC, autoSync: false, includedFolders: [], excludedFolders: options.excluded ?? [],
    configDir: '.obsidian', debounceDelay: 1, maxRetries: 0, retryDelayMs: 1, maxRetryDelayMs: 1, maxConcurrent: 1,
  }, fileSync);
  const internals = service as any;
  internals.vaultId = 'v';
  internals.lastSyncTimestamp = new Date(BEFORE);

  return {
    service, files, trash, upload, vault, storage, fileSync,
    setDeletions: (next: Deletion[]) => { deletions = next; },
    left: () => [...files.keys()].sort(),
    incremental: () => internals.performIncrementalCheck() as Promise<void>,
    periodic: () => internals.performSyncCheck() as Promise<void>,
    cursor: () => internals.lastSyncTimestamp as Date,
  };
}

/** Each test runs against the two-minute check and against a full smart sync. */
const paths: Array<[string, (t: ReturnType<typeof setup>) => Promise<unknown>]> = [
  ['incremental check', t => t.incremental()],
  ['smart sync', t => t.service.smartSync()],
];

const many = (n: number) => Array.from({ length: n }, (_, i) => `bulk/${i}.md`);
const warn = () => jest.spyOn(console, 'warn').mockImplementation(() => undefined);

beforeEach(() => {
  (Notice as unknown as jest.Mock).mockClear();
  jest.spyOn(console, 'debug').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe.each(paths)('server deletions in the %s', (_name, run) => {
  it('trashes a file the server deleted, without the permanent vault.delete', async () => {
    const t = setup(['a.md', 'b.md'], { remote: ['b.md'] });
    t.setDeletions([{ file_path: 'a.md' }]);

    await run(t);

    expect(t.left()).toEqual(['b.md']);
    expect(t.trash).toHaveBeenCalledTimes(1);
    expect(t.vault.delete).not.toHaveBeenCalled();
    expect(t.fileSync.isLocallyDeleted('a.md')).toBe(true);
  });

  it('keeps the file when no trash function was supplied', async () => {
    const t = setup(['a.md']);
    (t.fileSync as any).trashFileFn = undefined;
    t.setDeletions([{ file_path: 'a.md' }]);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await run(t);

    expect(t.left()).toEqual(['a.md']);
    expect(t.vault.delete).not.toHaveBeenCalled();
  });

  it('never removes an excluded file or one in a root dot-folder', async () => {
    const t = setup(['private/a.md', '.ans/ink/a.bin', 'notes/a.md'], { excluded: ['private'] });
    t.setDeletions([
      { file_path: 'private/a.md' },
      { file_path: 'private', is_folder: true },
      { file_path: '.ans', is_folder: true },
      { file_path: '.ans/ink/a.bin' },
      { file_path: 'notes/a.md' },
    ]);

    await run(t);

    expect(t.left()).toEqual(['.ans/ink/a.bin', 'private/a.md']);
  });

  it('matches a folder deletion on a path boundary only', async () => {
    const t = setup(['private/a.md', 'private/deep/b.md', 'private-notes/x.md', 'privateer.md']);
    t.setDeletions([{ file_path: 'private/', is_folder: true }]);

    await run(t);

    expect(t.left()).toEqual(['private-notes/x.md', 'privateer.md']);
  });

  it.each(['', '/', '.', './', '..', '../x', '/notes', 'notes\\a', 'C:/notes'])(
    'ignores a folder deletion for %p and warns',
    async (path) => {
      const t = setup(['a.md', 'notes/b.md']);
      t.setDeletions([{ file_path: path, is_folder: true }, { file_path: path }]);
      const warned = warn();

      await run(t);

      expect(t.trash).not.toHaveBeenCalled();
      expect(warned.mock.calls.filter(c => String(c[0]).includes('Ignoring server deletion'))).toHaveLength(2);
    }
  );

  it('keeps a file modified after the deletion, and one whose deletion time is unreadable', async () => {
    const t = setup(['old.md', 'edited.md', 'dir/edited.md', 'dir/old.md', 'undated.md']);
    t.files.get('edited.md')!.stat.mtime = AFTER;
    t.files.get('dir/edited.md')!.stat.mtime = AFTER;
    t.setDeletions([
      { file_path: 'old.md' },
      { file_path: 'edited.md' },
      { file_path: 'dir', is_folder: true },
      { file_path: 'undated.md', deleted_at: 'not a date' },
    ]);

    await run(t);

    expect(t.trash.mock.calls.map(c => c[0].path).sort()).toEqual(['dir/old.md', 'old.md']);
  });

  it(`applies exactly ${MAX_AUTOMATIC_REMOTE_DELETES} deletions`, async () => {
    const t = setup(many(MAX_AUTOMATIC_REMOTE_DELETES));
    t.setDeletions([{ file_path: 'bulk', is_folder: true }]);

    await run(t);

    expect(t.left()).toEqual([]);
    expect(Notice).not.toHaveBeenCalled();
  });

  it('applies none of a larger batch, uploads none of it, and tells the user once', async () => {
    const t = setup([...many(MAX_AUTOMATIC_REMOTE_DELETES + 1), 'new.md']);
    t.setDeletions([{ file_path: 'bulk', is_folder: true }]);
    warn();

    await run(t);
    await run(t);

    expect(t.trash).not.toHaveBeenCalled();
    expect(t.upload.mock.calls.map(c => c[0].path).filter(p => p.startsWith('bulk/'))).toEqual([]);
    expect(Notice).toHaveBeenCalledTimes(1);
    expect((Notice as unknown as jest.Mock).mock.calls[0][0]).toContain(`${MAX_AUTOMATIC_REMOTE_DELETES + 1} deletions`);
  });
});

describe('a batch of server deletions above the limit', () => {
  const held = () => {
    const t = setup(many(MAX_AUTOMATIC_REMOTE_DELETES + 1));
    t.setDeletions([{ file_path: 'bulk', is_folder: true }]);
    warn();
    return t;
  };

  it('keeps the last-sync timestamp, so later checks still see the deletions', async () => {
    const t = held();

    await t.periodic();
    await t.periodic();

    expect(t.cursor().getTime()).toBe(BEFORE);
    expect(t.storage.set).not.toHaveBeenCalledWith('lastSyncTimestamp:v', expect.anything());
    expect(Notice).toHaveBeenCalledTimes(1);
  });

  it('is applied by a smart sync the user starts after the notice, then the timestamp moves on', async () => {
    const t = held();
    await t.periodic();

    await t.service.smartSync({ userStarted: true });
    expect(t.left()).toEqual([]);
    expect(t.vault.delete).not.toHaveBeenCalled();

    await t.periodic();
    expect(t.cursor().getTime()).toBeGreaterThan(BEFORE);
    expect(Notice).toHaveBeenCalledTimes(1);
  });

  it('is not applied by the first smart sync the user starts, only by the next', async () => {
    const t = held();

    await t.service.smartSync({ userStarted: true });
    expect(t.trash).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledTimes(1);

    await t.service.smartSync({ userStarted: true });
    expect(t.left()).toEqual([]);
  });

  it('is not applied when it holds files the user was never told about', async () => {
    const t = held();
    await t.incremental();
    t.setDeletions([{ file_path: 'bulk', is_folder: true }, { file_path: 'other.md' }]);
    t.files.set('other.md', Object.assign(new (TFile as any)('other.md'), { stat: { mtime: BEFORE } }));

    await t.service.smartSync({ userStarted: true });

    expect(t.trash).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledTimes(2);
  });
});

describe('the incremental check', () => {
  it('keeps a file the server lists as changed, since it exists there again', async () => {
    const t = setup(['a.md', 'b.md'], { changed: ['a.md'] });
    jest.spyOn(t.fileSync, 'getStoredHash').mockReturnValue('h');
    t.setDeletions([{ file_path: 'a.md' }, { file_path: 'b.md' }]);

    await t.incremental();

    expect(t.left()).toEqual(['a.md']);
  });
});

describe('stale local copies found outside a sync', () => {
  it('are trashed, not permanently deleted, when pushing everything', async () => {
    const t = setup(['a.md']);
    t.setDeletions([{ file_path: 'a.md' }]);

    const result = await t.service.pushAll();

    expect(result.filesDeleted).toBe(1);
    expect(t.trash).toHaveBeenCalledTimes(1);
    expect(t.vault.delete).not.toHaveBeenCalled();
  });
});
