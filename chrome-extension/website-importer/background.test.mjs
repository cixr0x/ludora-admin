import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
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
    crypto: webcrypto,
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

test('the toolbar sends the capture with Admin credentials and opens a fresh Admin URL for each review', async () => {
  const sourceUrl = 'https://publisher.example/game';
  const { handler, tabs, requests } = configure(sourceUrl);
  await handler({ id: 1, url: sourceUrl });
  await handler({ id: 1, url: sourceUrl });
  assert.equal(requests[0].url, 'http://127.0.0.1:4001/admin/website-imports');
  assert.equal(requests[0].options.credentials, 'include');
  assert.match(requests[0].options.body, /A reviewed game/);
  assert.equal(tabs.length, 2);
  const reviews = tabs.map((tab) => new URL(tab));
  const parameters = reviews.map((review) => {
    assert.equal(review.origin, 'http://127.0.0.1:5173');
    assert.equal(review.pathname, '/');
    assert.equal(review.hash, '#website-import?id=12345678-1234-1234-1234-123456789abc');
    assert.deepEqual([...review.searchParams.keys()], ['website_import_reload']);
    const nonce = review.searchParams.get('website_import_reload');
    assert.match(nonce, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.doesNotMatch(review.search, /12345678-1234-1234-1234-123456789abc|publisher\.example|reviewed.game/i);
    return nonce;
  });
  assert.notEqual(parameters[0], parameters[1]);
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
