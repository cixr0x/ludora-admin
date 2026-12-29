(() => {
  const catalog = location.origin === 'https://listado.mercadolibre.com.mx';
  const known = new Set();
  const maxPages = 50;
  let current = null;
  let lastScan = Promise.resolve();
  let scheduled = false;
  let storageError = false;
  const status = document.createElement('div');
  status.className = 'ludora-ml-status';
  status.setAttribute('role', 'status');

  function mark(entries) {
    const keep = new Set();
    for (const { card, id } of entries) {
      if (!known.has(id)) continue;
      const host = card.querySelector(':scope > .poly-card__portada:not(a, button)') || card;
      let check = host.querySelector(':scope > .ludora-ml-check');
      if (!check) {
        check = document.createElement('span');
        check.className = 'ludora-ml-check';
        check.setAttribute('role', 'img');
        check.setAttribute('aria-label', 'Publicación registrada en una lista de afiliados');
        check.textContent = '✓';
        host.append(check);
      }
      keep.add(check);
    }
    for (const check of document.querySelectorAll('.ludora-ml-check')) {
      if (!keep.has(check)) check.remove();
    }
  }

  function show(state) {
    if (state !== current) return;
    const count = new Set([...state.pages.values()].flat()).size;
    let text = count + (state.total ? ' de ' + state.total : '') + ' registradas';
    if (storageError) {
      text = 'No se pudo guardar el registro local. Recarga la página.';
    } else if (state.running) {
      text += ' · Revisando páginas…';
    } else if (state.reason || !state.total || count !== state.total) {
      text += ' · Parcial. ' + (state.reason || 'Abre las páginas que falten.');
    } else {
      text += ' · Lista revisada';
    }
    text = 'Ludora ML · ' + text;
    if (status.textContent !== text) status.textContent = text;
    if (!status.isConnected) document.body.append(status);
  }

  function active(state) {
    return current === state && !state.controller.signal.aborted && state.url === location.href;
  }

  async function register(state, page, data) {
    if (!active(state)) return;
    const ids = new Set(data.entries.map(entry => entry.id).filter(Boolean));
    const additions = [...ids].filter(id => !known.has(id));
    if (additions.length) {
      // Each listing owns one key. Concurrent writes cannot replace other tabs' additions.
      try {
        await chrome.storage.local.set(Object.fromEntries(additions.map(id => [id, true])));
      } catch {
        storageError = true;
        show(state);
        return;
      }
      for (const id of additions) known.add(id);
    }
    if (!active(state)) return;
    // History is additive, but a re-render replaces this page's contribution to progress.
    state.pages.set(page.page, [...ids]);
    if (page.page === state.page.page || !state.total) state.total = data.total;
    for (const link of data.links) {
      if (!state.pages.has(link.page)) state.pending.set(link.page, link);
    }
  }

  function waitForNextPage(signal) {
    return new Promise(resolve => {
      const timer = setTimeout(finish, 500);
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      }
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  async function scan(state, previous) {
    state.running = true;
    show(state);
    try {
      // A same-tab navigation can start another scan before the old Web Lock is released.
      await previous;
      if (!active(state)) return;
      // All account tabs share this origin. Only one tab scans a given list at a time.
      await navigator.locks.request('ludora-ml:' + state.page.path, { ifAvailable: true }, async lock => {
        if (!lock) {
          state.reason = 'Otra pestaña revisa esta lista.';
          return;
        }
        while (active(state) && state.pending.size && !storageError) {
          if (state.pages.size >= maxPages) {
            state.reason = 'Límite de páginas. Abre las restantes.';
            return;
          }
          const [next] = state.pending.values();
          await waitForNextPage(state.controller.signal);
          if (!active(state)) return;
          const data = await LudoraML.fetchList(next, state.controller.signal);
          await register(state, next, data);
          state.pending.delete(next.page);
          show(state);
        }
      });
    } catch {
      state.reason = 'Abre las páginas restantes para registrarlas.';
    } finally {
      state.running = false;
      if (active(state)) show(state);
    }
  }

  function reset() {
    current?.controller.abort();
    current = null;
    status.remove();
  }

  async function refresh() {
    if (catalog) {
      mark(LudoraML.cards(document, false));
      return;
    }
    const page = LudoraML.listPage(location.href);
    const data = page && LudoraML.readList(document, page);
    if (current && (!data || current.url !== location.href)) reset();
    if (!data) {
      mark([]);
      return;
    }
    const state = current ??= {
      page, url: location.href, controller: new AbortController(),
      pages: new Map(), pending: new Map(), total: 0, running: false, reason: ''
    };
    if (!storageError) await register(state, page, data);
    if (!active(state)) return;
    mark(data.entries);
    if (!storageError && !state.running && !state.reason && state.pending.size) {
      lastScan = scan(state, lastScan);
    } else {
      show(state);
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      void refresh();
    }, 100);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [id, change] of Object.entries(changes)) {
      if (!LudoraML.listingId.test(id)) continue;
      if (change.newValue === true) known.add(id);
      else known.delete(id);
    }
    schedule();
  });

  async function start() {
    try {
      const saved = await chrome.storage.local.get(null);
      for (const [id, value] of Object.entries(saved)) {
        if (value === true && LudoraML.listingId.test(id)) known.add(id);
      }
    } catch {
      storageError = true;
    }
    new MutationObserver(schedule).observe(document.body, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['href', 'class', 'aria-disabled', 'disabled']
    });
    window.addEventListener('pagehide', reset);
    window.addEventListener('pageshow', schedule);
    window.addEventListener('popstate', schedule);
    window.navigation?.addEventListener('currententrychange', schedule);
    await refresh();
  }
  void start();
})();
