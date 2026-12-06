# Task asset path cutover

1. Pause Runner, AKB and API asset writers and drain audio and derivation jobs. Take matching backups of PostgreSQL, workspace board files and the Blob bucket. Confirm all three restore together on a disposable environment. Keep source-computer originals and local pending work.
2. Apply the path schema to the rehearsal database. Export the active and retained archived task inventory. The board export is keyed by `<project>/<board-relative-path>`. The object mirror is keyed by object key. The optional original mirror is keyed by `<task>/<canonical-path>`. Include the last synchronized originals in that mirror and preserve workspace edits separately.

   ```sh
   psql -XAtv ON_ERROR_STOP=1 -f scripts/path-asset-inventory.sql > inventory.jsonl
   node scripts/backfill-path-assets.mjs inventory.jsonl boards objects originals path-backfill
   ```

3. Review `path-backfill/report.json`. Resolve duplicate paths, missing members or ambiguous old file IDs before applying the plan. Use `-` for the original mirror when only verified Cloud copies survive. The converter resolves recorded file IDs to relative references when it can determine a unique path. Saved inline component edits take precedence over original files. Legacy JSON can lack its original formatting.
4. Copy the new objects from `path-backfill/objects` into the bucket and verify every digest and size in the generated plan against the bucket. Run `psql -Xv ON_ERROR_STOP=1 -f path-backfill/apply.sql`. Reapplying the same plan verifies its fingerprint. The workspace board repair queue writes the indexed manifests and converted card references together. Wait for the queue to empty and verify current paths, revisions, shared scope, historical job results and archived files. Missing historical audio sources keep their existing job IDs and results.
5. Rehearse an archive expiring and compare Blob counts against the still-referenced digests. Run `select cloud.finish_path_asset_cutover();` once the assertions pass. Upgrade Cloud, Web, Runner and AKB together, then resume writes. Existing task and shared links continue to open the same task. Previously issued asset URLs and temporary preview tickets expire at cutover.

The cutover gate retains legacy database metadata for a restore. Leave the old objects available until the coordinated backup is verified. To roll back, pause writers again, return all clients to the previous protocol, and restore the database, board and Blob backups from the same checkpoint. Check ordinary and archived tasks, then resume writes.
