importScripts('config.js', 'capture.js');

const activeCaptures = new Set();

chrome.action.onClicked.addListener(async (tab) => {
  if (!Number.isInteger(tab.id) || activeCaptures.has(tab.id)) return;
  activeCaptures.add(tab.id);
  let problem = 'capture';
  try {
    const source = new URL(tab.url);
    if (!['http:', 'https:'].includes(source.protocol) || source.origin === new URL(adminTarget.ui).origin) {
      throw new Error('Unsupported page');
    }
    const [frame] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: captureWebsite });
    const capture = frame?.result;
    if (!capture || !capture.sourceUrl || new URL(capture.sourceUrl).href !== source.href) {
      throw new Error('The source tab changed');
    }
    problem = 'handoff';
    const response = await fetch(adminTarget.api + '/admin/website-imports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify(capture)
    });
    if (response.status === 401) problem = 'sign-in';
    if (!response.ok) throw new Error('Admin did not accept the capture');
    const { data } = await response.json();
    if (typeof data?.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(data.id)) throw new Error('Invalid capture reference');
    const review = new URL(adminTarget.ui);
    // Fragments do not affect the HTTP cache key. Keep the capture reference in the fragment.
    review.searchParams.set('website_import_reload', crypto.randomUUID());
    review.hash = 'website-import?id=' + encodeURIComponent(data.id);
    await chrome.tabs.create({ url: review.href });
  } catch {
    await chrome.tabs.create({ url: chrome.runtime.getURL('error.html#' + problem) });
  } finally {
    activeCaptures.delete(tab.id);
  }
});
