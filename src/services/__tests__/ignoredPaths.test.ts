import { APIClient } from '../../api/APIClient';
import { FileSyncService } from '../FileSyncService';
import { isIgnoredPath } from '../../utils/helpers';

describe('.ans/ is left alone', () => {
  it('matches the folder and its contents only', () => {
    expect(['.ans', '.ans/ink/a.bin', '.ans/documents/x.json'].every(isIgnoredPath)).toBe(true);
    expect(['.answers.md', 'notes/a.ans', 'ans/x', '.gitignore', 'notes/.ans/x'].some(isIgnoredPath)).toBe(false);
  });

  it('matches any capitalisation and every other root dot-folder', () => {
    expect(['.ANS/x', '.Ans', '.trash/x', '.obsidian/app.json', '.git/HEAD', '/.ans/x'].every(isIgnoredPath)).toBe(true);
  });

  it('drops those paths from server lists and the inventory delta', async () => {
    const files = [{ path: '.ans/ink/a' }, { path: 'a.md' }];
    const client = Object.create(APIClient.prototype);
    client.requestWithRetry = jest.fn()
      .mockResolvedValueOnce({ files })
      .mockResolvedValueOnce({ deletions: [{ file_path: '.ans/ink/a' }, { file_path: 'b.md' }] });
    client.request = jest.fn().mockResolvedValue({ data: { out_of_date: files, unknown_to_server: ['.ans/x', 'c.md'], counts: {} } });

    expect((await client.listFiles('v')).map((f: { path: string }) => f.path)).toEqual(['a.md']);
    expect((await client.getDeletedFiles('v', new Date())).map((d: { file_path: string }) => d.file_path)).toEqual(['b.md']);
    const delta = await client.reconcileDeviceInventory('v', 'd', []);
    expect(delta.out_of_date).toEqual([{ path: 'a.md' }]);
    expect(delta.unknown_to_server).toEqual(['c.md']);
  });

  it('never transfers or queues them', async () => {
    const api = { getFileByPath: jest.fn(), deleteFile: jest.fn() };
    const service = Object.create(FileSyncService.prototype);
    Object.assign(service, { vaultId: 'v', apiClient: api, pendingDownloads: new Set(), saveSyncState: jest.fn(), isExcludedFn: () => false });

    expect((await service.downloadFile('.ans/ink/a')).skipped).toBe(true);
    expect((await service.deleteFile('.ans/ink/a')).skipped).toBe(true);
    expect((await service.uploadFile({ path: '.ans/ink/a' })).skipped).toBe(true);
    service.addPendingDownload('.ans/ink/a');
    service.addPendingDownloads(['.ans/documents/b', 'a.md']);

    expect(service.getPendingDownloads()).toEqual(['a.md']);
    expect(api.getFileByPath).not.toHaveBeenCalled();
    expect(api.deleteFile).not.toHaveBeenCalled();
  });
});
