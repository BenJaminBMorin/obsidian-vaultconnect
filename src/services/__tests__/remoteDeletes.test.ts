import { Notice, TFile } from 'obsidian';
import { FileSyncService } from '../FileSyncService';
import { SyncService, SyncMode, MAX_AUTOMATIC_REMOTE_DELETES, LIVE_DELETE_WINDOW_MS } from '../SyncService';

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
  let deletionsError: Error | null = null;
  let rejected: string[] = [];
  const listed = (paths: string[] = []) => paths.map(path => ({ path, hash: 'h' }));
  const api = {
    getDeletedFiles: jest.fn(async () => {
      if (deletionsError) throw deletionsError;
      return deletions.map(d => ({ deleted_at: DELETED_AT, deleted_by: 'u', ...d }));
    }),
    getRejectedPaths: jest.fn(() => rejected),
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
    failDeletions: (error: Error | null) => { deletionsError = error; },
    setRejected: (next: string[]) => { rejected = next; },
    fileEvent: (path: string, action = 'modify') =>
      internals.handleFileChange({ file: files.get(path), path, action }) as Promise<void>,
    enqueue: jest.spyOn(internals.syncQueue, 'enqueue').mockResolvedValue(undefined),
    live: (path: string, at?: string) => service.applyLiveRemoteDelete(path, at),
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

describe('pushing everything', () => {
  it('applies the same rules to stale copies', async () => {
    const t = setup(['private/a.md', 'private-notes/x.md', 'edited.md', 'gone/a.md'], { excluded: ['private'] });
    t.files.get('edited.md')!.stat.mtime = AFTER;
    t.setDeletions([
      { file_path: 'private', is_folder: true },
      { file_path: 'edited.md' },
      { file_path: 'gone/', is_folder: true },
      { file_path: '', is_folder: true },
    ]);
    warn();

    await t.service.pushAll();

    expect(t.left()).toEqual(['edited.md', 'private-notes/x.md', 'private/a.md']);
    expect(t.upload.mock.calls.map(c => c[0].path).sort()).toEqual(['edited.md', 'private-notes/x.md']);
  });

  it('neither removes nor pushes a batch above the limit', async () => {
    const t = setup([...many(MAX_AUTOMATIC_REMOTE_DELETES + 1), 'new.md']);
    t.setDeletions([{ file_path: 'bulk', is_folder: true }]);
    warn();

    await t.service.pushAll();

    expect(t.trash).not.toHaveBeenCalled();
    expect(t.upload.mock.calls.map(c => c[0].path)).toEqual(['new.md']);
    expect(Notice).toHaveBeenCalledTimes(1);
  });

  it('pushes nothing when the deletions cannot be fetched', async () => {
    const t = setup(['a.md']);
    t.failDeletions(new Error('HTTP 503'));
    warn();

    const result = await t.service.pushAll();

    expect(result.success).toBe(false);
    expect(t.upload).not.toHaveBeenCalled();
    expect(t.trash).not.toHaveBeenCalled();
  });
});

describe('a local file event', () => {
  it('trashes a stale copy instead of uploading it', async () => {
    const t = setup(['a.md', 'private-notes/x.md']);
    t.setDeletions([{ file_path: 'a.md' }, { file_path: 'private', is_folder: true }]);

    await t.fileEvent('a.md');
    await t.fileEvent('private-notes/x.md');

    expect(t.left()).toEqual(['private-notes/x.md']);
    expect(t.vault.delete).not.toHaveBeenCalled();
    expect(t.enqueue.mock.calls.map(c => c[0])).toEqual(['private-notes/x.md']);
  });

  it('uploads a file edited after the deletion', async () => {
    const t = setup(['a.md']);
    t.files.get('a.md')!.stat.mtime = AFTER;
    t.setDeletions([{ file_path: 'a.md' }]);

    await t.fileEvent('a.md');

    expect(t.trash).not.toHaveBeenCalled();
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it('neither removes nor uploads a file that belongs to a held batch', async () => {
    const t = setup(many(MAX_AUTOMATIC_REMOTE_DELETES + 1));
    t.setDeletions([{ file_path: 'bulk', is_folder: true }]);
    warn();

    await t.fileEvent('bulk/0.md', 'create');
    await t.fileEvent('bulk/1.md', 'create');

    expect(t.trash).not.toHaveBeenCalled();
    expect(t.enqueue).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledTimes(1);
  });
});

describe('a live delete event', () => {
  it('trashes the file, and reports a file that is not there', async () => {
    const t = setup(['a.md']);

    expect(await t.live('a.md')).toBe('trashed');
    expect(await t.live('a.md')).toBe('absent');
    expect(t.vault.delete).not.toHaveBeenCalled();
  });

  it('keeps excluded files, dot-folders and unsafe paths', async () => {
    const t = setup(['private/a.md', '.ans/ink/a.bin'], { excluded: ['private'] });
    warn();

    expect(await t.live('private/a.md')).toBe('kept');
    expect(await t.live('.ans/ink/a.bin')).toBe('kept');
    expect(await t.live('../a.md')).toBe('absent');
    expect(t.trash).not.toHaveBeenCalled();
  });

  it('keeps a file modified after the event time, or while it is being edited', async () => {
    const t = setup(['edited.md', 'old.md', 'typing.md']);
    t.files.get('edited.md')!.stat.mtime = AFTER;
    jest.spyOn((t.service as any).fileWatcher, 'hasPendingChange').mockImplementation(p => p === 'typing.md');

    expect(await t.live('edited.md', DELETED_AT)).toBe('kept');
    expect(await t.live('edited.md', 'not a date')).toBe('kept');
    expect(await t.live('typing.md', DELETED_AT)).toBe('kept');
    expect(await t.live('old.md', DELETED_AT)).toBe('trashed');
  });

  it('stops after the limit within the window, then leaves the rest to a smart sync the user starts', async () => {
    const paths = many(MAX_AUTOMATIC_REMOTE_DELETES + 5);
    const t = setup(paths);
    warn();

    const outcomes = [];
    for (const path of paths) outcomes.push(await t.live(path, DELETED_AT));

    expect(outcomes.filter(o => o === 'trashed')).toHaveLength(MAX_AUTOMATIC_REMOTE_DELETES);
    expect(outcomes.slice(MAX_AUTOMATIC_REMOTE_DELETES)).toEqual(Array(5).fill('held'));
    expect(Notice).toHaveBeenCalledTimes(1);

    // The sync check sees the five that are left. Five is under the limit, but they stay held.
    t.setDeletions([{ file_path: 'bulk', is_folder: true }]);
    await t.periodic();
    expect(t.left()).toHaveLength(5);
    expect(t.cursor().getTime()).toBe(BEFORE);
    expect(Notice).toHaveBeenCalledTimes(1);

    await t.service.smartSync({ userStarted: true });
    expect(t.left()).toEqual([]);
    expect(t.upload).not.toHaveBeenCalled();
  });

  it('counts only events inside the window', async () => {
    const paths = many(MAX_AUTOMATIC_REMOTE_DELETES + 1);
    const t = setup(paths);
    const now = jest.spyOn(Date, 'now').mockReturnValue(AFTER);

    for (const path of paths.slice(0, -1)) await t.live(path, DELETED_AT);
    now.mockReturnValue(AFTER + LIVE_DELETE_WINDOW_MS);

    expect(await t.live(paths[paths.length - 1], DELETED_AT)).toBe('trashed');
    expect(Notice).not.toHaveBeenCalled();
  });
});

describe('when the deletions cannot be fetched', () => {
  const outage = () => {
    const t = setup(['only-here.md', 'both.md'], { remote: ['both.md', 'only-there.md'] });
    t.failDeletions(new Error('HTTP 503'));
    jest.spyOn(t.fileSync, 'downloadFile').mockImplementation(async (path: string) => (
      { success: true, path, operation: 'download', timestamp: 0 } as any
    ));
    warn();
    return t;
  };

  it('a smart sync uploads no file found only on this device, and says so', async () => {
    const t = outage();

    const result = await t.service.smartSync();

    expect(t.upload).not.toHaveBeenCalled();
    expect(t.trash).not.toHaveBeenCalled();
    expect(result.filesDownloaded).toBe(1);
    expect(result.errors.join()).toContain('1 file(s) found only on this device were not uploaded');
  });

  it('the last-sync timestamp stays, and moves on once the fetch works again', async () => {
    const t = outage();

    await t.periodic();
    expect(t.cursor().getTime()).toBe(BEFORE);

    (t.service as any).incrementalCheckCount = 14; // the next check is a full smart sync
    await t.periodic();
    expect(t.cursor().getTime()).toBe(BEFORE);
    expect(t.upload).not.toHaveBeenCalled();

    t.failDeletions(null);
    await t.periodic();
    expect(t.cursor().getTime()).toBeGreaterThan(BEFORE);
  });
});

describe('files the server lists under an unsafe path', () => {
  it('are reported to the user once, and again only when there are new ones', async () => {
    const t = setup([]);
    t.setRejected(['a//b.md']);
    warn();

    await t.service.smartSync();
    await t.periodic();
    expect(Notice).toHaveBeenCalledTimes(1);
    expect((Notice as unknown as jest.Mock).mock.calls[0][0]).toContain('1 file(s)');

    t.setRejected(['a//b.md', '/c.md']);
    await t.periodic();
    expect(Notice).toHaveBeenCalledTimes(2);
  });

  it('raise no notice when there are none', async () => {
    const t = setup(['a.md'], { remote: ['a.md'] });

    await t.service.smartSync();
    await t.periodic();

    expect(Notice).not.toHaveBeenCalled();
  });
});

describe('a hold on server deletions', () => {
  const tripped = async () => {
    const paths = many(MAX_AUTOMATIC_REMOTE_DELETES + 5);
    const t = setup(paths);
    warn();
    const now = jest.spyOn(Date, 'now').mockReturnValue(AFTER);
    for (const path of paths) await t.live(path, DELETED_AT);
    now.mockReturnValue(AFTER + 2 * LIVE_DELETE_WINDOW_MS);
    return t;
  };

  it('survives a sync that could not fetch the deletions', async () => {
    const t = await tripped();
    t.failDeletions(new Error('HTTP 503'));
    await t.service.smartSync();
    await t.periodic();

    t.failDeletions(null);
    t.setDeletions([{ file_path: 'bulk', is_folder: true }]);
    await t.periodic();

    expect(t.left()).toHaveLength(5);
    expect(t.upload).not.toHaveBeenCalled();
  });

  it('ends when a fetch that worked shows nothing waiting', async () => {
    const t = await tripped();
    t.files.set('later.md', Object.assign(new (TFile as any)('later.md'), { stat: { mtime: BEFORE } }));
    expect(await t.live('later.md', DELETED_AT)).toBe('held');

    await t.incremental();

    expect(await t.live('later.md', DELETED_AT)).toBe('trashed');
  });
});

describe('a local file event while the deletions cannot be fetched', () => {
  it('defers the upload of a file not edited since the last sync', async () => {
    const t = setup(['old.md', 'at-sync.md']);
    t.files.get('old.md')!.stat.mtime = BEFORE - 1;
    t.failDeletions(new Error('HTTP 503'));
    warn();

    await t.fileEvent('old.md', 'create');
    await t.fileEvent('at-sync.md');

    expect(t.enqueue).not.toHaveBeenCalled();
    expect(t.trash).not.toHaveBeenCalled();
  });

  it('defers every upload when there has been no sync yet', async () => {
    const t = setup(['a.md']);
    t.files.get('a.md')!.stat.mtime = AFTER;
    (t.service as any).lastSyncTimestamp = null;
    t.failDeletions(new Error('HTTP 503'));
    warn();

    await t.fileEvent('a.md');

    expect(t.enqueue).not.toHaveBeenCalled();
  });

  it('still uploads a fresh edit', async () => {
    const t = setup(['edited.md']);
    t.files.get('edited.md')!.stat.mtime = AFTER;
    t.failDeletions(new Error('HTTP 503'));
    warn();

    await t.fileEvent('edited.md');

    expect(t.enqueue.mock.calls.map(c => c[0])).toEqual(['edited.md']);
  });
});

describe('a file renamed on the server to a path this device does not use', () => {
  it('is trashed under the deletion rules', async () => {
    const t = setup(['a.md', 'b.md', 'edited.md', 'typing.md']);
    t.files.get('edited.md')!.stat.mtime = AFTER;
    jest.spyOn((t.service as any).fileWatcher, 'hasPendingChange').mockImplementation(p => p === 'typing.md');
    warn();

    expect(await t.fileSync.applyRemoteRename('a.md', '.trash/a.md', DELETED_AT)).toBe(true);
    expect(await t.fileSync.applyRemoteRename('b.md', '../b.md', DELETED_AT)).toBe(true);
    expect(await t.fileSync.applyRemoteRename('edited.md', '.ans/edited.md', DELETED_AT)).toBe(false);
    expect(await t.fileSync.applyRemoteRename('typing.md', '.ans/typing.md')).toBe(false);

    expect(t.left()).toEqual(['edited.md', 'typing.md']);
  });

  it('counts toward the limit, from live events and from a listing alike', async () => {
    const paths = many(MAX_AUTOMATIC_REMOTE_DELETES + 2);
    const t = setup(paths);
    paths.forEach((path, i) => t.fileSync.setFileId(path, String(i)));
    warn();

    const last = paths[paths.length - 1];
    const listing = paths.slice(0, -1).map((path, i) => ({ path: `.trash/${path}`, file_id: String(i) }));
    expect(await t.fileSync.applyRemoteRenames(listing)).toBe(MAX_AUTOMATIC_REMOTE_DELETES);
    expect(await t.fileSync.applyRemoteRename(last, `.trash/${last}`, DELETED_AT)).toBe(false);

    expect(t.left()).toHaveLength(2);
    expect(Notice).toHaveBeenCalledTimes(1);
  });
});
