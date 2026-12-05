import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCodexResponsesClient } from './codexResponsesClient.js';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }));
});

describe('Codex Responses client', () => {
  it('reports a disrupted successful response as a transport failure', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': 128, connection: 'close' });
      response.end('{"id":');
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as AddressInfo;
    const client = createCodexResponsesClient({ baseURL: `http://127.0.0.1:${address.port}/v1` });

    try {
      await expect(client.create({ model: 'model', input: 'Test' })).rejects.toThrow();
      expect(JSON.parse(stderr.mock.calls[0]?.[0])).toMatchObject({
        event: 'outbound_api_request_failed', provider: 'codexapi', kind: 'network'
      });
    } finally {
      stderr.mockRestore();
    }
  });

  it('does not retry a CodexAPI 500 response', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let attempts = 0;
    const server = createServer((_request, response) => {
      attempts += 1;
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'CodexAPI failed' } }));
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as AddressInfo;
    const client = createCodexResponsesClient({ baseURL: `http://127.0.0.1:${address.port}/v1` });

    try {
      await expect(client.create({ model: 'gpt-6.1-terra', input: 'Find Catan.' })).rejects.toThrow();

      expect(attempts).toBe(1);
      const line = stderr.mock.calls[0]?.[0];
      expect(line).toBeDefined();
      expect(JSON.parse(line)).toMatchObject({
        event: 'outbound_api_request_failed', provider: 'codexapi', operation: 'responses', status: 500, attempt: 1
      });
      expect(line).not.toMatch(/Catan|127\.0\.0\.1|CodexAPI failed/);
    } finally {
      stderr.mockRestore();
    }
  });
});
