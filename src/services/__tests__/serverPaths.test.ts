import { TFile } from 'obsidian';
import { APIClient } from '../../api/APIClient';
import { FileSyncService } from '../FileSyncService';
import { isSafeServerPath } from '../../utils/helpers';

const UNSAFE = [
  '', '/', '.', '..', '../x.md', 'a/../b.md', 'a/..', 'a/./b.md', '/etc/passwd', '/a.md',
  'a//b.md', 'a/', 'a\\b.md', '..\\x.md', 'C:/x.md', 'c:x.md', 'C:',
  'a/.. /b.md', ' ../x.md', 'a\u0000.md', 'a\nb.md', 'a/\tb.md', 'a\u007f.md',
];
const SAFE = [
  'a.md', 'notes/a.md', 'v1..2.md', 'Ideas... later.md', 'notes/..hidden', 'a../b.md', '..a/b.md',
  '.gitignore', '.ans/ink/a.bin', 'dir.with.dots/file', 'Größe/日本語.md', 'a b/c d.md', 'CC/x.md',
  // Odd, but the server accepts them, so refusing them here would drop a real file from sync.
  'Meeting 10:30.md', 'notes/Q: why.md', 'Misc./a.md', 'etc.', 'trailing /a.md', 'draft~1.md', 'PROGRA~1/a.md',
];

describe('paths sent by the server', () => {
  it('rejects anything that could leave the vault', () => {
    expect(UNSAFE.filter(isSafeServerPath)).toEqual([]);
    expect([undefined, null, 1, {}].filter(isSafeServerPath)).toEqual([]);
  });

  it('accepts ordinary names, including ones with dots in them', () => {
    expect(SAFE.filter(p => !isSafeServerPath(p))).toEqual([]);
  });

  it('are dropped from the file list, the change list and the inventory delta', async () => {
    const files = [...UNSAFE, 'a.md', 'v1..2.md'].map(path => ({ path }));
    const client = Object.create(APIClient.prototype);
    client.requestWithRetry = jest.fn().mockResolvedValue({ files });
    client.request = jest.fn().mockResolvedValue({ data: { out_of_date: files, unknown_to_server: [], counts: {} } });
    const paths = (list: Array<{ path: string }>) => list.map(f => f.path);

    expect(paths(await client.listFiles('v'))).toEqual(['a.md', 'v1..2.md']);
    expect(paths(await client.getChangedFiles('v', new Date()))).toEqual(['a.md', 'v1..2.md']);
    expect(paths((await client.reconcileDeviceInventory('v', 'd', [])).out_of_date)).toEqual(['a.md', 'v1..2.md']);
    // Each dropped path is kept, once, so the user can be told.
    expect(client.getRejectedPaths().sort()).toEqual([...UNSAFE].sort());
  });

  it('none are remembered when every path is fine', async () => {
    const client = Object.create(APIClient.prototype);
    client.requestWithRetry = jest.fn().mockResolvedValue({ files: [{ path: 'a.md' }, { path: '.ans/x' }] });

    await client.listFiles('v');

    expect(client.getRejectedPaths()).toEqual([]);
  });

  function fileSync(localPaths: string[]) {
    const files = new Map<string, TFile>(localPaths.map(p => [p, new (TFile as any)(p)]));
    const vault = {
      getAbstractFileByPath: (p: string) => files.get(p) ?? null,
      createFolder: jest.fn(),
      create: jest.fn(),
      createBinary: jest.fn(),
    };
    const storage = { get: jest.fn(async () => null), set: jest.fn(async () => undefined) };
    const api = { getFileByPath: jest.fn() };
    const service = new FileSyncService(vault as any, api as any, { emit: jest.fn(), on: jest.fn() } as any, storage as any);
    (service as any).vaultId = 'v';
    const rename = jest.fn();
    const trash = jest.fn();
    service.setRenameFileFn(rename, trash);
    return { service, vault, api, rename, trash };
  }

  it('are never downloaded, and leave the download queue', async () => {
    const { service, vault, api } = fileSync([]);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    for (const path of UNSAFE) {
      (service as any).pendingDownloads.add(path);
      expect((await service.downloadFile(path)).skipped).toBe(true);
    }

    expect(service.getPendingDownloads()).toEqual([]);
    expect(api.getFileByPath).not.toHaveBeenCalled();
    expect(vault.create).not.toHaveBeenCalled();
    expect(vault.createFolder).not.toHaveBeenCalled();
  });

  it('are never the source or target of a rename', async () => {
    const { service, vault, rename, trash } = fileSync(['a.md']);
    service.setFileId('a.md', '1');
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    for (const path of UNSAFE) {
      expect(await service.applyRemoteRename(path, 'b.md')).toBe(false);
    }
    expect(trash).not.toHaveBeenCalled();

    // A file moved to such a path is gone from where this device had it: trashed, never moved.
    for (const path of UNSAFE) {
      expect(await service.applyRemoteRename('a.md', path)).toBe(true);
    }
    expect(trash).toHaveBeenCalledTimes(UNSAFE.length);
    expect(rename).not.toHaveBeenCalled();
    expect(vault.createFolder).not.toHaveBeenCalled();
  });
});
