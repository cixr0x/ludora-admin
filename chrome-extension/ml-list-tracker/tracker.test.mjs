import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';

const { JSDOM } = createRequire(new URL('../../ludora-admin-ui/package.json', import.meta.url))('jsdom');
const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const account = 'https://myaccount.mercadolibre.com.mx/bookmarks/wishlist/hub/detail/';
const list = account + '11111111-2222-3333-4444-555555555555';
const other = account + 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const catalog = 'https://listado.mercadolibre.com.mx/juegos-de-mesa';
const product = 'https://www.mercadolibre.com.mx/juego/p/MLM64539995';
const article = 'https://articulo.mercadolibre.com.mx/MLM-3225064147-juego-_JM?sid=bookmarks';
const promoted = 'https://click1.mercadolibre.com.mx/mclics/clicks/external/MLM/count?a=xyz'
  + '&pdp_filters=deal%3AMLM1424111-1%7Citem_id%3AMLM5440299134#polycard_client=search&sid=search';
const seller = id => product + '#polycard_client=wishlist&wid=MLM' + id;
const check = '.ludora-ml-check';
const status = '.ludora-ml-status';

function card(href, isList) {
  const title = '<a class="poly-component__title" href="' + href + '">Juego</a>';
  return '<div class="build-list__list-item__card poly-card"><div class="poly-card__portada"></div>'
    + '<div class="poly-card__content">' + (isList ? title : '<h3>' + title + '</h3>')
    + '<a href="' + seller(999) + '">Otra oferta</a><button>Guardar</button></div></div>';
}

function page(urls, total, pages = [], active = 1) {
  return '<div class="affiliate-detail"><h1>Lista de afiliados</h1>'
    + '<span class="affiliate-detail__products-amount">' + total + ' productos</span>'
    + '<div class="affiliate-detail__list"><ul class="build-list">'
    + urls.map(href => '<li class="build-list__list-item">' + card(href, true) + '</li>').join('')
    + '</ul></div><div class="andes-pagination"><span class="andes-pagination__button--current">'
    + active + '</span>' + pages.map(href => '<a class="andes-pagination__link" href="' + href + '">Página</a>').join('')
    + '<span class="andes-pagination__button--disabled"><a class="andes-pagination__link" href="?page=11">Siguiente</a></span>'
    + '</div><aside>' + card(seller(12345), true) + '</aside></div>';
}

function results(urls) {
  return urls.map(url => '<div class="ui-search-layout__item"><div class="ui-search-result__wrapper">'
    + card(url, false) + '</div></div>').join('');
}

function html(url, markup) {
  return { url, ok: true, redirected: false, headers: new Headers({ 'Content-Type': 'text/html; charset=utf-8' }),
    text: async () => markup };
}

async function until(condition, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(5);
  }
  assert.fail('Timed out waiting for ' + condition);
}

// Each simulated tab has a separate isolated world and shares only extension storage and locks.
function profile(t, initial = {}) {
  const registry = { ...initial };
  const listeners = new Set();
  const locks = new Set();
  const writes = [];
  const requests = [];
  const open = (url, markup, fetchPage) => {
    const dom = new JSDOM(markup, { url, runScripts: 'outside-only' });
    const { window } = dom;
    const timers = window.setTimeout.bind(window);
    window.setTimeout = (callback, ms) => timers(callback, ms === 500 ? 10 : 1);
    window.AbortSignal = AbortSignal;
    window.AbortController = AbortController;
    window.fetch = async (href, options) => {
      requests.push({ from: url, href, options });
      return fetchPage(href, options);
    };
    window.navigator.locks = {
      async request(key, options, run) {
        if (locks.has(key)) return run(null);
        locks.add(key);
        try { await run({}); } finally { locks.delete(key); }
      }
    };
    window.chrome = { storage: {
      local: {
        get: async () => ({ ...registry }),
        async set(values) {
          writes.push({ from: url, values: { ...values } });
          Object.assign(registry, values);
          const changes = Object.fromEntries(Object.entries(values).map(([id, newValue]) => [id, { newValue }]));
          for (const notify of listeners) notify(changes, 'local');
        }
      },
      onChanged: { addListener: notify => listeners.add(notify) }
    } };
    for (const file of manifest.content_scripts[0].js) vm.runInContext(read(file), dom.getInternalVMContext(), { filename: file });
    t.after(() => window.close());
    return window.document;
  };
  return { open, registry, requests, writes };
}

