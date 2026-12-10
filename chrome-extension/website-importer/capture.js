// Chrome serializes this function into the active tab's isolated world.
function captureWebsite(page = document, view = window) {
  const textLimit = 12_000;
  const selectionLimit = 4_000;
  const sourceDescriptionLimit = 6_000;
  const headingLimit = 12;
  const headingTextLimit = 200;
  const nodeLimit = 9_000;
  const metadata = [];
  const images = [];
  const headingTexts = new Map();
  const renderedDescriptions = new Set();
  const structuredDescriptions = new Set();
  let descriptionRejected = false;
  const clean = (value, limit) => value.slice(0, limit * 2).replace(/\s+/gu, ' ').trim().slice(0, limit);
  const ignored = 'script,style,template,noscript,iframe,form,input,textarea,select,button,[contenteditable]:not([contenteditable="false"]),nav,footer,aside,[role="navigation"]';
  const hiddenAttributes = '[aria-hidden="true"],[hidden]';
  const descriptionSelector = '[itemprop~="description"],.product__description,.product-description';
  const productCardSelector = '.product-card';
  const root = Array.from(page.querySelectorAll('main,[role="main"],article')).find(isVisibleContentRoot) || page.body;
  const visibleHeadings = Array.from(root?.querySelectorAll('h1') ?? []).filter((heading) =>
    !nestedAncestor(heading, productCardSelector) && isVisibleContentRoot(heading));
  const mainHeading = visibleHeadings.find((heading) => !nestedAncestor(heading, '[itemscope]')) ??
    (visibleHeadings.length === 1 ? visibleHeadings[0] : undefined);
  const headingName = normalizeName(mainHeading?.textContent);
  const pageName = normalizeName(page.querySelector('head meta[property="og:title"]')?.content || page.title);

  function addDescription(candidates, value, structured = false) {
    if (typeof value !== 'string') return;
    if (value.length > sourceDescriptionLimit || value.includes('\u0000') || (structured && /<\/?[a-z!][^>]*>/i.test(value))) {
      // An unusable description still competes with other descriptions from the same source.
      candidates.add(null);
      return;
    }
    const description = value.trim();
    if (description) candidates.add(description);
  }

  function addMetadata(key, value) {
    if (typeof value !== 'string' || metadata.length >= 16) return;
    const text = clean(value, 500);
    if (text && !metadata.some((entry) => entry.key === key && entry.value === text)) metadata.push({ key, value: text });
  }

  function addImage(value) {
    if (typeof value !== 'string' || !value || value.length > 1_500 || images.length >= 10) return;
    try {
      const url = new view.URL(value, page.baseURI);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
      url.hash = '';
      if (url.href.length <= 1_500 && !images.includes(url.href)) images.push(url.href);
    } catch {
      // The page may contain relative URLs with malformed bases or invalid metadata.
    }
  }

  for (const meta of Array.from(page.querySelectorAll('head meta')).slice(0, 120)) {
    const key = (meta.getAttribute('property') || meta.getAttribute('name') || '').toLowerCase();
    const content = meta.content;
    if (['og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'twitter:image:src'].includes(key)) {
      addImage(content);
    } else if (['og:title', 'og:description', 'og:locale', 'description', 'twitter:title', 'twitter:description'].includes(key)) {
      addMetadata(key, content);
    }
  }

  if (page.documentElement.lang) addMetadata('html.lang', page.documentElement.lang);
  for (const script of Array.from(page.querySelectorAll('script[type="application/ld+json"]')).slice(0, 12)) {
    const source = script.textContent || '';
    if (source.length > 45_000) continue;
    try {
      readStructured(JSON.parse(source));
    } catch {
      // Invalid structured metadata does not prevent capture.
    }
  }

  function readStructured(input) {
    const queue = [input];
    for (let index = 0; index < queue.length && index < 60; index++) {
      const entry = queue[index];
      if (Array.isArray(entry)) {
        queue.push(...entry.slice(0, 15));
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      if (entry['@graph']) queue.push(entry['@graph']);
      if (entry.mainEntity) queue.push(entry.mainEntity);
      const type = Array.isArray(entry['@type']) ? entry['@type'] : [entry['@type']];
      if (!type.some((value) => typeof value === 'string' && /(?:^|\/)(?:Product|IndividualProduct|Game|BoardGame)$/i.test(value))) continue;
      if (structuredDescriptions.size < 2 && typeof entry.description === 'string' && entry.description.trim()) {
        const name = normalizeName(entry.name);
        if (name && (headingName || pageName) && !isMainGameName(name)) descriptionRejected = true;
        else addDescription(structuredDescriptions, entry.description, true);
      }
      for (const field of ['name', 'description', 'inLanguage', 'datePublished', 'numberOfPlayers', 'gamePlayMode', 'playTime', 'typicalAgeRange', 'publisher', 'brand', 'designer', 'creator', 'author', 'illustrator', 'genre']) {
        const values = Array.isArray(entry[field]) ? entry[field].slice(0, 6) : [entry[field]];
        for (const value of values) {
          if (typeof value === 'number') addMetadata('schema.' + field, String(value));
          else if (value && typeof value === 'object' && field === 'numberOfPlayers') {
            for (const bound of ['minValue', 'maxValue', 'value']) {
              if (typeof value[bound] === 'number' || typeof value[bound] === 'string') {
                addMetadata('schema.numberOfPlayers.' + bound, String(value[bound]));
              }
            }
          } else {
            addMetadata('schema.' + field, typeof value === 'object' ? value?.name : value);
          }
        }
      }
      const candidates = Array.isArray(entry.image) ? entry.image.slice(0, 10) : [entry.image];
      for (const candidate of candidates) addImage(typeof candidate === 'object' ? candidate?.contentUrl || candidate?.url : candidate);
    }
  }

  const selected = view.getSelection();
  const range = selected?.rangeCount && !selected.isCollapsed ? selected.getRangeAt(0) : null;
  let text = '';
  let selection = '';

  function hidden(element) {
    if (element.matches(hiddenAttributes)) return true;
    const style = view.getComputedStyle(element);
    return style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0';
  }

  function isVisibleContentRoot(element) {
    for (let current = element; current; current = current.parentElement) {
      if (current.matches(ignored) || hidden(current)) return false;
      if (current === page.body) return true;
    }
    return false;
  }

  function normalizeName(value) {
    return typeof value === 'string' ? clean(value, 250).normalize('NFC').toLowerCase() : '';
  }

  function isMainGameName(name) {
    if (!name) return false;
    if (headingName) return name === headingName;
    return name === pageName || pageName.startsWith(name + ' | ');
  }

  function nestedAncestor(element, selector) {
    const ancestor = element.closest(selector);
    return ancestor && ancestor !== root && root?.contains(ancestor) ? ancestor : null;
  }

  function isEligibleDescription(element) {
    if (!element.matches(descriptionSelector)) return false;
    const scope = nestedAncestor(element, '[itemscope]');
    const nameProperty = scope && Array.from(scope.querySelectorAll('[itemprop~="name"]')).find((property) =>
      property.closest('[itemscope]') === scope);
    const name = normalizeName(nameProperty?.getAttribute('content') ?? nameProperty?.textContent);
    const card = nestedAncestor(element, productCardSelector);
    const cardName = normalizeName(card?.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"]')?.textContent);
    const unrelatedCard = cardName && (headingName || pageName) && !isMainGameName(cardName);
    if ((scope && !isMainGameName(name)) || unrelatedCard || element.querySelector(ignored)) {
      descriptionRejected = true;
      return false;
    }
    return true;
  }

  function collectText(node) {
    if (text.length < textLimit) {
      const value = clean(node.data, textLimit - text.length);
      if (value) text = join(text, value, textLimit);
    }

    const heading = node.parentElement?.closest('h1,h2,h3,h4,[role="heading"]');
    if (!heading) return;
    const previous = headingTexts.get(heading) || '';
    if ((!previous && headingTexts.size >= headingLimit) || previous.length >= headingTextLimit) return;
    const value = clean(node.data, headingTextLimit - previous.length);
    if (value) headingTexts.set(heading, join(previous, value, headingTextLimit));
  }

  function join(existing, value, limit) {
    return (existing ? existing + ' ' + value : value).slice(0, limit);
  }

  function* walkContent(roots, ignoreElement, includeRoots = false) {
    const filter = view.NodeFilter;
    let visited = 0;
    for (const start of roots) {
      if (!start) continue;
      const walker = page.createTreeWalker(start, filter.SHOW_ELEMENT | filter.SHOW_TEXT, {
        acceptNode(node) {
          if (node.nodeType === 1 && ignoreElement(node)) return filter.FILTER_REJECT;
          return filter.FILTER_ACCEPT;
        }
      });
      for (let node = includeRoots ? start : walker.nextNode(); node; node = walker.nextNode()) {
        yield node;
        if (++visited >= nodeLimit) return;
      }
    }
  }

  function hiddenDescriptionText(element) {
    const blockSelector = 'address,blockquote,div,dd,dt,h1,h2,h3,h4,h5,h6,li,p,pre,section';
    let previousBlock = null;
    let copy = '';
    let visited = 0;
    for (const node of walkContent([element], (child) => child.matches(ignored))) {
      if (++visited >= nodeLimit) return null;
      if (node.nodeType === 1) {
        if (node.tagName === 'BR') copy += '\n';
        continue;
      }
      if (node.data.length > sourceDescriptionLimit * 2) return null;
      const value = node.data.replace(/[ \t\n\r\f]+/gu, ' ');
      if (value.trim()) {
        const block = node.parentElement?.closest(blockSelector) || element;
        if (previousBlock && previousBlock !== block) copy = copy.trimEnd() + '\n\n';
        previousBlock = block;
      }
      copy += value;
      if (copy.length > sourceDescriptionLimit) return null;
    }
    return copy.replace(/ +/gu, ' ').replace(/ *\n */gu, '\n').trim();
  }

  const hiddenSections = [];
  function ignoreVisibleElement(element) {
    if (element.matches(ignored)) return true;
    if (!hidden(element)) return false;
    if (hiddenSections.length < nodeLimit && root?.contains(element)) hiddenSections.push(element);
    return true;
  }

  // Start at body so a deliberate selection can narrow content outside the main element.
  for (const node of walkContent([page.body], ignoreVisibleElement)) {
    if (node.nodeType === 1) {
      if (root?.contains(node)) {
        if (node.tagName === 'IMG') addImage(node.currentSrc || node.getAttribute('src'));
        if (renderedDescriptions.size < 2 && isEligibleDescription(node)) {
          addDescription(renderedDescriptions, node.innerText);
        }
      }
      continue;
    }
    if (root?.contains(node)) collectText(node);
    if (range && selection.length < selectionLimit && range.intersectsNode(node)) {
      const start = range.startContainer === node ? range.startOffset : 0;
      const end = range.endContainer === node ? range.endOffset : node.length;
      const value = clean(node.data.slice(start, Math.min(end, start + selectionLimit * 2)), selectionLimit - selection.length);
      if (value) selection = join(selection, value, selectionLimit);
    }
  }

  // Use the remaining capacity for hidden sections pruned from the visible walk.
  const hiddenDescriptionElements = [];
  for (const node of walkContent(hiddenSections, (element) => element.matches(ignored), true)) {
    if (node.nodeType === 3) collectText(node);
    else if (!renderedDescriptions.size && hiddenDescriptionElements.length < 2 &&
      !hiddenDescriptionElements.some((description) => description.contains(node)) && isEligibleDescription(node)) {
      hiddenDescriptionElements.push(node);
    }
  }
  let descriptions = renderedDescriptions.size ? renderedDescriptions : structuredDescriptions;
  if (hiddenDescriptionElements.length > 1) descriptions = new Set([null]);
  else if (hiddenDescriptionElements.length === 1) {
    const copy = hiddenDescriptionText(hiddenDescriptionElements[0]);
    const hiddenDescriptions = new Set();
    if (copy === null) hiddenDescriptions.add(null);
    else addDescription(hiddenDescriptions, copy);
    if (hiddenDescriptions.size) descriptions = hiddenDescriptions;
  }
  const headings = Array.from(headingTexts.values());
  let sourceDescription;
  if (descriptions.size === 1) sourceDescription = descriptions.values().next().value;
  else if (descriptions.size || descriptionRejected) sourceDescription = null;
  return {
    sourceUrl: view.location.href, title: clean(page.title, 250), text, selection, headings, metadata, images,
    ...(sourceDescription !== undefined ? { sourceDescription } : {})
  };
}
