// These helpers run in the extension's isolated world, never in the page.
const LudoraML = (() => {
  const account = 'https://myaccount.mercadolibre.com.mx';
  const listPath = /^\/bookmarks\/wishlist\/hub\/detail\/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\/?$/i;
  const listingId = /^MLM\d+$/;
  const listCards = '.affiliate-detail__list ul.build-list > li.build-list__list-item > .build-list__list-item__card.poly-card';
  const catalogCards = '.ui-search-layout__item .ui-search-result__wrapper .poly-card';

  function sellerId(href) {
    let url;
    try { url = new URL(href); } catch { return null; }
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;

    // A catalog product, variation or deal can have many different sellers.
    const ids = new Set();
    if (url.hostname === 'articulo.mercadolibre.com.mx') {
      const article = url.pathname.match(/^\/MLM-(\d+)(?:-|\/|$)/);
      if (!article) return null;
      ids.add('MLM' + article[1]);
    } else if (url.hostname === 'www.mercadolibre.com.mx') {
      if (!/\/(?:up|p)\/MLMU?\d+\/?$/.test(url.pathname)) return null;
    } else if (url.hostname !== 'click1.mercadolibre.com.mx' || !/^\/mclics\/clicks?(?:\/|$)/.test(url.pathname)) {
      return null;
    }

    for (const params of [url.searchParams, new URLSearchParams(url.hash.slice(1))]) {
      for (const id of [...params.getAll('wid'), ...params.getAll('item_id')]) ids.add(id);
      for (const filters of params.getAll('pdp_filters')) {
        for (const filter of filters.split('|')) {
          if (filter.startsWith('item_id:')) ids.add(filter.slice('item_id:'.length));
        }
      }
    }
    const [id] = ids;
    return ids.size === 1 && listingId.test(id) ? id : null;
  }

  function cards(root, isList) {
    return Array.from(root.querySelectorAll(isList ? listCards : catalogCards), card => {
      const title = card.querySelector(':scope > .poly-card__content a.poly-component__title[href]');
      return { card, id: title ? sellerId(title.getAttribute('href')) : null };
    });
  }

  function listPage(href, base) {
    let url;
    try { url = new URL(href, base); } catch { return null; }
    if (url.origin !== account || url.username || url.password || !listPath.test(url.pathname)) return null;
    if (url.search && !/^\?page=[1-9]\d{0,5}$/.test(url.search)) return null;
    return { path: url.pathname.replace(/\/$/, ''), page: Number(url.searchParams.get('page') || 1), href: url.href };
  }

  function readList(root, current) {
    const detail = root.querySelector('.affiliate-detail');
    if (!detail?.querySelector('.affiliate-detail__list')) return null;
    const totalText = detail.querySelector('.affiliate-detail__products-amount')?.textContent || '';
    const total = Number(totalText.match(/[\d.,]+/)?.[0].replace(/\D/g, '')) || 0;
    const links = [];
    for (const link of detail.querySelectorAll('.andes-pagination a.andes-pagination__link[href]')) {
      if (link.closest('.andes-pagination__button--disabled, [disabled], [aria-disabled="true"]')) continue;
      const next = listPage(link.getAttribute('href'), current.href);
      if (next?.path === current.path && next.page !== current.page) links.push(next);
    }
    const active = detail.querySelector('.andes-pagination__button--current')?.textContent.trim();
    if (active && /^\d+$/.test(active) && Number(active) !== current.page) return null;
    return { entries: cards(detail, true), links, total };
  }

  async function fetchList(page, signal) {
    const response = await fetch(page.href, {
      mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])
    });
    if (!response.ok || response.redirected || !/^text\/html\b/i.test(response.headers.get('content-type') || '')) {
      throw new Error('List unavailable');
    }
    const destination = listPage(response.url);
    if (destination?.path !== page.path || destination.page !== page.page) throw new Error('Unexpected list');

    // Template contents stay inert. Never attach the fetched nodes or execute page scripts.
    const template = document.createElement('template');
    template.innerHTML = await response.text();
    const result = readList(template.content, page);
    if (!result?.entries.some(entry => entry.id)) throw new Error('No usable cards');
    return result;
  }

  return { sellerId, cards, listPage, readList, fetchList, listingId };
})();
