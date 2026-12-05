import request from 'supertest';
import { expect, it, vi } from 'vitest';

import { createApp } from './app.js';

it('logs an Admin database outage with safe metadata and a response request ID', async () => {
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const database = { query: async () => { throw Object.assign(new Error('secret connection'), { code: '57014' }); } };
    const response = await request(createApp({ database })).get('/stores?name=secret');

    expect(response.status).toBe(503);
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const line = stderr.mock.calls[0][0];
    expect(JSON.parse(line)).toMatchObject({
      event: 'api_request_failed', requestId: response.headers['x-request-id'], method: 'GET',
      status: 503, route: '/stores', errorCode: 'database_unavailable'
    });
    expect(line).not.toContain('secret');
  } finally {
    stderr.mockRestore();
  }
});

it('bounds the Admin browser reporting budget without logging rejected reports', async () => {
  const stdout = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const api = request(createApp({ database: { query: async () => ({ rows: [] }) } }));
    const report = { operation: 'stores', method: 'GET', kind: 'http', status: 502 };
    const send = (client = 1) => api.post('/client-errors').set('X-Real-IP', `192.0.2.${client}`).send(report);
    for (let index = 0; index < 10; index += 1) expect((await send()).status).toBe(204);
    expect((await send()).status).toBe(429);
    const responses = await Promise.all(Array.from({ length: 111 }, (_, index) => send(index + 2)));
    expect(responses.filter((response) => response.status === 429)).toHaveLength(1);
    expect(stdout).toHaveBeenCalledTimes(120);
  } finally {
    stdout.mockRestore();
  }
});
