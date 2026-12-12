# Ludora TikTok Curator Extension

This unpacked Chrome extension adds a small Ludora curation panel on TikTok pages.

## Install or update

1. Sign in to [Ludora Admin](https://admin.ludora.bobbycrimson.com/) in Chrome. The extension reuses that Admin session.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select `chrome-extension/tiktok-curator` in the updated Ludora Admin checkout. If Chrome already points to that directory, click **Reload** on the **Ludora TikTok Curator** card. Disable any older copy before loading the extension from a different checkout, since Chrome can otherwise show the older panel. Allow access to `admin.ludora.bobbycrimson.com` if Chrome asks.
4. Open [TikTok](https://www.tiktok.com/) or reload any open TikTok tabs to load the updated panel.

## Curate tutorials

1. Click **Load next** to fetch the next item without a TikTok tutorial.
2. Click **Search** and open the video you want to publish.
3. Click **Save and publish** to attach the video as a published tutorial link for the item.
4. Click **Skip item** when no suitable video exists. Chrome remembers skipped items for the selected Admin environment and excludes them from later **Load next** requests.

## Local development

1. Run `npm run dev:codex` from `ludora-admin/ludora-admin-service` and `ludora-admin/ludora-admin-ui` in separate terminals.
2. Sign in at [the local Admin UI](http://127.0.0.1:5173/).
3. On the extension card in `chrome://extensions`, open the **service worker** console and run:

   ```js
   await chrome.storage.local.set({ adminUrl: 'http://127.0.0.1:4001' });
   ```

   If you sign in at `http://localhost:5173`, use `http://localhost:4001` as the override.
4. Reload your TikTok tabs. To return to production, run `await chrome.storage.local.remove('adminUrl')` in the same console and reload those tabs again.

The extension calls the admin service. The admin service owns database writes.
