import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(new URL('../../ludora-admin-ui/package.json', import.meta.url));
const { JSDOM } = require('jsdom');
const captureWebsite = runInNewContext(
  readFileSync(new URL('./capture.js', import.meta.url), 'utf8') + '\ncaptureWebsite;'
);

test('captures publisher facts, selection, and bounded metadata while excluding private inputs', () => {
  const { window } = new JSDOM(`
    <head>
      <title>River Market</title>
      <meta property="og:image" content="/box.jpg">
      <script type="application/ld+json">{"@type":"Product","name":"River Market","description":"A card game","sku":"private sku"}</script>
    </head>
    <body><nav>Navigation</nav><main>
      <h1>River Market</h1>
      <section id="details"></section>
      <form><label>Private checkout field<input value="Private input"></label><textarea>Private textarea</textarea></form>
      <div contenteditable="true">Private editable text</div>
    </main></body>
  `, { url: 'https://publisher.example/game?edition=2', pretendToBeVisual: true });
  const details = window.document.getElementById('details');
  details.textContent = '2–4 players, 30 minutes.';
  const range = window.document.createRange();
  range.selectNodeContents(window.document.querySelector('main'));
  window.getSelection().addRange(range);

  const capture = captureWebsite(window.document, window);
  assert.equal(capture.sourceUrl, 'https://publisher.example/game?edition=2');
  assert.equal(capture.headings[0], 'River Market');
  assert.match(capture.text, /2–4 players, 30 minutes/);
  assert.match(capture.selection, /2–4 players, 30 minutes/);
  assert.doesNotMatch(JSON.stringify(capture), /Private|Navigation|private sku/);
  assert.equal(capture.images[0], 'https://publisher.example/box.jpg');
  assert.ok(capture.metadata.some(({ key, value }) => key === 'schema.name' && value === 'River Market'));
});

test('captures facts from collapsed content while keeping selection and page images visibility-filtered', () => {
  const { window } = new JSDOM(`
    <head><style>.accordion-body { display: none; }</style></head>
    <body>
      <section hidden>Outside the main content</section>
      <main>
        <h1>River Market</h1>
        <div class="accordion-body">
          <h2>Specifications</h2>
          <p>2–4 players</p>
          <img src="/collapsed-box.jpg">
          <form><p>Private checkout field</p><img src="/checkout.jpg"></form>
        </div>
        <section hidden><h2>Playing time</h2><p>30 minutes</p></section>
        <section aria-hidden="true"><h2>Age range</h2><p>Ages 8 and up</p></section>
        <img src="/box.jpg">
      </main>
    </body>
  `, { url: 'https://publisher.example/game' });
  const range = window.document.createRange();
  range.selectNodeContents(window.document.querySelector('main'));
  window.getSelection().addRange(range);

  const capture = captureWebsite(window.document, window);
  assert.equal(capture.text, 'River Market Specifications 2–4 players Playing time 30 minutes Age range Ages 8 and up');
  assert.deepEqual(Array.from(capture.headings), ['River Market', 'Specifications', 'Playing time', 'Age range']);
  assert.equal(capture.selection, 'River Market');
  assert.deepEqual(Array.from(capture.images), ['https://publisher.example/box.jpg']);
});

test('bounds long text, image candidates and large structured metadata', () => {
  const { window } = new JSDOM('<body><main></main></body>', { url: 'https://publisher.example/game' });
  const main = window.document.querySelector('main');
  main.innerHTML = '<p>' + 'A'.repeat(25_000) + '</p>' +
    Array.from({ length: 35 }, (_, index) => `<img src="/box-${index}.jpg">`).join('');
  const script = window.document.createElement('script');
  script.type = 'application/ld+json';
  script.textContent = JSON.stringify({ name: 'B'.repeat(75_000) });
  main.append(script);
  const capture = captureWebsite(window.document, window);
  assert.equal(capture.text.length, 12_000);
  assert.equal(capture.images.length, 10);
  assert.equal(capture.metadata.length, 0);
});

