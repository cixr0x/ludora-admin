const DEFAULT_ADMIN_URL = 'https://admin.ludora.bobbycrimson.com/api';
const LOCAL_ADMIN_URLS = new Set(['http://127.0.0.1:4001', 'http://localhost:4001']);
const CURRENT_ITEM_KEY = 'currentItem';
const SKIPPED_ITEM_IDS_KEY = 'skippedItemIds';

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  return true;
});

async function handleMessage(message) {
  if (!message || typeof message !== 'object') {
    throw new Error('Invalid extension message');
  }

  const adminUrl = await readAdminUrl();

  if (message.type === 'loadNextItem') {
    return loadNextItem(adminUrl);
  }

  if (message.type === 'getState') {
    return readState(adminUrl);
  }

  if (message.type === 'skipCurrentItem' || message.type === 'saveTutorialLink') {
    if (message.adminUrl !== adminUrl) {
      throw new Error('The Admin connection changed. Load the next item and try again.');
    }
    return message.type === 'skipCurrentItem'
      ? skipCurrentItem(adminUrl, message.itemId)
      : saveTutorialLink(adminUrl, message);
  }

  throw new Error(`Unsupported extension message: ${message.type}`);
}

async function skipCurrentItem(adminUrl, value) {
  const itemId = positiveInteger(value);
  if (!itemId) {
    throw new Error('Load an item before skipping');
  }
  const state = await readState(adminUrl);
  const skippedItemIds = [...new Set([...state.skippedItemIds, itemId])];
  await chrome.storage.local.set({
    [queueKey(CURRENT_ITEM_KEY, adminUrl)]: null,
    [queueKey(SKIPPED_ITEM_IDS_KEY, adminUrl)]: skippedItemIds
  });
  return loadNextItem(adminUrl);
}

async function saveTutorialLink(adminUrl, message) {
  const itemId = String(message.itemId || '').trim();
  if (!itemId) {
    throw new Error('Load an item before saving a video');
  }
  const saved = await adminFetch(adminUrl, `/admin/tutorial-curation/items/${encodeURIComponent(itemId)}/tutorial-links`, {
    method: 'POST',
    body: JSON.stringify({
      caption: message.caption || '',
      title: message.title || '',
      url: message.url || ''
    })
  });
  await chrome.storage.local.set({ [queueKey(CURRENT_ITEM_KEY, adminUrl)]: null });
  return saved;
}

async function loadNextItem(adminUrl) {
  const state = await readState(adminUrl);
  const query = state.skippedItemIds.length > 0 ? `?exclude_item_ids=${state.skippedItemIds.join(',')}` : '';
  const item = await adminFetch(adminUrl, `/admin/tutorial-curation/next${query}`);
  await chrome.storage.local.set({ [queueKey(CURRENT_ITEM_KEY, adminUrl)]: item || null });
  return {
    ...state,
    currentItem: item || null
  };
}

async function readState(adminUrl) {
  const currentItemKey = queueKey(CURRENT_ITEM_KEY, adminUrl);
  const skippedItemIdsKey = queueKey(SKIPPED_ITEM_IDS_KEY, adminUrl);
  const stored = await chrome.storage.local.get({
    [currentItemKey]: null,
    [skippedItemIdsKey]: []
  });
  return {
    adminUrl,
    currentItem: stored[currentItemKey] || null,
    skippedItemIds: Array.isArray(stored[skippedItemIdsKey])
      ? stored[skippedItemIdsKey].map(positiveInteger).filter(Boolean)
      : []
  };
}

function queueKey(name, adminUrl) {
  // Older versions used these unscoped keys for the loopback queue.
  return LOCAL_ADMIN_URLS.has(adminUrl) ? name : `${name}:${adminUrl}`;
}

function positiveInteger(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

async function adminFetch(adminUrl, path, options = {}) {
  const response = await fetch(`${adminUrl}${path}`, {
    ...options,
    credentials: 'include',
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const payload = await readJson(response);
  if (response.status === 401) {
    throw new Error(
      `Authentication required. Sign in to Ludora Admin at ${adminLoginUrl(adminUrl)}, then try again.`
    );
  }
  if (!response.ok) {
    throw new Error(payload?.error?.message || `Admin service returned ${response.status}`);
  }
  return payload.data;
}

async function readAdminUrl() {
  const stored = await chrome.storage.local.get({ adminUrl: '' });
  const override = String(stored.adminUrl ?? '').trim();
  if (!override) {
    return DEFAULT_ADMIN_URL;
  }

  const adminUrl = override.replace(/\/+$/, '');
  if (adminUrl !== DEFAULT_ADMIN_URL && !LOCAL_ADMIN_URLS.has(adminUrl)) {
    throw new Error('Unsupported Admin API URL. Check the adminUrl setting for Ludora TikTok Curator.');
  }
  return adminUrl;
}

function adminLoginUrl(adminUrl) {
  const loginUrl = new URL(adminUrl);
  if (LOCAL_ADMIN_URLS.has(adminUrl)) {
    loginUrl.port = '5173';
  }
  return loginUrl.origin;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}
