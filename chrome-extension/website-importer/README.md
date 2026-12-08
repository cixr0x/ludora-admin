# Import a website game into Ludora

Sign in to Ludora Admin. In Chrome, open **Manage Extensions**, enable **Developer mode**, and choose **Load unpacked**. Select this directory and pin **Import a website game into Ludora**. Open the publisher's game page and click the extension. A new Admin tab lets you review the suggestions and save a catalog draft. For a page with several games, select the text for one game before clicking.

For local development, copy this directory outside the repository. Set the copy's `adminTarget.api` to `http://127.0.0.1:4001`, its `adminTarget.ui` to `http://127.0.0.1:5173/`, and its manifest's `host_permissions` to `["http://127.0.0.1/*"]`. Load that copy and sign in to the local Admin UI.

Run the fixture tests from the Admin repository root with `node --test chrome-extension/website-importer/*.test.mjs` after installing the Admin UI dependencies. The fixtures use the Admin UI's jsdom dependency.
