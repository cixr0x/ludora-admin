import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('./background.js', import.meta.url), 'utf8');

function configure(sourceUrl, status = 201) {
  const tabs = [];
  const requests = [];
  let handler;
  runInNewContext(script, {
    URL,
    AbortSignal,
    importScripts() {},
    adminTarget: { api: 'http://127.0.0.1:4001', ui: 'http://127.0.0.1:5173/' },
    captureWebsite() {},
    fetch(url, options) {
      requests.push({ url, options });
      return { status, ok: status === 201, json: async () => ({ data: { id: '12345678-1234-1234-1234-123456789abc' } }) };
    },
    chrome: {
      action: { onClicked: { addListener: (callback) => { handler = callback; } } },
      scripting: { executeScript: async () => [{ result: { sourceUrl, text: 'A reviewed game' } }] },
      runtime: { getURL: (path) => 'chrome-extension://importer/' + path },
      tabs: { create({ url }) { tabs.push(url); } }
    }
  });
  return { handler, tabs, requests };
}

test('the toolbar sends the active capture with Admin credentials and opens only an opaque reference', async () => {
  const sourceUrl = 'https://publisher.example/game';
  const { handler, tabs, requests } = configure(sourceUrl);
  await handler({ id: 1, url: sourceUrl });
  assert.equal(requests[0].url, 'http://127.0.0.1:4001/admin/website-imports');
  assert.equal(requests[0].options.credentials, 'include');
  assert.match(requests[0].options.body, /A reviewed game/);
  assert.deepEqual(tabs, ['http://127.0.0.1:5173/#website-import?id=12345678-1234-1234-1234-123456789abc']);
});

test('same-origin navigation is rejected and a logged-out editor gets an actionable sign-in message', async () => {
  const sourceUrl = 'https://publisher.example/game';
  const changed = configure('https://publisher.example/next-game');
  await changed.handler({ id: 1, url: sourceUrl });
  assert.equal(changed.requests.length, 0);
  assert.deepEqual(changed.tabs, ['chrome-extension://importer/error.html#capture']);
  const loggedOut = configure(sourceUrl, 401);
  await loggedOut.handler({ id: 1, url: sourceUrl });
  assert.deepEqual(loggedOut.tabs, ['chrome-extension://importer/error.html#sign-in']);
});
