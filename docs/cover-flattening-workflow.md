# Automatic Cover Flattening Workflow

The admin application's **Flatten cover** dialog starts AI corner detection as soon as a source is chosen. With one source, clicking **Flatten cover** starts detection immediately. Manual corner selection and the separate manual/GIMP cover workflow remain available.

## Entry points

- A store item can start flattening only when it has both an image URL and a linked item.
- An item can start flattening from `image_url` or `image_url_es`. When both exist, the dialog asks which source to use.
- Store Item Review can offer the store cover and either available catalog cover as sources.

## Workflow

1. When several sources are available, select one and click **Generate with AI**. The dialog starts the workflow with `skip_automatic: true` and the admin service downloads the source image into an ephemeral workflow directory.
2. The service sends the selected original public image URL to the private CodexAPI and asks for the four visible front cover corners. It validates the response and uses the same Python warp as manual corner selection.
3. Compare the original on the left with the selected candidate on the right. On small screens the original appears above the candidate. **Generate with AI** retries detection and **Select points manually** opens the four-corner selector, even if AI detection failed. When both results exist, use the radio buttons to change the preview and choose which one to save.
4. Candidate generation preserves the complete warped cover with no automatic border trim. The administrator can trim all four borders symmetrically in 0.1% steps, starting at 0%, and chooses `image_url` or `image_url_es` as the destination.
5. The service applies the selected trim and aspect ratio, then converts the candidate to WebP and progressively reduces quality and dimensions until it is strictly smaller than 100 KB.
6. It uploads the file with an immutable, content-hashed S3 key, updates the selected item image field, and removes the temporary workflow directory.
7. Cancel removes the temporary workflow. Unfinished workflows expire after 30 minutes and are cleaned up when the next workflow request is processed.

Candidates are served through authenticated admin-service endpoints. Local filesystem paths are never returned to the UI. Workflows are intentionally ephemeral and require no database schema changes.

## Configuration

The workflow reuses the existing cover S3 configuration:

- `LUDORA_COVER_PUBLIC_BASE_URL`
- `LUDORA_COVER_S3_BUCKET`
- `LUDORA_COVER_S3_PREFIX`
- `LUDORA_COVER_S3_REGION`

It also uses:

- `LUDORA_DISCOVERY_PACKAGE_DIR`
- `LUDORA_DISCOVERY_PYTHON`
- `LUDORA_COVER_FLATTENING_WORK_DIR` (defaults to the operating system temporary directory)

## Admin-service endpoints

- `POST /admin/cover-flattening-workflows/store-items`
- `POST /admin/cover-flattening-workflows/items`
- `GET /admin/cover-flattening-workflows/:workflowId/source`
- `GET /admin/cover-flattening-workflows/:workflowId/candidates/:candidateIndex`
- `POST /admin/cover-flattening-workflows/:workflowId/manual-candidate`
- `POST /admin/cover-flattening-workflows/:workflowId/ai-candidate`
- `POST /admin/cover-flattening-workflows/:workflowId/accept`
- `DELETE /admin/cover-flattening-workflows/:workflowId`

The two workflow start endpoints accept the optional boolean `skip_automatic` for starting with the source download alone. Heuristic detection through `python -m ludora.box_silhouette` remains implemented. The dialog disables it with `ENABLE_HEURISTIC_CANDIDATES` in `CoverFlatteningDialog.tsx`.