test('gives visible text and headings priority over bulky collapsed content', () => {
  const hiddenHeadings = Array.from({ length: 14 }, (_, index) => `<h2>Hidden detail ${index + 1}</h2>`).join('');
  const { window } = new JSDOM(`
    <body><main>
      <section hidden>${hiddenHeadings}<p>${'x'.repeat(25_000)}</p>${'<span></span>'.repeat(9_000)}</section>
      <h1>River Market</h1><h2>Game details</h2><p>2–4 players</p>
    </main></body>
  `, { url: 'https://publisher.example/game' });

  const capture = captureWebsite(window.document, window);
  const expectedStart = 'River Market Game details 2–4 players Hidden detail 1 ';
  assert.equal(capture.text.slice(0, expectedStart.length), expectedStart);
  assert.equal(capture.text.length, 12_000);
  assert.deepEqual(Array.from(capture.headings.slice(0, 3)), ['River Market', 'Game details', 'Hidden detail 1']);
  assert.equal(capture.headings.length, 12);
});

test('chooses the visible game root when a hidden quick-view article comes first', () => {
  const { window } = new JSDOM(`
    <head><style>.quick-view { display: none; }</style></head>
    <body>
      <div class="quick-view"><article><h2>Other game</h2><img src="/other-game.jpg"></article></div>
      <main>
        <h1>River Market</h1><p>2–4 players</p>
        <p hidden>Plays in 30 minutes</p>
        <img src="/box.jpg">
      </main>
      <section>Unrelated content</section>
    </body>
  `, { url: 'https://publisher.example/game' });

  const capture = captureWebsite(window.document, window);
  assert.equal(capture.text, 'River Market 2–4 players Plays in 30 minutes');
  assert.deepEqual(Array.from(capture.headings), ['River Market']);
  assert.deepEqual(Array.from(capture.images), ['https://publisher.example/box.jpg']);
});

test('captures the full rendered publisher description with its paragraph breaks', () => {
  const introduction = '¡Bienvenidos a River Market!';
  const details = 'Intercambia mercancías, visita el río y reúne a tus amigos. '.repeat(12).trim();
  const { window } = new JSDOM(`
    <head><script type="application/ld+json">{"@type":"Product","description":"Short catalog summary."}</script></head>
    <body><main><h1>River Market</h1><div class="product__description">
      <p>${introduction}</p><p>${details}</p>
    </div></main></body>
  `, { url: 'https://publisher.example/game' });
  const description = window.document.querySelector('.product__description');
  // jsdom does not implement layout-based innerText.
  Object.defineProperty(description, 'innerText', { value: `${introduction}\n\n${details}` });

  const capture = captureWebsite(window.document, window);
  assert.equal(capture.sourceDescription, `${introduction}\n\n${details}`);
});

test('falls back to one full plain structured description when a rendered block is unsafe', () => {
  const copy = 'This is the publisher’s complete description. '.repeat(16).trim();
  const { window } = new JSDOM(`
    <head><script type="application/ld+json">${JSON.stringify({ '@type': 'Product', description: copy })}</script></head>
    <body><main><div class="product-description"><form>Private checkout field</form>Other copy.</div></main></body>
  `, { url: 'https://publisher.example/game' });
  const description = window.document.querySelector('.product-description');
  Object.defineProperty(description, 'innerText', { value: 'Private checkout field\nOther copy.' });

  const capture = captureWebsite(window.document, window);
  assert.equal(capture.sourceDescription, copy);
});

