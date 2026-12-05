import request from 'supertest';
import { expect, it, vi } from 'vitest';

import { createApp } from './app.js';

const proxyId = 'a123456789abcdef0123456789abcdef';

it('logs an Admin database outage with safe metadata and a response request ID', async () => {
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const database = { query: async () => { throw Object.assign(new Error('secret connection'), { code: '57014' }); } };
    const response = await request(createApp({ database, trustProxyRequestId: true }))
      .get('/stores?name=secret').set('X-Ludora-Request-Id', proxyId);

    expect(response.status).toBe(503);
    expect(response.headers['x-request-id']).toBe(proxyId);
    const line = stderr.mock.calls[0][0];
    expect(JSON.parse(line)).toMatchObject({
      event: 'api_request_failed', requestId: response.headers['x-request-id'], method: 'GET',
      status: 503, route: '/stores', errorCode: 'database_unavailable', errorSource: 'database', sqlState: '57014'
    });
    expect(line).not.toContain('secret');
  } finally {
    stderr.mockRestore();
  }
});

it('accepts an allowlisted endpoint and timing with either request ID format', async () => {
  const stdout = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const api = request(createApp({ database: { query: async () => ({ rows: [] }) } }));
    const report = { operation: 'stores', method: 'GET', kind: 'http', status: 502,
      endpoint: '/api/stores/:id/item-statistics', durationMs: 113, requestId: proxyId };
    expect((await api.post('/client-errors').send(report)).status).toBe(204);
    expect((await api.post('/client-errors').send({ ...report, requestId: 'ba935871-161c-409b-a71e-8c6bad1c95f7' })).status).toBe(204);
    expect((await api.post('/client-errors').send({ ...report, endpoint: '/api/stores/private/item-statistics' })).status).toBe(400);
    expect(stdout).toHaveBeenCalledTimes(2);
    expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({ event: 'browser_api_request_failed', ...report });
  } finally {
    stdout.mockRestore();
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
