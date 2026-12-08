# Website Game Import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Import a board game from its creator's website into a reviewed Ludora catalog draft.

**Architecture:** A Manifest V3 toolbar action sends a minimized capture to the signed-in Admin API and opens its review page with an opaque reference. Admin calls its private CodexAPI client and validates suggestions before letting the admin save. Catalog data and reviewed relationships are saved together.

**Tech stack:** Chrome MV3, Express and TypeScript, CodexAPI Responses, React and MUI, PostgreSQL.

**Spec:** `docs/superpowers/specs/2026-12-07-website-game-import-design.md`

## Global constraints

- Keep CodexAPI on its existing loopback server and use the shared Admin client. Use mock extraction in tests.
- Run no database DDL or DML, even on a development database, until the user approves the exact SQL. Add the focused patch to the Admin repository.
- Opening a capture or extracting it writes no catalog data. Save creates a draft without a BGG ID and without a store listing.
- Reuse Admin authentication and the existing Ports 4001 and 5173. Keep extension hosts limited to the Admin service and temporary active tab access.
- Use one implementer and one code reviewer as specified by the project.

## Review focus

- Explicit active tab capture excludes forms and bounds text and candidate images even when the source provides large structured metadata.
- A different admin cannot retrieve an expired or foreign capture. Slow extraction stays in the Admin tab. Transient failure permits explicit extraction retry.
- Malformed model output remains an actionable error. Unsupported facts remain blank and the model's cover must match an eligible submitted candidate.
- The review displays matching titles and source URLs on the edited draft. Draft creation handles same-source, same-title races without partial links.
- An expansion can select a valid base item and sparse detail does not become fabricated min/max, BGG data, or taxonomy.

## Task 1 — Implement and verify the end-to-end website import

**Files and interfaces**

- `chrome-extension/website-importer/` contains the manifest, capture and toolbar logic, focused Node tests, and install/use documentation. Use source URL, title, visible text, selected text, bounded metadata, and cover candidates. Browser-generated source URL is independent of model output. Production API root is `https://admin.ludora.bobbycrimson.com/api`. Document a local target using port 4001 and Admin UI on port 5173.
- `ludora-admin-service/src/routes/websiteImports.ts` registers authenticated `POST /admin/website-imports` (accept capture, return ID), `GET /admin/website-imports/:id` (retrieve safe review data), and `POST /admin/website-imports/:id/extract` (get retryable model suggestions). Add candidate lookup and save under the same capture ID with explicit request/response shapes documented in the service or UI client. Integrate in `src/app.ts` and `src/server.ts`.
- `ludora-admin-service/src/websiteImports/` owns handoff, extraction contract using `createCodexResponsesClient`, and data persistence. Keep it separate from store candidates. Store a proposed `source_website_url` on items and expose it to Admin item detail. The patch adds a nullable column and a partial unique index for source and normalized title. Existing table-level Admin privileges cover the column.
- `ludora-admin-ui/src/pages/WebsiteImportPage.tsx` and `src/App.tsx` own the fragment-driven review, showing cover selection, field evidence, editing, parent and taxonomy choices, duplicate links, and draft confirmation. Follow the existing Admin fetch and navigation idioms.

- [ ] Write focused failing tests for bounded capture and authenticated handoff, strict extraction, duplicate conflict/atomic save, and review behavior. Run the relevant focused suite before its implementation.
- [ ] Implement the extension and capture endpoints. Set caps on capture size and temporary server memory, enforce ownership, and make extension errors visible. Pass only the opaque reference in the fragment.
- [ ] Wire schema-validated, retryable extraction and reviewed save through the existing Admin client and catalog tables. Validate cover, title, item type, numeric fields, and linked records. Save conflicts resolve to a link to the existing item. Implement the incremental patch as a file, with no execution.
- [ ] Wire the review, including the existing Spanish description workflow, cover choices, duplicate checks, and navigation to the created item. Make errors actionable.
- [ ] Verify extension tests (including BGG regression), Admin service tests/build, and Admin UI tests/build. Use browser fixtures or mocked backend for the flow, without executing SQL. Check the diff.
- [ ] Commit implementation and hand the combined feature to the designated reviewer for spec and quality review.
