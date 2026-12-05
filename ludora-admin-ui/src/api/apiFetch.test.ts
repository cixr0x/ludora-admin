import { afterEach, expect, it, vi } from 'vitest';

import { fetchAdminApi, readAdminResponse } from './apiFetch';

afterEach(() => vi.restoreAllMocks());

it('reports a known route template and proxy ID for an HTTP failure', async () => {
  const requestId = 'a123456789abcdef0123456789abcdef';
  const response = new Response(null, { status: 504, headers: { 'X-Request-Id': requestId } });
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
  const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(15).mockReturnValueOnce(39);
  await expect(fetchAdminApi('/admin/operations/store-item-update-jobs/private/log?after_id=1')).resolves.toBe(response);
  expect(JSON.parse(fetch.mock.calls[1][1]?.body as string)).toEqual({
    operation: 'operations', endpoint: '/api/admin/operations/store-item-update-jobs/:runId/log',
    method: 'GET', kind: 'http', status: 504, requestId, durationMs: 24
  });
  expect(clock).toHaveBeenCalledTimes(2);
});

it('measures a body failure from the start of the fetch', async () => {
  const response = new Response('{not-json');
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(8);
  const path = '/stores/private/item-statistics';
  await fetchAdminApi(path);
  clock.mockReturnValue(49);
  await expect(readAdminResponse(path, response, () => response.json())).rejects.toBeInstanceOf(SyntaxError);
  expect(JSON.parse(fetch.mock.calls[1][1]?.body as string)).toEqual({
    operation: 'stores', endpoint: '/api/stores/:id/item-statistics',
    method: 'GET', kind: 'invalid_response', durationMs: 41
  });
});
