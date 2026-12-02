# Short Description Backfill Implementation Plan

**Goal** Generate one Spanish sentence for catalog items with an empty `short_description`.

**Architecture** A resumable Admin-service command selects catalog items, calls the shared private CodexAPI Responses client, and saves generated rows in guarded batches in apply mode. A JSONL checkpoint records the output for preview, review, and resumption.

**Tech stack** TypeScript, PostgreSQL, and the existing CodexAPI transport at `http://127.0.0.1:3001/v1`.

## Baseline

The December 1, 2026 read-only inventory of `ludora_dev` found 14,056 empty short descriptions. Of these, 10,858 had a Spanish item description and 3,197 had only an original item description. Item `9546` had neither and had no approved store description. The active catalog with approved listings contained 10,842 source-ready items, including 14 with only an original item description. Repeat the inventory at the start of the run.

## Run a pilot

Run from `ludora-admin-service` with the Ludora database configured and CodexAPI available on loopback. Inventory requires only the database connection.

```powershell
npm run backfill:short-descriptions -- --inventory
npm run backfill:short-descriptions -- --preview --limit 25 --checkpoint ../.worktrees/short-description-pilot.jsonl
```

Use repeatable `--item-id` flags to include examples from different source and product types. Preview prints the proposed lines and saves them to the checkpoint. Review that output against the sources. Results with a matching source, model, and prompt version can be reused on a later run.

Use one process per checkpoint. If a process exits abruptly and leaves a `.lock` file beside the checkpoint, confirm it has stopped before removing the lock and resuming.

After approval of the exact [backfill SQL](../../../database/patches/20261201_001_backfill_item_short_descriptions.sql), apply a pilot using the same checkpoint and selection flags. `--staged-only` restricts the run to previously generated lines whose sources still match the checkpoint. A regular apply run fetches eligible items, generates any missing one-liners, and saves them automatically.

```powershell
npm run backfill:short-descriptions -- --apply --staged-only --limit 25 --checkpoint ../.worktrees/short-description-pilot.jsonl
npm run backfill:short-descriptions -- --apply --limit 100 --batch-size 25 --checkpoint ../.worktrees/short-description-rollout.jsonl
```

The default scope is `approved`. Use `--scope all` to include the rest of the catalog while still prioritizing approved listings. Use `--retry-failed` to retry failed checkpoint entries.

## Prepare the command

- [x] Detect blank `short_description` values in TypeScript. Start with active items that have an approved listing. Order by `owned DESC NULLS LAST, id ASC`, then process the remaining source-ready items using the same ordering.
- [x] Use the item's existing Spanish description when available. Fall back to the item's original description, and use a linked approved store description only if both item descriptions are blank. Skip items with no usable description. Use edition-specific source text for editions so the result describes the exact product.
- [x] Reuse the Admin-service description prompt's one-line rule and its output validator. Ask CodexAPI for a structured result with only `short_description`, written in Mexican Spanish. Require one nonempty sentence of at most 160 characters, without line breaks, and grounded in the source. Treat catalog descriptions as input data.
- [x] Make inventory mode read-only with zero model calls. A separate generation mode processes an explicit limit and stages results in JSONL with item ID, source identifier and fingerprint, model, prompt version, result, and error status. Resume from the staged file and retry failed items selectively.

## Pilot and review

- [ ] Generate a dry run of 25 items using one in-flight request. Include items with Spanish and original-only sources, different complexity levels, and at least one expansion or edition with its own description.
- [ ] Review the pilot for concrete descriptions, natural Mexican Spanish, correct product identity, and unsupported mechanics or claims. Compare the output against the source. Check successful responses, latency, and failures before choosing the batch size or increasing concurrency.

## Apply in batches

- [ ] Present the exact parameterized DML for approval before writing. The command uses a source fingerprint to review or reuse a checkpoint entry. During the update, SQL checks that the original stored values still match the values read by the command. Write only `short_description` and the normal item update timestamp. Preserve the existing Spanish and original descriptions.
- [ ] Apply a reviewed pilot batch, then use bounded, set-based updates with a checkpoint after each commit. Group the updates so the existing catalog refresh trigger runs once per batch. Report rows written, rows skipped because the item changed, empty-source rows, and failed generation or validation. Stop a batch on unexpected systemic errors and resume from the last checkpoint after diagnosis.
- [ ] Run read-only verification after the pilot and each larger batch. Check coverage for approved listings, confirm the stored examples, and reconcile written and skipped IDs against the reviewed manifest.
