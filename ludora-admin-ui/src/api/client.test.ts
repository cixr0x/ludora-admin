import { afterEach, describe, expect, it, vi } from 'vitest';

async function importClient() {
  vi.resetModules();
  return import('./client');
}

function expectFetch(fetchMock: unknown, url: string, init?: RequestInit) {
  expect(fetchMock).toHaveBeenCalledWith(url, withCredentials(init));
}

function expectFetchNth(fetchMock: unknown, callIndex: number, url: string, init?: RequestInit) {
  expect(fetchMock).toHaveBeenNthCalledWith(callIndex, url, withCredentials(init));
}

function withCredentials(init: RequestInit = {}) {
  return {
    credentials: 'include' as const,
    ...init
  };
}

describe('fetchRows', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(['9223372036854775807', null])('fetches the minimal next review envelope (%s) with encoded exclusions', async (candidateId) => {
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { candidate_id: candidateId } }), { status: 200 })
    );
    await expect(adminApi.getNextOfferReview(['920', '9007199254740993'])).resolves.toEqual({ candidate_id: candidateId });
    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/discovery/offer-reviews/next?exclude_ids=920%2C9007199254740993');
  });

  it('omits empty next review exclusions', async () => {
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: { candidate_id: null } }), { status: 200 }));
    await expect(adminApi.getNextOfferReview([])).resolves.toEqual({ candidate_id: null });
    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/discovery/offer-reviews/next');
  });

  it('returns records from the backend data array', async () => {
    const records = [{ id: 'store-1', name: 'Downtown Games' }];
    const { fetchRows } = await importClient();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: records }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(fetchRows('/discovery/stores')).resolves.toEqual(records);
  });

  it('uses a single slash when the API base URL has a trailing slash', async () => {
    vi.stubEnv('VITE_ADMIN_API_URL', 'http://127.0.0.1:4001/');
    const { fetchRows } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await fetchRows('/discovery/stores');

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/stores');
  });

  it('sends credentials with admin API requests', async () => {
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await adminApi.getStores();

    expectFetch(fetchMock, 'http://127.0.0.1:4001/stores', { credentials: 'include' });
  });

  it('logs in with credentials included', async () => {
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { username: 'admin' } }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.login({ password: 'secret-password', username: 'admin' })).resolves.toEqual({
      username: 'admin'
    });
    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/auth/login', {
      body: JSON.stringify({ password: 'secret-password', username: 'admin' }),
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('rejects when the backend data field is missing', async () => {
    const { fetchRows } = await importClient();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({}), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(fetchRows('/discovery/stores')).rejects.toThrow('Invalid API response: data must be an array');
  });

  it('rejects when the backend data field is not an array', async () => {
    const { fetchRows } = await importClient();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { id: 'store-1' } }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(fetchRows('/discovery/stores')).rejects.toThrow('Invalid API response: data must be an array');
  });

  it('starts store discovery runs with a POST request', async () => {
    const run = {
      completed_at: null,
      error: null,
      id: 'run-1',
      result: null,
      started_at: '2026-05-25T20:00:00Z',
      status: 'running',
      type: 'store_discovery'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: run }), {
        headers: { 'Content-Type': 'application/json' },
        status: 202
      })
    );

    await expect(adminApi.startStoreDiscoveryRun()).resolves.toEqual(run);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/operations/store-discovery-runs', {
      method: 'POST'
    });
  });

  it('starts and polls external cover image optimization runs', async () => {
    const run = {
      completed_at: null,
      error: null,
      id: 'optimization-1',
      result: null,
      started_at: '2026-08-04T02:45:00Z',
      status: 'running'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ data: run }), {
        headers: { 'Content-Type': 'application/json' },
        status: 202
      })
    );

    await expect(adminApi.startExternalCoverImageOptimization()).resolves.toEqual(run);
    await expect(adminApi.getLatestExternalCoverImageOptimizationRun()).resolves.toEqual(run);
    await expect(adminApi.getExternalCoverImageOptimizationRun(run.id)).resolves.toEqual(run);

    expectFetchNth(fetchMock, 1, 'http://127.0.0.1:4001/admin/operations/external-cover-image-optimizations', {
      method: 'POST'
    });
    expectFetchNth(fetchMock, 2, 'http://127.0.0.1:4001/admin/operations/external-cover-image-optimizations/latest');
    expectFetchNth(
      fetchMock,
      3,
      'http://127.0.0.1:4001/admin/operations/external-cover-image-optimizations/optimization-1'
    );
  });

  it('rejects with the backend error message when an admin request fails', async () => {
    const { adminApi } = await importClient();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'Discovery operation is already running' } }), {
        headers: { 'Content-Type': 'application/json' },
        status: 409
      })
    );

    await expect(adminApi.startStoreDiscoveryRun()).rejects.toThrow('Discovery operation is already running');
  });

  it('starts local cover workflows with a JSON body', async () => {
    const workflow = {
      error: null,
      expected_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\dontgetgot.webp',
      filename: 'dontgetgot.webp',
      item_id: 77,
      public_url: 'https://ludora.s3.us-east-2.amazonaws.com/boardgame/dontgetgot.webp',
      source_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\dontgetgot.source.jpg',
      status: 'waiting_for_edit',
      store_item_id: 123,
      workflow_id: 'cover-123-77'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: workflow }), {
        headers: { 'Content-Type': 'application/json' },
        status: 202
      })
    );

    await expect(adminApi.startLocalCoverWorkflow('123')).resolves.toEqual(workflow);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/local-cover-workflows', {
      body: JSON.stringify({ store_item_id: '123' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('starts item local cover workflows with a JSON body', async () => {
    const workflow = {
      error: null,
      expected_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.es.webp',
      expected_paths: [
        'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.en.webp',
        'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.es.webp'
      ],
      filename: 'coffeerush.es.webp',
      item_id: 77,
      public_url: 'https://ludora.s3.us-east-2.amazonaws.com/boardgame/coffeerush.es.webp',
      source_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.source.jpg',
      status: 'waiting_for_edit',
      store_item_id: null,
      target_field: null,
      workflow_id: 'cover-item-77'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: workflow }), {
        headers: { 'Content-Type': 'application/json' },
        status: 202
      })
    );

    await expect(adminApi.startItemLocalCoverWorkflow('77')).resolves.toEqual(workflow);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/local-cover-workflows/items', {
      body: JSON.stringify({ item_id: '77' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('fetches the current local cover workflow', async () => {
    const workflow = {
      error: null,
      expected_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\azul.webp',
      filename: 'azul.webp',
      item_id: 7,
      public_url: 'https://ludora.s3.us-east-2.amazonaws.com/boardgame/azul.webp',
      source_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\azul.source.jpg',
      status: 'completed',
      store_item_id: 20,
      workflow_id: 'cover-20-7'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: workflow }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getCurrentLocalCoverWorkflow()).resolves.toEqual(workflow);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/local-cover-workflows/current');
  });

  it('fetches paged store items with page metadata', async () => {
    const records = [{ id: 'item-candidate-51', title: 'Second page item' }];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: records,
          meta: {
            page: 2,
            page_size: 25,
            total: 73
          }
        }),
        {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        }
      )
    );

    await expect(adminApi.getItemCandidatesPage({ page: 2, pageSize: 25 })).resolves.toEqual({
      page: 2,
      pageSize: 25,
      rows: records,
      total: 73
    });
    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/listings?page=2&page_size=25');
  });

  it('fetches paged store item discovery jobs with page metadata', async () => {
    const records = [
      {
        confirmed_boardgames: 3,
        confirmed_non_boardgames: 2,
        id: 19,
        items_discovered: 9,
        new_items: 7,
        run_id: 'run-discovery-19',
        status: 'completed',
        store_id: 12,
        unconfirmed_boardgames: 1,
        unconfirmed_non_boardgames: 3
      }
    ];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: records,
          meta: {
            page: 0,
            page_size: 25,
            total: 1
          }
        }),
        {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        }
      )
    );

    await expect(
      adminApi.getStoreItemDiscoveryJobsPage({
        filters: { store_id: '12' },
        page: 0,
        pageSize: 25,
        sortColumnId: 'started_at',
        sortDirection: 'desc'
      })
    ).resolves.toEqual({
      page: 0,
      pageSize: 25,
      rows: records,
      total: 1
    });
    expectFetch(fetchMock,
      'http://127.0.0.1:4001/admin/operations/store-item-discovery-jobs?page=0&page_size=25&sort=started_at&sort_direction=desc&filter_store_id=12'
    );
  });

  it('fetches store item discovery trace entries after a database row id', async () => {
    const log = {
      entries: [
        {
          created_at: '2026-07-11T12:01:00Z',
          event: 'item_discovery.run.completed',
          id: 47,
          payload: {},
          run_id: 'run-discovery-19',
          source: 'discovery'
        }
      ],
      has_more: false,
      job: { id: 19, run_id: 'run-discovery-19', status: 'completed' },
      next_cursor: 47
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: log }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getStoreItemDiscoveryJobLog('19', 12)).resolves.toEqual(log);
    expectFetch(
      fetchMock,
      'http://127.0.0.1:4001/admin/operations/store-item-discovery-jobs/19/log?after_id=12'
    );
  });

  it('fetches paged store item update jobs with page metadata', async () => {
    const records = [{ id: 27, run_id: 'run-update-27', scanned_items: 18, status: 'completed', updated_items: 5 }];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: records,
          meta: {
            page: 0,
            page_size: 25,
            total: 1
          }
        }),
        {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        }
      )
    );

    await expect(
      adminApi.getStoreItemUpdateJobsPage({
        filters: { status: 'completed' },
        page: 0,
        pageSize: 25,
        sortColumnId: 'scanned_items',
        sortDirection: 'desc'
      })
    ).resolves.toEqual({
      page: 0,
      pageSize: 25,
      rows: records,
      total: 1
    });
    expectFetch(fetchMock,
      'http://127.0.0.1:4001/admin/operations/store-item-update-jobs?page=0&page_size=25&sort=scanned_items&sort_direction=desc&filter_status=completed'
    );
  });

  it('fetches paged store item update history by run id', async () => {
    const history = {
      changes: [{ created_at: '2026-07-11T20:01:00Z', field_name: 'price', id: 91 }],
      job: { id: 27, run_id: 'run update/27', store_id: 12, store_name: 'Alpha Games' }
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: history, meta: { page: 1, page_size: 100, total: 205 } }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(
      adminApi.getStoreItemUpdateHistoryPage('run update/27', {
        page: 1,
        pageSize: 100,
        sortColumnId: 'created_at',
        sortDirection: 'desc'
      })
    ).resolves.toEqual({
      job: history.job,
      page: 1,
      pageSize: 100,
      rows: history.changes,
      total: 205
    });
    expectFetch(
      fetchMock,
      'http://127.0.0.1:4001/admin/operations/store-item-update-jobs/run%20update%2F27/changes?page=1&page_size=100&sort=created_at&sort_direction=desc'
    );
  });

  it('fetches store item update trace entries after a cursor', async () => {
    const log = {
      entries: [
        {
          created_at: '2026-07-11T20:01:00Z',
          event: 'item_update.item.fetch.http_error',
          id: 91,
          job_id: 27,
          payload: { message: 'Product detail returned HTTP 429', retry_in_seconds: 60 },
          run_id: 'run update/27',
          source: 'item_update'
        }
      ],
      has_more: false,
      job: { id: 27, run_id: 'run update/27', status: 'running' },
      next_cursor: 91
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: log }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getStoreItemUpdateJobLog('run update/27', 90)).resolves.toEqual(log);
    expectFetch(
      fetchMock,
      'http://127.0.0.1:4001/admin/operations/store-item-update-jobs/run%20update%2F27/log?after_id=90'
    );
  });

  it('loads failed continuous update attempts for a store', async () => {
    const records = [{ error: 'HTTP 429: Too Many Requests', id: 92, store_id: 12 }];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: records }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getStoreItemUpdateFailureAttempts(12, 24)).resolves.toEqual(records);
    expectFetch(
      fetchMock,
      'http://127.0.0.1:4001/admin/operations/store-item-update-failures?hours=24&store_id=12'
    );
  });

  it('loads the update monitor with a selected histogram store', async () => {
    const monitor = { histogram_store_id: 12, store_statistics: [] };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: monitor }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getStoreItemUpdateMonitor(72, 12)).resolves.toEqual(monitor);
    expectFetch(
      fetchMock,
      'http://127.0.0.1:4001/admin/operations/store-item-update-monitor?hours=72&histogram_store_id=12'
    );
  });

  it('runs the daily store item schedule operation', async () => {
    const run = {
      automatic_schedule_date: null,
      completed_at: '2026-08-05T10:00:01.000Z',
      error_detail: '',
      id: 9,
      scheduled_item_count: 100,
      scheduled_store_count: 4,
      started_at: '2026-08-05T10:00:00.000Z',
      status: 'COMPLETED',
      trigger: 'MANUAL',
      window_end: '2026-08-06T06:00:00.000Z',
      window_start: '2026-08-05T10:00:00.000Z'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: run }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.runStoreItemUpdateSchedule()).resolves.toMatchObject({
      status: 'COMPLETED',
      trigger: 'MANUAL'
    });
    expectFetch(
      fetchMock,
      'http://127.0.0.1:4001/admin/operations/store-item-update-schedule/run',
      { body: '{}', headers: { 'Content-Type': 'application/json' }, method: 'POST' }
    );
  });

  it('pauses and resumes continuous store item updates', async () => {
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { status: 'stopping' } }), {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { status: 'running' } }), {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        })
      );

    await expect(adminApi.pauseContinuousStoreItemUpdates()).resolves.toEqual({ status: 'stopping' });
    await expect(adminApi.resumeContinuousStoreItemUpdates()).resolves.toEqual({ status: 'running' });
    expectFetchNth(
      fetchMock,
      1,
      'http://127.0.0.1:4001/admin/operations/store-item-update-worker/pause',
      {
        body: '{}',
        headers: { 'Content-Type': 'application/json' },
        method: 'POST'
      }
    );
    expectFetchNth(
      fetchMock,
      2,
      'http://127.0.0.1:4001/admin/operations/store-item-update-worker/resume',
      {
        body: '{}',
        headers: { 'Content-Type': 'application/json' },
        method: 'POST'
      }
    );
  });

  it('fetches paged catalog items with page metadata', async () => {
    const records = [{ canonical_name: 'Coffee Rush', id: '377061', item_type: 'base_game' }];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: records,
          meta: {
            page: 1,
            page_size: 50,
            total: 70
          }
        }),
        {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        }
      )
    );

    await expect(adminApi.getItemsPage({ page: 1, pageSize: 50, sortColumnId: 'canonical_name' })).resolves.toEqual({
      page: 1,
      pageSize: 50,
      rows: records,
      total: 70
    });
    expectFetch(fetchMock, 'http://127.0.0.1:4001/items?page=1&page_size=50&sort=canonical_name');
  });

  it('fetches item-linked candidates', async () => {
    const records = [{ id: '3365', item_id: '77', title: 'Coffee Rush' }];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: records }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getItemLinkedCandidates('77')).resolves.toEqual(records);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/items/77/candidates');
  });

  it('fetches item-linked store items', async () => {
    const records = [{ id: '3365', item_id: '77', title: 'Coffee Rush' }];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: records }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getItemStoreItems('77')).resolves.toEqual(records);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/items/77/store-items');
  });

  it('fetches item taxonomy metadata', async () => {
    const taxonomy = {
      categories: [{ id: 1, value: 'Economic', value_es: 'Economico' }],
      families: [{ id: 2, value: 'Food & Drink: Coffee', value_es: 'Cafe' }],
      mechanics: [{ id: 3, value: 'Contracts', value_es: 'Contratos' }]
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: taxonomy }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getItemTaxonomy('77')).resolves.toEqual(taxonomy);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/items/77/taxonomy');
  });

  it('deletes item relationships with a DELETE request', async () => {
    const relationship = { id: '100', item_a_id: '77', item_b_id: '88', link_type: 'extension' };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: relationship }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.deleteItemRelationship('77', '100')).resolves.toEqual(relationship);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/items/77/relationships/100', {
      method: 'DELETE'
    });
  });

  it('deletes catalog items with a DELETE request', async () => {
    const item = { canonical_name: 'Coffee Rush', id: '77', reset_store_item_count: 2 };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: item }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.deleteItem('77')).resolves.toEqual(item);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/items/77', {
      method: 'DELETE'
    });
  });

  it('encodes table sort and filters in paged admin requests', async () => {
    const records = [{ canonical_domain: 'caravanagameshop.com', id: 'store-1' }];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: records,
          meta: {
            page: 0,
            page_size: 25,
            total: 1
          }
        }),
        {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        }
      )
    );

    await expect(
      adminApi.getStoreCandidatesPage({
        filters: {
          canonical_domain: 'caravana',
          status: ''
        },
        page: 0,
        pageSize: 25,
        sortColumnId: 'canonical_domain',
        sortDirection: 'asc'
      })
    ).resolves.toEqual({
      page: 0,
      pageSize: 25,
      rows: records,
      total: 1
    });

    expectFetch(fetchMock,
      'http://127.0.0.1:4001/discovery/stores?page=0&page_size=25&sort=canonical_domain&sort_direction=asc&filter_canonical_domain=caravana'
    );
  });

  it('fetches store item reviews for linked store items', async () => {
    const records = [{ candidate_id: 920, candidate_name: 'Cafe Barista', item_name: 'Coffee Rush' }];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: records }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getOfferReviews()).resolves.toEqual(records);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/discovery/offer-reviews');
  });

  it('generates Spanish item descriptions with a JSON body', async () => {
    const result = {
      description_es: 'Una descripcion en espanol lista para Ludora.',
      short_description: 'Prepara bebidas contra reloj.',
      metadata: { sourceBalance: 'mixed', warnings: [] },
      model: 'gpt-5.4-nano',
      prompt_version: 'description-generator-v2'
    };
    const payload = {
      boardgame_name: 'Cafe Barista',
      description_1: 'Complete customer orders to increase your ratings.',
      description_2: 'Vive la emocion de una cafeteria llena de pedidos.'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: result }), {
        headers: { 'Content-Type': 'application/json' },
        status: 201
      })
    );

    await expect(adminApi.generateDescription(payload)).resolves.toEqual(result);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/description-generations', {
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('creates store candidates with a JSON body', async () => {
    const store = { id: 'store-1', store_name: 'New Store' };
    const payload = {
      canonical_domain: 'newstore.mx',
      evidence: ['manual'],
      store_name: 'New Store',
      website_url: 'https://newstore.mx/'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: store }), {
        headers: { 'Content-Type': 'application/json' },
        status: 201
      })
    );

    await expect(adminApi.createStoreCandidate(payload)).resolves.toEqual(store);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/stores', {
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('updates store candidates with a JSON body', async () => {
    const store = { id: 'store-1', store_name: 'Updated Store' };
    const payload = {
      canonical_domain: 'example.mx',
      evidence: ['manual'],
      store_name: 'Updated Store',
      website_url: 'https://example.mx/'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: store }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.updateStoreCandidate('store-1', payload)).resolves.toEqual(store);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/stores/store-1', {
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
      method: 'PATCH'
    });
  });

  it('updates clean stores with a JSON body', async () => {
    const store = { id: '12', name: 'Updated Store' };
    const payload = {
      active: false,
      canonical_domain: 'example.mx',
      name: 'Updated Store',
      status: 'active',
      website_url: 'https://example.mx/'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: store }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.updateStore('12', payload)).resolves.toEqual(store);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/stores/12', {
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
      method: 'PATCH'
    });
  });

  it('fetches paged front page categories with page metadata', async () => {
    const records = [{ category_id: 5, category_name: 'Party Game', category_type: 'category', id: '1', order: 10, title: 'Need a laugh?' }];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: records,
          meta: {
            page: 0,
            page_size: 100,
            total: 1
          }
        }),
        {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        }
      )
    );

    await expect(
      adminApi.getFrontPageCategoriesPage({
        filters: { title: 'laugh' },
        page: 0,
        pageSize: 100,
        sortColumnId: 'title',
        sortDirection: 'asc'
      })
    ).resolves.toEqual({
      page: 0,
      pageSize: 100,
      rows: records,
      total: 1
    });

    expectFetch(fetchMock,
      'http://127.0.0.1:4001/front-page-categories?page=0&page_size=100&sort=title&sort_direction=asc&filter_title=laugh'
    );
  });

  it('creates, updates, and deletes front page categories', async () => {
    const category = { category_id: 5, category_type: 'category', id: '1', order: 10, title: 'Need a laugh?' };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ data: category }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.createFrontPageCategory({ category_id: 5, category_type: 'category', order: 10, title: 'Need a laugh?' })).resolves.toEqual(
      category
    );
    await expect(adminApi.updateFrontPageCategory('1', { category_id: 6, category_type: 'family', order: 20, title: 'Cozy nights' })).resolves.toEqual(
      category
    );
    await expect(adminApi.deleteFrontPageCategory('1')).resolves.toEqual(category);

    expectFetchNth(fetchMock, 1, 'http://127.0.0.1:4001/front-page-categories', {
      body: JSON.stringify({ category_id: 5, category_type: 'category', order: 10, title: 'Need a laugh?' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
    expectFetchNth(fetchMock, 2, 'http://127.0.0.1:4001/front-page-categories/1', {
      body: JSON.stringify({ category_id: 6, category_type: 'family', order: 20, title: 'Cozy nights' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'PATCH'
    });
    expectFetchNth(fetchMock, 3, 'http://127.0.0.1:4001/front-page-categories/1', {
      method: 'DELETE'
    });
  });

  it('fetches front page category taxonomy options', async () => {
    const rows = [
      {
        bgg_id: 1021,
        category_id: 5,
        category_type: 'category',
        front_page_category_id: null,
        game_count: 42,
        name: 'Party Game',
        name_es: 'Juego de fiesta'
      }
    ];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: rows }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getFrontPageCategoryOptions()).resolves.toEqual(rows);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/front-page-category-options');
  });

  it('fetches front page category taxonomy options with uncovered-game counts', async () => {
    const rows = [
      {
        bgg_id: 1021,
        category_id: 5,
        category_type: 'category',
        front_page_category_id: null,
        game_count: 7,
        name: 'Party Game',
        name_es: 'Juego de fiesta'
      }
    ];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: rows }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getFrontPageCategoryOptions({ onlyUnlinkedGames: true })).resolves.toEqual(rows);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/front-page-category-options?only_unlinked_games=true');
  });

  it('fetches products linked to a front page category taxonomy option', async () => {
    const rows = [
      {
        canonical_name: 'Coffee Rush',
        canonical_name_es: 'Cafeteria',
        id: 77,
        image_url: 'https://cdn.example/coffee.jpg',
        image_url_es: 'https://cdn.example/cafe.jpg',
        item_type: 'base_game',
        year_published: 2023
      }
    ];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: rows }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getFrontPageCategoryProducts('mechanic', 8)).resolves.toEqual(rows);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/front-page-category-options/mechanic/8/products');
  });

  it('starts random front page category item assignment with a POST request', async () => {
    const result = { assigned_count: 2, skipped_count: 1 };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: result }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.assignRandomFrontPageCategoryItems()).resolves.toEqual(result);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/front-page-categories/random-item-assignments', {
      method: 'POST'
    });
  });

  it('starts balanced front page category item assignment with a POST request', async () => {
    const result = { assigned_count: 3, skipped_count: 1, replaced_count: 4, removed_count: 1 };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: result }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.assignBalancedFrontPageCategoryItems()).resolves.toEqual(result);

    expectFetch(fetchMock,
      'http://127.0.0.1:4001/front-page-categories/balanced-random-item-assignments',
      {
        method: 'POST'
      }
    );
  });

  it('fetches front page preview rows', async () => {
    const rows = [
      {
        category_id: 5,
        category_name: 'Party Game',
        category_type: 'category',
        id: 1,
        order: 10,
        products: [
          {
            canonical_name: 'Coffee Rush',
            canonical_name_es: 'Cafeteria',
            id: 77,
            image_url: 'https://cdn.example/coffee.jpg',
            image_url_es: 'https://cdn.example/cafe.jpg',
            item_type: 'base_game',
            year_published: 2023
          }
        ],
        title: 'Party Game'
      }
    ];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: rows }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.getFrontPagePreview()).resolves.toEqual(rows);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/front-page-preview');
  });

  it('estimates image similarity with the item image as reference', async () => {
    const result = {
      score: 84.25,
      method: 'sift_homography_v1',
      matched_region: null,
      diagnostics: {
        reference_dimensions: { width: 400, height: 500 },
        candidate_dimensions: { width: 1200, height: 900 },
        reference_keypoints: 200,
        candidate_keypoints: 600,
        tentative_matches: 50,
        inliers: 42,
        inlier_ratio: 0.84,
        reference_hull_coverage: 0.44,
        reference_grid_coverage: 0.75,
        median_reprojection_error: 0.8,
        projected_area_ratio: 0.12,
        homography_valid: true
      }
    } as const;
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: result }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(
      adminApi.estimateImageSimilarity(
        'https://images.example/cafe-barista.jpg',
        'https://store.mx/cafe-barista.jpg'
      )
    ).resolves.toEqual(result);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/image-similarity', {
      body: JSON.stringify({
        reference_image_url: 'https://images.example/cafe-barista.jpg',
        candidate_image_url: 'https://store.mx/cafe-barista.jpg'
      }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: result }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await adminApi.estimateImageSimilarity('https://catalog.test/current', 'https://store.test/current', { includeHashSimilarity: true });
    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/image-similarity', {
      body: JSON.stringify({ reference_image_url: 'https://catalog.test/current', candidate_image_url: 'https://store.test/current', include_hash_similarity: true }),
      headers: { 'Content-Type': 'application/json' }, method: 'POST'
    });
  });

  it('updates store items with a JSON body', async () => {
    const itemCandidate = { id: '3365', listing_status: 'UNLISTED', title: 'Kitchen Rush Updated' };
    const payload = {
      description: 'Updated description',
      listing_status: 'UNLISTED',
      title: 'Kitchen Rush Updated'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: itemCandidate }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.updateItemCandidate('3365', payload)).resolves.toEqual(itemCandidate);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/listings/3365', {
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
      method: 'PATCH'
    });
  });

  it('deletes store items with a DELETE request', async () => {
    const itemCandidate = { id: '3365', item_id: 77, title: 'Kitchen Rush' };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: itemCandidate }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.deleteItemCandidate('3365')).resolves.toEqual(itemCandidate);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/listings/3365', {
      method: 'DELETE'
    });
  });

  it('confirms store items as boardgames with a POST request', async () => {
    const itemCandidate = { id: '3365', item_id: 77, listing_status: 'PENDING', title: 'Kitchen Rush' };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: itemCandidate }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.confirmItemCandidateBoardgame('3365')).resolves.toEqual(itemCandidate);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/listings/3365/confirm-boardgame', {
      method: 'POST'
    });
  });

  it('requests manual AI matching with a bodyless POST request', async () => {
    const response = {
      candidate: {
        id: '3365',
        item_id: 88,
        match_source: 'BGG',
        matched_bgg_id: 115746,
        matched_name: 'War of the Ring: Second Edition',
        title: 'La Guerra del Anillo'
      },
      result: {
        status: 'matched',
        item_id: 88,
        bgg_id: 115746,
        matched_name: 'War of the Ring: Second Edition'
      }
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: response }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.matchItemCandidateWithAi('3365')).resolves.toEqual(response);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/listings/3365/match-ai', {
      method: 'POST'
    });
  });

  it('updates store item listing status with a PATCH request', async () => {
    const itemCandidate = { id: '3365', item_id: 77, listing_status: 'LISTED', title: 'Kitchen Rush' };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: itemCandidate }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.updateItemCandidateListingStatus('3365', 'LISTED')).resolves.toEqual(itemCandidate);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/listings/3365/listing-status', {
      body: JSON.stringify({ listing_status: 'LISTED' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'PATCH'
    });
  });

  it('creates items from store items with a POST request', async () => {
    const itemCandidate = { id: '3365', item_id: 77, listing_status: 'PENDING', title: 'Kitchen Rush' };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: itemCandidate }), {
        headers: { 'Content-Type': 'application/json' },
        status: 201
      })
    );

    await expect(adminApi.createItemFromCandidate('3365')).resolves.toEqual(itemCandidate);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/listings/3365/create-item', {
      body: JSON.stringify({ bgg_id: '', implements: false }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('creates store items with an implementation reference payload', async () => {
    const itemCandidate = { id: '3365', item_id: 77, listing_status: 'PENDING', title: 'Kitchen Rush Mexico' };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: itemCandidate }), {
        headers: { 'Content-Type': 'application/json' },
        status: 201
      })
    );

    await expect(
      adminApi.createItemFromCandidate('3365', {
        bgg_id: '223953',
        implements: true,
        override_description: true
      })
    ).resolves.toEqual(itemCandidate);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/listings/3365/create-item', {
      body: JSON.stringify({ bgg_id: '223953', implements: true, override_description: true }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('creates items from BGG IDs for store items with a JSON body', async () => {
    const itemCandidate = { id: '3365', item_id: 77, listing_status: 'PENDING', matched_bgg_id: 377061 };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: itemCandidate }), {
        headers: { 'Content-Type': 'application/json' },
        status: 201
      })
    );

    await expect(adminApi.createItemFromBggId('3365', '377061')).resolves.toEqual(itemCandidate);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/listings/3365/create-item-from-bgg', {
      body: JSON.stringify({ bgg_id: '377061' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('imports catalog items directly from BGG IDs with a JSON body', async () => {
    const item = { bgg_id: 377061, canonical_name: 'Coffee Rush', id: 77 };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: item }), {
        headers: { 'Content-Type': 'application/json' },
        status: 201
      })
    );

    await expect(adminApi.importItemFromBggId('377061')).resolves.toEqual(item);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/items/import-from-bgg', {
      body: JSON.stringify({ bgg_id: '377061' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('updates catalog items with a JSON body', async () => {
    const item = { canonical_name: 'Coffee Rush Updated', id: '377061' };
    const payload = {
      canonical_name: 'Coffee Rush Updated',
      item_type: 'base_game',
      status: 'active'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: item }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.updateItem('377061', payload)).resolves.toEqual(item);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/items/377061', {
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
      method: 'PATCH'
    });
  });

  it('starts item discovery runs for clean stores with a POST request', async () => {
    const run = {
      completed_at: null,
      error: null,
      id: 'run-2',
      result: null,
      started_at: '2026-05-25T20:00:00Z',
      status: 'running',
      type: 'item_discovery'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: run }), {
        headers: { 'Content-Type': 'application/json' },
        status: 202
      })
    );

    await expect(adminApi.startStoreItemDiscoveryRun('12')).resolves.toEqual(run);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/operations/stores/12/item-discovery-runs', {
      method: 'POST'
    });
  });

  it('starts scoped item discovery runs with a JSON body', async () => {
    const run = {
      completed_at: null,
      error: null,
      id: 'run-discovery-selected',
      result: null,
      started_at: '2026-07-05T20:00:00Z',
      status: 'running',
      type: 'item_discovery'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: run }), {
        headers: { 'Content-Type': 'application/json' },
        status: 202
      })
    );

    await expect(adminApi.startStoreItemDiscoveryRun({ store_ids: [12, 34] })).resolves.toEqual(run);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/operations/item-discovery-runs', {
      body: JSON.stringify({ store_ids: [12, 34] }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('starts item update runs with a POST request', async () => {
    const run = {
      completed_at: null,
      error: null,
      id: 'run-3',
      result: {
        updated_items: 8
      },
      started_at: '2026-06-08T20:00:00Z',
      status: 'completed',
      type: 'item_update'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: run }), {
        headers: { 'Content-Type': 'application/json' },
        status: 202
      })
    );

    await expect(adminApi.startItemUpdateRun()).resolves.toEqual(run);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/operations/item-update-runs', {
      method: 'POST'
    });
  });

  it('starts item update runs for selected stores with a JSON body', async () => {
    const run = {
      completed_at: null,
      error: null,
      id: 'run-selected',
      result: {
        updated_items: 3
      },
      started_at: '2026-07-05T20:00:00Z',
      status: 'completed',
      type: 'item_update'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: run }), {
        headers: { 'Content-Type': 'application/json' },
        status: 202
      })
    );

    await expect(adminApi.startItemUpdateRun({ store_ids: [12, 34] })).resolves.toEqual(run);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/operations/item-update-runs', {
      body: JSON.stringify({ store_ids: [12, 34] }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('starts item update runs for all stores with a JSON body', async () => {
    const run = {
      completed_at: null,
      error: null,
      id: 'run-all',
      result: {
        updated_items: 8
      },
      started_at: '2026-07-05T20:00:00Z',
      status: 'completed',
      type: 'item_update'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: run }), {
        headers: { 'Content-Type': 'application/json' },
        status: 202
      })
    );

    await expect(adminApi.startItemUpdateRun({ all_stores: true })).resolves.toEqual(run);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/operations/item-update-runs', {
      body: JSON.stringify({ all_stores: true }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('starts item embedding runs with a refresh mode', async () => {
    const run = {
      completed_at: null,
      error: null,
      id: 'run-4',
      result: {
        embedded_items: 8,
        model: 'text-embedding-3-small',
        refresh_mode: 'missing',
        selected_items: 8
      },
      started_at: '2026-06-13T20:00:00Z',
      status: 'completed',
      type: 'item_embeddings'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: run }), {
        headers: { 'Content-Type': 'application/json' },
        status: 202
      })
    );

    await expect(adminApi.startItemEmbeddingRun('missing')).resolves.toEqual(run);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/operations/item-embedding-runs', {
      body: JSON.stringify({ refresh_mode: 'missing' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('cancels a running discovery operation with a POST request', async () => {
    const run = {
      completed_at: null,
      error: null,
      id: 'run-5',
      result: null,
      started_at: '2026-06-27T08:00:00Z',
      status: 'cancelling',
      type: 'item_discovery'
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: run }), {
        headers: { 'Content-Type': 'application/json' },
        status: 202
      })
    );

    await expect(adminApi.cancelStoreDiscoveryRun('run-5')).resolves.toEqual(run);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/operations/store-discovery-runs/run-5/cancel', {
      method: 'POST'
    });
  });

  it('approves store candidates with a POST request', async () => {
    const store = { id: 'store-1', status: 'ACCEPTED', store_name: 'Accepted Store' };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: store }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.approveStoreCandidate('store-1')).resolves.toEqual(store);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/stores/store-1/approve', {
      method: 'POST'
    });
  });

  it('rejects store candidates with a POST request', async () => {
    const store = { id: 'store-1', status: 'REJECTED', store_name: 'Rejected Store' };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: store }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(adminApi.rejectStoreCandidate('store-1')).resolves.toEqual(store);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/discovery/stores/store-1/reject', {
      method: 'POST'
    });
  });

  it('loads the cover-flattening source and creates a normalized manual candidate', async () => {
    const workflow = {
      automatic_error: null,
      candidates: [
        {
          aspect_ratio: 0.8,
          aspect_ratio_method: 'edge_average',
          construction: 'manual corner selection',
          height: 500,
          index: 3,
          square_snapped: false,
          vanishing_confidence: 0,
          width: 400
        }
      ],
      created_at: '2026-07-14T12:00:00.000Z',
      expires_at: '2026-07-14T12:30:00.000Z',
      item_id: 77,
      perspective: 'two_faces',
      source_field: 'image_url',
      store_item_id: null,
      workflow_id: 'flatten-77'
    };
    const points = [
      { x: 0.1, y: 0.2 },
      { x: 0.9, y: 0.2 },
      { x: 0.9, y: 0.8 },
      { x: 0.1, y: 0.8 }
    ];
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response('source', {
          headers: { 'Content-Type': 'image/png' },
          status: 200
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: workflow }), {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        })
      );

    const source = await adminApi.getCoverFlatteningSource('flatten-77');
    expect(source.size).toBe(6);
    expect(source.type).toBe('image/png');
    await expect(adminApi.createManualCoverFlatteningCandidate('flatten-77', points)).resolves.toEqual(workflow);

    expectFetchNth(
      fetchMock,
      1,
      'http://127.0.0.1:4001/admin/cover-flattening-workflows/flatten-77/source'
    );
    expectFetchNth(
      fetchMock,
      2,
      'http://127.0.0.1:4001/admin/cover-flattening-workflows/flatten-77/manual-candidate',
      {
        body: JSON.stringify({ points }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST'
      }
    );
  });

  it('sends the reviewer-selected trim when accepting a cover candidate', async () => {
    const accepted = {
      item_id: 77,
      optimized_size_bytes: 88_000,
      output_aspect_ratio: 1.25,
      public_url: 'https://cdn.example/boardgame/cover.webp',
      s3_key: 'boardgame/cover.webp',
      target_field: 'image_url_es',
      trim_fraction: 0.001
    };
    const { adminApi } = await importClient();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: accepted }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200
      })
    );

    await expect(
      adminApi.acceptCoverFlattening('flatten-77', 1, 'image_url_es', 1.25, 0.001)
    ).resolves.toEqual(accepted);

    expectFetch(fetchMock, 'http://127.0.0.1:4001/admin/cover-flattening-workflows/flatten-77/accept', {
      body: JSON.stringify({
        candidate_index: 1,
        aspect_ratio: 1.25,
        target_field: 'image_url_es',
        trim_fraction: 0.001
      }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });
});
