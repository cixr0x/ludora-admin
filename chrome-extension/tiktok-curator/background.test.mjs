import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const backgroundSource = await readFile(new URL('./background.js', import.meta.url), 'utf8');
const manifest = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8'));
const productionApi = 'https://admin.ludora.bobbycrimson.com/api';
const localApi = 'http://127.0.0.1:4001';

test('defaults to the production API and includes the existing Admin session cookie', async () => {
  const harness = createHarness({
    responses: [jsonResponse(200, { data: { id: 77 } })]
  });

  const response = await harness.send({ type: 'loadNextItem' });

  assert.equal(response.ok, true);
  assert.equal(response.data.adminUrl, productionApi);
  assert.equal(response.data.currentItem.id, 77);
  assert.ok(manifest.host_permissions.includes('https://admin.ludora.bobbycrimson.com/*'));
  assert.equal(harness.fetchCalls.length, 1);
  assert.equal(harness.fetchCalls[0].url, `${productionApi}/admin/tutorial-curation/next`);
  assert.equal(harness.fetchCalls[0].options.credentials, 'include');
  assert.equal(harness.fetchCalls[0].options.redirect, 'error');
});

for (const { adminUrl, api, ui } of [
  { adminUrl: '  ', api: productionApi, ui: 'https://admin.ludora.bobbycrimson.com' },
  { adminUrl: ` ${localApi}/ `, api: localApi, ui: 'http://127.0.0.1:5173' },
  { adminUrl: 'http://localhost:4001', api: 'http://localhost:4001', ui: 'http://localhost:5173' }
]) {
  test(`authentication failures direct the user to ${ui}`, async () => {
    const harness = createHarness({
      storage: { adminUrl },
      responses: [jsonResponse(401, { error: { message: 'Authentication required' } })]
    });

    const response = await harness.send({ type: 'loadNextItem' });

    assert.equal(harness.fetchCalls[0].url, `${api}/admin/tutorial-curation/next`);
    assert.equal(response.ok, false);
    assert.equal(response.error, `Authentication required. Sign in to Ludora Admin at ${ui}, then try again.`);
  });
}

test('rejects an unsupported override before making a request', async () => {
  const harness = createHarness({ storage: { adminUrl: 'https://example.com/api' } });
  const response = await harness.send({ type: 'loadNextItem' });

  assert.equal(response.ok, false);
  assert.match(response.error, /Unsupported Admin API URL/);
  assert.equal(harness.fetchCalls.length, 0);
});

test('keeps legacy loopback state separate from the production load, skip, and save flows', async () => {
  const storage = { adminUrl: localApi, currentItem: { id: 77 }, skippedItemIds: [41] };
  const itemId = '9007199254740993';
  const video = { caption: 'How to play', title: 'A tutorial', url: 'https://www.tiktok.com/@creator/video/123' };
  const harness = createHarness({
    storage,
    responses: [
      jsonResponse(200, { data: { id: 77 } }),
      jsonResponse(200, { data: { id: itemId } }),
      jsonResponse(201, { data: { id: 32, status: 'published' } }),
      jsonResponse(200, { data: { id: 78 } })
    ]
  });

  const localState = (await harness.send({ type: 'getState' })).data;
  assert.equal(localState.currentItem.id, 77);
  assert.deepEqual([...localState.skippedItemIds], [41]);

  delete storage.adminUrl;
  const initialProductionState = (await harness.send({ type: 'getState' })).data;
  assert.equal(initialProductionState.currentItem, null);
  assert.equal(initialProductionState.skippedItemIds.length, 0);

  const productionState = (await harness.send({ type: 'loadNextItem' })).data;
  assert.equal(productionState.currentItem.id, 77);
  const skip = { type: 'skipCurrentItem', itemId: 77 };
  const save = { type: 'saveTutorialLink', itemId, ...video };
  for (const message of [skip, { ...save, itemId: 77 }]) {
    const staleAction = await harness.send({ ...message, adminUrl: localState.adminUrl });
    assert.equal(staleAction.ok, false);
    assert.match(staleAction.error, /Admin connection changed/);
  }
  assert.equal(harness.fetchCalls.length, 1);

  const skipped = await harness.send({ ...skip, adminUrl: productionState.adminUrl });
  assert.deepEqual([...skipped.data.skippedItemIds], [77]);
  const restored = await harness.send({ type: 'getState' });
  assert.equal(restored.data.currentItem.id, itemId);

  const saved = await harness.send({ ...save, adminUrl: restored.data.adminUrl });
  assert.equal(saved.data.status, 'published');
  assert.deepEqual(harness.fetchCalls.map(({ url }) => url), [
    `${productionApi}/admin/tutorial-curation/next`,
    `${productionApi}/admin/tutorial-curation/next?exclude_item_ids=77`,
    `${productionApi}/admin/tutorial-curation/items/${itemId}/tutorial-links`
  ]);
  const { options } = harness.fetchCalls[2];
  assert.equal(options.method, 'POST');
  assert.equal(options.credentials, 'include');
  assert.deepEqual(JSON.parse(options.body), video);

  const afterSave = await harness.send({ type: 'getState' });
  assert.equal(afterSave.data.currentItem, null);
  assert.deepEqual([...afterSave.data.skippedItemIds], [77]);
  storage.adminUrl = localApi;
  const restoredLocal = await harness.send({ type: 'getState' });
  assert.equal(restoredLocal.data.currentItem.id, 77);
  assert.deepEqual([...restoredLocal.data.skippedItemIds], [41]);

  const loadedLocal = await harness.send({ type: 'loadNextItem' });
  assert.equal(loadedLocal.data.currentItem.id, 78);
  assert.equal(harness.fetchCalls[3].url, `${localApi}/admin/tutorial-curation/next?exclude_item_ids=41`);
});

function createHarness({ responses = [], storage = {} }) {
  const fetchCalls = [];
  let listener;
  const context = vm.createContext({
    URL,
    chrome: {
      runtime: {
        onMessage: {
          addListener(value) {
            listener = value;
          }
        }
      },
      storage: {
        local: {
          async get(defaults) {
            return { ...defaults, ...storage };
          },
          async set(values) {
            Object.assign(storage, values);
          }
        }
      }
    },
    fetch: async (url, options) => {
      fetchCalls.push({ options, url });
      return responses[fetchCalls.length - 1];
    }
  });
  vm.runInContext(backgroundSource, context, { filename: 'background.js' });

  return {
    fetchCalls,
    send(message) {
      return new Promise((resolve) => {
        assert.equal(listener(message, {}, resolve), true);
      });
    }
  };
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload;
    }
  };
}