test('only exact seller IDs from the intended product and ad links count', () => {
  const { sellerId } = vm.runInNewContext(read('tracker.js') + '\nLudoraML', { URL, URLSearchParams });
  assert.equal(sellerId(article), 'MLM3225064147');
  assert.equal(sellerId(promoted), 'MLM5440299134');
  assert.equal(sellerId(product + '?pdp_filters=deal%3AMLM1424111-1#searchVariation=MLMU154&wid=MLM3881053717'), 'MLM3881053717');
  assert.equal(sellerId('https://www.mercadolibre.com.mx/juego/up/MLMU4155443663'
    + '?pdp_filters=item_id%3AMLM5582106616&sid=bookmarks#polycard_client=wishlist&wid=MLM5582106616'), 'MLM5582106616');
  for (const url of [product, product + '?pdp_filters=deal%3AMLM1234#searchVariation=MLMU1234',
    article + '#wid=MLM2', seller(1) + '&wid=MLM2', seller(1) + '&pdp_filters=item_id%3AMLM2',
    seller(1) + 'bad', product + '?wid=MLMU1234', seller(1).replace('www.', 'evil.'),
    'https://www.mercadolibre.com.mx.example/a/p/MLM42?wid=MLM1', 'javascript:alert(1)']) {
    assert.equal(sellerId(url), null, url);
  }
});

test('catalog is read-only, respects seller differences and updates on storage and reused cards', async t => {
  const { open, registry, requests, writes } = profile(t, { MLM999: true });
  const feed = open(catalog, results([seller(1), seller(2), promoted]));
  const title = feed.querySelector('.poly-component__title');
  await delay(15);
  assert.equal(feed.querySelectorAll(check).length, 0);
  assert.equal(feed.querySelector(status), null);
  const first = open(list + '#hub', page([seller(1), seller(1)], 2));
  const second = open(other, page([article, promoted], 2));
  await until(() => first.querySelectorAll(check).length === 2 && second.querySelectorAll(check).length === 2
    && feed.querySelectorAll(check).length === 2);
  assert.deepEqual(registry, { MLM999: true, MLM1: true, MLM3225064147: true, MLM5440299134: true });
  assert.equal(title.getAttribute('href'), seller(1));
  assert.ok(feed.querySelector(check).getAttribute('aria-label'));
  assert.equal(feed.querySelector('a ' + check + ', button ' + check), null);
  title.href = seller(2);
  await until(() => feed.querySelectorAll(check).length === 1);
  first.querySelector('.affiliate-detail__list').innerHTML = '<ul class="build-list">'
    + '<li class="build-list__list-item">' + card(seller(2), true) + '</li></ul>';
  await until(() => feed.querySelectorAll(check).length === 3);
  assert.equal(registry.MLM1, true);
  assert.equal(registry.MLM2, true);
  assert.equal(writes.length, 3);
  assert.equal(writes.some(write => write.from === catalog), false);
  assert.equal(requests.length, 0);
});

test('replacing a visible seller preserves the history without inflating list progress', async t => {
  const { open, registry } = profile(t);
  const doc = open(list, page([seller(1), product], 2));
  await until(() => doc.querySelector(status)?.textContent.includes('1 de 2'));
  doc.querySelector('.poly-component__title').href = seller(2);
  await until(() => registry.MLM2);
  assert.deepEqual(registry, { MLM1: true, MLM2: true });
  assert.match(doc.querySelector(status).textContent, /1 de 2 registradas · Parcial/);
});

test('scans safe same-list pages sequentially from any page, without running fetched scripts or looping', async t => {
  const { open, requests, registry } = profile(t);
  let simultaneous = 0;
  let peak = 0;
  const doc = open(list + '?page=2#hub', page([seller(2)], 4, [
    '?page=1', list + '?page=3', '?page=3', '?page=0', '?page=9&other=1',
    other + '?page=3', 'https://example.com/?page=4', 'javascript:alert(1)', '/login?page=5'
  ], 2), async href => {
    peak = Math.max(peak, ++simultaneous);
    await delay(5);
    simultaneous--;
    const index = Number(new URL(href).searchParams.get('page'));
    return html(href, page([seller(index)], 4, ['?page=1', '?page=2', '?page=4'], index)
      + '<script>window.executed = true;</script><img src="https://example.com/probe">');
  });
  await until(() => doc.querySelector(status)?.textContent.includes('Lista revisada'));
  assert.deepEqual(registry, { MLM1: true, MLM2: true, MLM3: true, MLM4: true });
  assert.equal(doc.defaultView.executed, undefined);
  assert.equal(doc.querySelector('img'), null);
  assert.equal(doc.querySelectorAll(check).length, 1);
  assert.equal(peak, 1);
  assert.deepEqual(requests.map(req => req.href), [1, 3, 4].map(n => list + '?page=' + n));
  for (const { options } of requests) {
    assert.equal(options.redirect, 'error');
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.credentials, 'same-origin');
  }
});

