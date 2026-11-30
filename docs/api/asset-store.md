# Task Asset Store

An artifact version can publish inline content or an Asset. An Asset is a file entry or an immutable manifest of paths with an entrypoint. Each entry has an original source fingerprint, optional local handle, named variants, and a default variant. Variant names and derivation profiles are lowercase slugs. The `original` variant identifies the source bytes.

## Upload and publish

Supply both `size` and `sha256` on `POST /v1/artifacts/{id}/uploads` to reuse verified bytes within the artifact's project. A reuse receipt has `id` and `reused: true` and can be published immediately. A concurrent writer receives `409 upload_pending` and `Retry-After`. For a new Blob, send the bytes using the upload receipt and complete multipart uploads before publishing. The service checks the whole content digest, including for multipart.

Publish `{ asset: AssetInput }` to `POST /v1/artifacts/{id}/versions`. Each variant names a completed upload or a derivation profile and parameters. Runners send `X-WildCrane-Machine` for registered local handles. A derived variant can become ready after its immutable version is published. Project usage counts a shared Blob once while a version or unexpired upload reservation holds it.

## Read

- `POST /v1/artifacts/{id}/versions/{version}/access` and its shared counterpart accept an empty object, or ordered `sources`, ordered `variants`, a manifest `path`, and `mode: "bundle"`. Candidates report `ready` with a URL, `preparing` with a retry delay, or `unavailable`.
- `GET|HEAD …/file` accepts `path` and `variant`. It defaults to the manifest entrypoint and `default_variant ?? "original"`. It supports `ETag`, `Range` and `If-Range`. An unfinished variant returns `503` with `Retry-After`. A retired version returns `404`, including through a share link.
- Bundle sessions serve a fixed manifest under `https://p-{session}.wildcraneusercontent.com/`, with cloud variants at their native paths. Relative HTML, module and media URLs resolve within the session.
- A loopback candidate uses `GET|HEAD http://127.0.0.1:47821/v1/task-assets/{handle}?ticket=…`. The Runner checks the ticket against the version, entry, account, machine and workbench origin, and checks the file fingerprint before reading a range.

## Extend

`BlobDriver` provides object stat, streaming reads and writes, multipart operations and removal. R2 is the default driver. A Runner `AssetPlugin` plans ingestion and registers named derivations with capability probes. The Runner claims supported profiles, renews its lease while it works, and uploads the result with its derivation ID and lease. FFmpeg supplies the built-in image, audio and video profiles. LibreOffice supplies Office PDF previews.

The request and response models are available in [OpenAPI](../../cloud/openapi.json).
