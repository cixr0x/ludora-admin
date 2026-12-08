# Import a board game from a website

## Goal

Create a Ludora catalog item from a game described on its creator's or publisher's site, particularly when it has no BoardGameGeek listing. The admin opens a game page in Chrome, clicks the extension, and reviews an editable draft in Ludora Admin. Saving creates an item that can be edited in the existing Items screen.

## Approaches

- **Review in Ludora Admin (selected).** The extension captures the tab and opens a review page. Admin owns the form, duplicate checks, source evidence, and save. This adds an Admin route and gives the editor room for the cover, detailed fields, and links to existing items.
- **Review in the extension.** An extension page could keep the entire interaction in Chrome's extension interface. It would require building and maintaining a second catalog editor and duplicate review UI.

Reuse the existing unpacked-extension installation pattern and Admin session. Keep the website importer separate from the existing BGG and TikTok extensions.

## Capture and review

1. Use a Manifest V3 toolbar action with temporary access to the active tab. Capture the rendered top-level page when the admin clicks. Use readable main content, headings, selected text if present, relevant product or game metadata, and a limited set of image candidates. Browser-internal pages and other pages where Chrome cannot inject scripts show an actionable message.
2. Send the source URL and bounded capture to an authenticated Admin-service endpoint. Use the production Admin host and session pattern from the BGG extension, with a development configuration for the established local Admin ports. Exclude form values, cookies, whole HTML, and executable content. Render captured text as plain text in Admin. Treat structured metadata and all other source content as untrusted.
3. Admin-service holds the capture in memory with a random, expiring reference owned by the authenticated admin. The extension opens an Admin review tab with that reference in its URL fragment. Keep the captured page and draft fields out of the address. The handoff works within a single running Admin-service process and does not require a database record. On expiry or restart, the review page explains how to capture the site again. Retrying a recoverable model failure can reuse the capture while it is available.
4. Admin-service sends the capture to the existing private CodexAPI Responses client and validates a strict JSON result. The model extracts facts for one game. It returns short evidence for important facts, leaves unsupported fields unset, and signals when the page has insufficient details or describes several games. The admin can narrow a multi-game page by selecting its relevant text and invoking the extension again. Extraction uses the supplied capture and does not give the model actions or a catalog-writing capability.
5. Admin displays the source link, editable draft, cover selection, and possible duplicates. Show evidence near fields that benefit from it, such as age, player counts, and play time. If the source is ambiguous, let the admin correct the draft and confirm the title and item type before saving. The save action is the only step that writes to the catalog.

## Catalog fields

Suggest the title, original-language description, item type, publication year, minimum and maximum player count, play time, minimum age, publishers, designers, artists, and a cover when the capture supports them. Record an exact player count or duration as matching lower and upper bounds. Keep incomplete ranges when only one bound is stated. Suggest categories and mechanics only where supported by the page, and link them to existing catalog entries after review. For an expansion, let the admin choose an existing base game when known.

Keep source language and Spanish catalog fields distinct. For a Spanish source, the editor can reuse the extracted Spanish text. For another language, keep its source description and let the existing Admin description-generation flow prepare Spanish copy. Keep BGG identifiers and BGG-derived data such as ratings, ownership, and weight empty. Offer fields, prices, store records, and public publishing are outside this import flow.

## Save and provenance

Save the validated, edited fields as a draft with no BGG ID. Link reviewed publishers, credits, and existing taxonomy in the same transaction. Store the normalized source page URL in a dedicated nullable Admin catalog field. Reuse the repository's existing item, publisher, contributor, taxonomy, and cover validation conventions. Validate image candidates against the captured page's list, using the existing safe catalog-image handling wherever Admin inspects or hashes a remote cover.

Check for the source URL and matching catalog titles (including existing Spanish titles or aliases where the catalog already supports them). Show matches with links. Protect against repeated saves of the same source URL and normalized name with a partial unique index and a conflict response pointing to the existing item. Other titles can share a publisher's page. Record provenance through a focused incremental patch in `database/patches/`, with Admin workload grants if needed. Exact SQL and approval are required before execution. Keep capture and extraction routes usable independently of catalog writes.

## Verification

Exercise capture from a representative publisher page, a page with structured metadata and dynamically rendered content, and a page with weak or ambiguous evidence. Verify authentication and capture ownership, expired captures, invalid model output, extraction errors and retry, editable results, an expansion's parent selection, and duplicate review. Verify that save uses the reviewed fields, concurrent or repeated saves resolve to the existing item, and failed relationship writes cannot leave a partial record. Validate against fixtures or mocked services until there is separate approval to execute database changes. Run the existing BGG import tests.