test('skips conflicting rendered and structured descriptions and rejects structured markup', () => {
  const options = { url: 'https://publisher.example/game' };
  const { window } = new JSDOM(`
    <head><script type="application/ld+json">{"@type":"Product","description":"A structured summary."}</script></head>
    <body><main><p itemprop="description">First game.</p><p itemprop="description">Second game.</p></main></body>
  `, options);
  for (const description of window.document.querySelectorAll('[itemprop="description"]')) {
    Object.defineProperty(description, 'innerText', { value: description.textContent });
  }
  assert.equal(captureWebsite(window.document, window).sourceDescription, null);

  for (const structured of [
    [{ '@type': 'Product', description: 'First game.' }, { '@type': 'Game', description: 'Second game.' }],
    [{ '@type': 'Product', description: 'x'.repeat(6_001) }, { '@type': 'Game', description: 'Other game.' }],
    { '@type': 'BoardGame', description: '<p>Publisher <em>description</em></p>' },
    { '@type': 'Product', description: 'x'.repeat(6_001) }
  ]) {
    const { window: structuredWindow } = new JSDOM(`
      <head><script type="application/ld+json">${JSON.stringify(structured)}</script></head><body><main></main></body>
    `, options);
    assert.equal(captureWebsite(structuredWindow.document, structuredWindow).sourceDescription, null);
  }
});

test('an oversized rendered description does not make another marked block look unique', () => {
  const { window } = new JSDOM(`
    <body><main><p class="product-description">${'x'.repeat(6_001)}</p><p class="product-description">Other game.</p></main></body>
  `, { url: 'https://publisher.example/game' });
  for (const description of window.document.querySelectorAll('.product-description')) {
    Object.defineProperty(description, 'innerText', { value: description.textContent });
  }
  assert.equal(captureWebsite(window.document, window).sourceDescription, null);
});

test('a related product description cannot replace the main game’s publisher copy', () => {
  const mainProduct = { '@type': 'Product', name: 'River Market', description: 'Trade at River Market.\n\nWatch the river!' };
  const relatedProduct = { '@type': 'Product', name: 'Desert Camp', description: 'Pitch a tent at Desert Camp.' };
  const { window } = new JSDOM(`
    <head><title>River Market | Publisher</title><script type="application/ld+json">${JSON.stringify([relatedProduct, mainProduct])}</script></head>
    <body><main><h1>River Market</h1>
      <section itemscope itemtype="https://schema.org/Product">
        <h2 itemprop="name">Desert Camp</h2><p itemprop="description">${relatedProduct.description}</p>
      </section>
      <article class="product-card"><h3>Dragon Crown</h3><p class="product-description">Claim the Dragon Crown.</p></article>
    </main></body>
  `, { url: 'https://publisher.example/game' });
  for (const description of window.document.querySelectorAll('[itemprop="description"],.product-description')) {
    Object.defineProperty(description, 'innerText', { value: description.textContent });
  }

  assert.equal(captureWebsite(window.document, window).sourceDescription, mainProduct.description);
  window.document.querySelector('script').textContent = JSON.stringify(relatedProduct);
  assert.equal(captureWebsite(window.document, window).sourceDescription, null);
});

test('uses the primary product heading within a microdata scope', () => {
  const copy = 'Trade at River Market. Watch the river!';
  const { window } = new JSDOM(`
    <head><title>River Market – Publisher</title></head>
    <body><main><div itemscope itemtype="https://schema.org/Product">
      <h1 itemprop="name">River Market</h1><p itemprop="description">${copy}</p>
    </div></main></body>
  `, { url: 'https://publisher.example/game' });
  const description = window.document.querySelector('[itemprop="description"]');
  Object.defineProperty(description, 'innerText', { value: copy });

  assert.equal(captureWebsite(window.document, window).sourceDescription, copy);
});

test('captures paragraph and line breaks from a collapsed publisher description', () => {
  const { window } = new JSDOM(`
    <body><main><h1>River Market</h1>
      <section hidden class="product-description">
        <div itemprop="description">
          <p>Welcome to <strong>River Market!</strong></p>
          <p>Trade wisely.<br>Watch the river.</p>
        </div>
      </section>
    </main></body>
  `, { url: 'https://publisher.example/game' });

  assert.equal(captureWebsite(window.document, window).sourceDescription, 'Welcome to River Market!\n\nTrade wisely.\nWatch the river.');
});
