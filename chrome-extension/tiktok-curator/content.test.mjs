import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const contentSource = await readFile(new URL('./content.js', import.meta.url), 'utf8');
const context = vm.createContext({
  document: {
    getElementById() {
      return {};
    }
  },
  URL
});
vm.runInContext(contentSource, context, { filename: 'content.js' });

test('keeps Spanish and English catalog names separately available to the panel', () => {
  const names = vm.runInContext(
    `localizedNames({ id: 77, canonical_name_es: 'Aventureros al Tren', canonical_name: 'Ticket to Ride' })`,
    context
  );

  assert.equal(names.spanish, 'Aventureros al Tren');
  assert.equal(names.english, 'Ticket to Ride');
});

test('uses an item fallback independently for a missing localized name', () => {
  const names = vm.runInContext(`localizedNames({ id: 88, canonical_name_es: '', canonical_name: 'Azul' })`, context);

  assert.equal(names.spanish, 'Item 88');
  assert.equal(names.english, 'Azul');
});

test('curation controls require trusted clicks', async () => {
  const adminUrl = 'https://admin.ludora.bobbycrimson.com/api';
  const videoUrl = 'https://www.tiktok.com/@creator/video/123';
  const item = { id: 77, canonical_name: 'Azul' };
  const location = { href: videoUrl };
  const actions = ['load-next', 'skip-item', 'save-video', 'open-search'];
  const clicks = new Map();
  const messages = [];
  const nodes = new Map([
    ['[data-role="item"]', { classList: { add() {}, remove() {} }, querySelector: () => null }],
    ['[data-role="status"]', { dataset: {} }]
  ]);
  for (const action of actions) {
    nodes.set(`[data-action="${action}"]`, {
      addEventListener(event, handler) {
        assert.equal(event, 'click');
        clicks.set(action, handler);
      }
    });
  }
  vm.runInNewContext(contentSource, {
    URL,
    window: { location },
    document: {
      getElementById: () => null,
      createElement: () => ({ querySelector: (selector) => nodes.get(selector) }),
      querySelector: () => null,
      documentElement: { appendChild() {} }
    },
    chrome: {
      runtime: {
        sendMessage(message, respond) {
          messages.push({ ...message });
          const data = message.type === 'saveTutorialLink' ? { id: 91 } : { adminUrl, currentItem: item };
          respond({ ok: true, data });
        }
      }
    }
  }, { filename: 'content.js' });
  await Promise.resolve();

  for (const action of actions) {
    assert.equal(nodes.get(`[data-action="${action}"]`).disabled ?? false, false);
    await clicks.get(action)({ isTrusted: false });
  }
  assert.deepEqual(messages, [{ type: 'getState' }]);
  assert.equal(location.href, videoUrl);

  await clicks.get('load-next')({ isTrusted: true });
  await clicks.get('skip-item')({ isTrusted: true });
  await clicks.get('open-search')({ isTrusted: true });
  assert.equal(new URL(location.href).searchParams.get('q'), 'Azul juego de mesa como jugar tutorial');

  location.href = videoUrl;
  await clicks.get('save-video')({ isTrusted: true });
  assert.deepEqual(messages.slice(1), [
    { type: 'loadNextItem' },
    { type: 'skipCurrentItem', itemId: 77, adminUrl },
    { type: 'saveTutorialLink', itemId: 77, adminUrl, caption: '', title: '', url: videoUrl }
  ]);
});
