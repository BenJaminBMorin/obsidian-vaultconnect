import { TFile } from 'obsidian';
import { FileSyncService } from '../FileSyncService';
import { FileWatcherService } from '../FileWatcherService';

function setup(localPaths: string[], excluded: string[] = []) {
  const files = new Map<string, TFile>(localPaths.map(p => [p, new (TFile as any)(p)]));
  const folders = new Set<string>();
  const vault = {
    getAbstractFileByPath: (p: string) => files.get(p) ?? (folders.has(p) ? { path: p } : null),
    createFolder: jest.fn(async (p: string) => { folders.add(p); }),
  };
  const storage = { get: jest.fn(async () => null), set: jest.fn(async () => undefined) };
  const api = { getFileByPath: jest.fn(), deleteFile: jest.fn() };
  const service = new FileSyncService(vault as any, api as any, { emit: jest.fn(), on: jest.fn() } as any, storage as any);
  (service as any).vaultId = 'v';
  const ignored: string[] = [];
  service.setIgnorePathCallbacks(p => ignored.push(p), jest.fn());
  service.setExcludedFn(p => excluded.some(folder => p.startsWith(folder + '/')));
  const rename = jest.fn(async (file: TFile, to: string) => {
    files.delete(file.path);
    file.path = to;
    files.set(to, file);
  });
  service.setRenameFileFn(rename);
  return { service, files, rename, vault, ignored, api };
}

describe('renames made elsewhere', () => {
  it('moves the local file when a known file_id shows up at a new path', async () => {
    const { service, files, rename, vault, ignored } = setup(['a.md']);
    service.setFileId('a.md', '1');
    service.updateFileHash('a.md', 'h');

    expect(await service.applyRemoteRenames([{ path: 'x/y/b.md', file_id: '1' }])).toBe(1);

    expect(rename).toHaveBeenCalledTimes(1);
    expect([...files.keys()]).toEqual(['x/y/b.md']);
    expect(vault.createFolder.mock.calls.map(c => c[0])).toEqual(['x', 'x/y']);
    expect(ignored).toEqual(['a.md', 'x/y/b.md']);
    expect(service.getStoredHash('x/y/b.md')).toBe('h');
    expect(service.getStoredHash('a.md')).toBeFalsy();
  });

  it('learns ids from a listing, then follows a chain of renames', async () => {
    const { service, files } = setup(['a.md', 'b.md']);
    await service.applyRemoteRenames([{ path: 'a.md', file_id: '1' }, { path: 'b.md', file_id: '2' }]);

    await service.applyRemoteRenames([{ path: 'b.md', file_id: '1' }, { path: 'c.md', file_id: '2' }]);

    expect([...files.keys()].sort()).toEqual(['b.md', 'c.md']);
  });

  it('never overwrites a local file or touches paths this device does not sync', async () => {
    const { service, rename } = setup(['a.md', 'b.md', 'c.md'], ['private']);
    service.setFileId('a.md', '1');
    service.setFileId('c.md', '3');

    await service.applyRemoteRenames([
      { path: 'b.md', file_id: '1' },
      { path: 'private/c.md', file_id: '3' },
    ]);
    expect(await service.applyRemoteRename('a.md', '.ans/a.md')).toBe(false);
    expect(rename).not.toHaveBeenCalled();
  });

  it('does not download into an excluded folder, and clears it from the queue', async () => {
    const { service, api } = setup([], ['private']);
    service.addPendingDownload('private/a.md');

    expect((await service.downloadFile('private/a.md')).skipped).toBe(true);
    expect(service.getPendingDownloads()).toEqual([]);
    expect(api.getFileByPath).not.toHaveBeenCalled();
  });

  it('does not send its own move back to the server', () => {
    const watcher = new FileWatcherService({} as any, { emit: jest.fn() } as any, { shouldSyncFile: jest.fn() } as any, { debounceDelay: 1 });
    watcher.start();
    watcher.ignorePath('a.md');
    watcher.ignorePath('b.md');
    watcher.handleRename(new (TFile as any)('b.md'), 'a.md');
    expect(watcher.getPendingChangesCount()).toBe(0);
  });
});
