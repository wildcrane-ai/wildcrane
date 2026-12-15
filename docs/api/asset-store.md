# Task Asset Store

Task files are addressed by task ID and canonical relative path. Card references using `asset:` or the same task's `.assets/<number>/` resolve under `files/`. Other board files resolve under `board/` relative to the board root. Hosted tools use `tools/`. Paths use slash-separated segments with no empty, dot or parent segments. URL parameters encode the path once. Runner synchronizes original bytes and keeps references relative to the files that contain them.

## Upload and publish

Hash files locally and call `POST /v1/tasks/{task}/assets/uploads` once with the unique `{ sha256, size }` pairs. The batch reserves storage against the workspace payer. A `ready` response already has verified bytes. For `missing`, use the receipt's whole-file URL or numbered part URLs followed by its completion URL. For `pending`, wait the given interval and POST to `claim_url` until the bytes are ready or a new receipt is issued. Whole and multipart completion verify the content digest and size. Original bytes and variants share one project-level Blob pool.

Runner and CLI save the owner receipt ID and confirmed part progress locally. On retry they POST to `/v1/tasks/{task}/assets/uploads/{receipt}/claim` before resuming. The owner can reclaim the same upload until its receipt expires or another client takes over. After two minutes without owner activity, a waiting client can claim a new receipt and storage object. Owner claims, incoming bytes during slow transfers and accepted parts renew the lease. Polling a waiting receipt does not.

The upload receipt fixes the layout for its lifetime. After applying the layout migration and deploying Cloud with support for both layouts, set `ASSET_DERIVATION_SMALL_PARTS=on` to issue new derivation receipts with an 8 MiB whole-file limit and 8 MiB parts. Unset the flag to return to issuing 50 MiB layouts. Keep both layouts supported while issued receipts are active.

Runner shares six concurrent requests across asset transfers in its process. It shares an in-flight transfer for a project and digest and stops queued work on a hard rejection from the effective account. Once the required Blobs are ready and local fingerprints still match, publish by path in one manifest update. A stale `base_revision` refuses the write. Read the current manifest before retrying. A board commit atomically replaces the board-managed paths and retains paths owned by API callers and tools. A failed discovery can carry an error alongside the last readable entry.

- `GET /v1/tasks/{task}/assets/manifest` returns `{ revision, entries }`.
- `entries[path].source.meta.image_size?` gives the original image's positive integer `width` and `height` in pixels before derivation.
- `PATCH /v1/tasks/{task}/assets/manifest` accepts `{ base_revision, upsert?, remove? }`.
- Card PUT, board commits and direct archive can also publish a manifest using `asset_sync: 2`. The write is `{ base_revision, entries }`. Use a JSON string for the board asset file or the archive asset file's `content`.
- `PUT /v1/tasks/{task}/assets/content` saves editable component JSON against a path and revision.

## Read

Standalone previews read `GET /v1/tasks/{id}/asset-preview` or `GET /v1/shared/{token}/asset-preview` for the asset manifest and its card path. Add `?artifact={id}&version={version}` to resolve one legacy artifact version through the same permissions.

Task and shared asset endpoints accept `POST …/assets/access` with `{ path, rev, mode?, sources?, variants? }`. The candidates are ready, preparing or unavailable. Shares expose the files reached by the shared card and their declared dependencies. `GET|HEAD …/assets/file?path=&rev=&variant=&sha256=&ticket=` supports ETags and byte ranges. Use `path` and `rev` on every read. Unready variants may return `503` with `Retry-After`.

Bundle sessions use a separate origin and serve native relative URLs within the entry's declared bundle. A ticket remains valid through an unrelated manifest revision while the bundle's scope and served files match. Reads also check the ticket expiry and current access. Local candidates use the Runner's loopback service, which verifies the machine, origin, path grant and file fingerprint before serving bytes.

Transcription and stem separation take `audio: { task, path, sha256 }`. Transcription lookup uses the same triple. Stem outputs are task paths. Independent inline Artifacts continue to use their own IDs and version history.

See [OpenAPI](../../cloud/openapi.json) for the request and response models and [cutover](task-asset-cutover.md) for migration.