test('a blocked or redirected page preserves visible items, stops further requests and shows a fallback', async t => {
  const { open, requests, registry } = profile(t);
  const doc = open(list, page([seller(1)], 3, ['?page=2', '?page=3']), async href =>
    ({ ...html(href, page([seller(2)], 3, [], 2)), redirected: true }));
  await until(() => doc.querySelector(status)?.textContent.includes('Parcial'));
  doc.querySelector('.poly-component__title').href = seller(4);
  await until(() => registry.MLM4);
  assert.deepEqual(registry, { MLM1: true, MLM4: true });
  assert.equal(requests.length, 1);
  assert.match(doc.querySelector(status).textContent, /Abre las páginas restantes/);
});

test('only affiliate detail pages can write and simultaneous tabs do not repeat a scan', async t => {
  const { open, requests, registry } = profile(t);
  open(account + 'unrecognized', page([seller(404)], 1));
  open(list, page([seller(405)], 1).replace('class="affiliate-detail"', 'class="ordinary-wishlist"'));
  const markup = page([seller(1)], 2, ['?page=2']);
  const fetchPage = async href => html(href, page([seller(2)], 2, [], 2));
  open(list, markup, fetchPage);
  open(list, markup, fetchPage);
  await until(() => registry.MLM2);
  await delay(25);
  assert.deepEqual(registry, { MLM1: true, MLM2: true });
  assert.equal(requests.length, 1);
});

test('moving to page two while the tab holds the scan lock still registers page three', async t => {
  const { open, registry, requests } = profile(t);
  const doc = open(list, page([seller(1)], 3, ['?page=2', '?page=3']), async href => {
    const index = Number(new URL(href).searchParams.get('page'));
    return html(href, page([seller(index)], 3, [], index));
  });
  const tab = doc.defaultView;
  const timer = tab.setTimeout;
  let release;
  tab.setTimeout = (callback, ms) => {
    if (ms !== 500 || release) return timer(callback, ms);
    release = callback;
  };
  await until(() => release);
  tab.history.pushState({}, '', '?page=2#hub');
  doc.body.innerHTML = page([seller(2)], 3, ['?page=1', '?page=3'], 2);
  await until(() => registry.MLM2);
  release();
  await until(() => registry.MLM3 || doc.querySelector(status)?.textContent.includes('Otra pestaña'));
  assert.deepEqual(registry, { MLM1: true, MLM2: true, MLM3: true });
  assert.equal(requests.filter(req => req.href === list + '?page=3').length, 1);
  assert.match(doc.querySelector(status).textContent, /Lista revisada/);
});

test('a late pager starts the scan and navigation cancels an in-flight page before it can write', async t => {
  const { open, registry, requests } = profile(t);
  let finish;
  const doc = open(list, page([seller(1)], 2), href => new Promise(resolve => {
    finish = () => resolve(html(href, page([seller(2)], 2, [], 2)));
  }));
  await until(() => registry.MLM1);
  doc.querySelector('.andes-pagination').insertAdjacentHTML('beforeend', '<a class="andes-pagination__link" href="?page=2">2</a>');
  await until(() => requests.length === 1);
  doc.defaultView.history.pushState({}, '', '/bookmarks/wishlist/');
  doc.body.replaceChildren();
  await until(() => requests[0].options.signal.aborted);
  finish();
  await delay(20);
  assert.deepEqual(registry, { MLM1: true });
  assert.equal(doc.querySelector(status), null);
});

test('the scan stops at its page budget even when every page advertises another one', async t => {
  const { open, requests } = profile(t);
  const doc = open(list, page([seller(1)], 100, ['?page=2']), async href => {
    const index = Number(new URL(href).searchParams.get('page'));
    return html(href, page([seller(index)], 100, ['?page=' + (index + 1)], index));
  });
  await until(() => doc.querySelector(status)?.textContent.includes('Límite de páginas'), 5000);
  assert.equal(requests.length, 49);
  assert.match(doc.querySelector(status).textContent, /50 de 100 registradas · Parcial/);
});
