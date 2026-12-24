import { requestUrl } from 'obsidian';
import { APIClient } from '../../api/APIClient';

jest.mock('obsidian', () => ({ ...jest.requireActual('../../__mocks__/obsidian'), requestUrl: jest.fn() }));

function client() {
  const api = Object.create(APIClient.prototype);
  Object.assign(api, {
    authService: { getApiKey: async () => 'key' },
    baseURL: 'https://sync.example.com/v1',
    deviceName: 'test',
    requestTimeoutMs: 1000,
  });
  return api as APIClient;
}

const respond = (status: number, json: unknown) => (requestUrl as unknown as jest.Mock).mockResolvedValue({ status, json });

describe('fetching server deletions', () => {
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('returns what the server lists', async () => {
    respond(200, { deletions: [{ file_path: 'a.md', deleted_at: 'x', deleted_by: 'u' }], count: 1 });

    expect((await client().getDeletedFiles('v', new Date())).map(d => d.file_path)).toEqual(['a.md']);
  });

  it('treats a missing endpoint as no deletions, whatever the error text', async () => {
    respond(404, { error: { message: 'Route not found' } });
    expect(await client().getDeletedFiles('v', new Date())).toEqual([]);

    respond(404, undefined);
    expect(await client().getDeletedFiles('v', new Date())).toEqual([]);
  });

  it('fails when the fetch fails, so that nobody reads it as no deletions', async () => {
    respond(403, { error: { message: 'Forbidden' } });
    await expect(client().getDeletedFiles('v', new Date())).rejects.toMatchObject({ status: 403 });

    (requestUrl as unknown as jest.Mock).mockRejectedValue(new Error('HTTP 400 net::ERR_FAILED'));
    await expect(client().getDeletedFiles('v', new Date())).rejects.toThrow('ERR_FAILED');
  });
});
