# Studio file reviews

```sh
akb studio preview <card> --folder <draft> --base <baseline|empty>
```

- **Inputs**. Pass the complete draft and its unchanged baseline. For an existing Studio, both `version.json` files must name the same Studio ID and version. For a new Studio, use `--base empty` and omit `version.json` from the draft.
- **Output**. Under `studio-review/` in the card's Asset folder, the command writes the draft `STUDIO.md` as `.txt` and adds a unified `.diff` when it changed. Changed supporting files get a diff and the draft text when present. Additions and deletions use `/dev/null` for the missing side. Unchanged supporting files are skipped.
- **Review**. Paste the printed `STUDIO.md` Asset tags in the Studio Preview and any supporting file tags in the Files Preview. A diff and its source share a label and render as one item. Three or more changed supporting files appear in a Set. Use ordinary Preview Components for trial results.
- **Failure**. Missing cards report `no-such-card`, invalid Studio definitions report `studio-problems`, and invalid versions or unreadable files report `bad-args`. Failed generation preserves the previous preview files.

```html
<Asset src="asset:studio-review/STUDIO.md.diff" label="STUDIO.md" />

<Asset src="asset:studio-review/STUDIO.md.txt" label="STUDIO.md" />
```

After approval, run `akb studio validate <folder>` on the local draft, then publish with
`akb studio create` or `akb studio push`. Keep the pulled version file for an update and reuse
the publication request ID and payload on retry. If the base is stale, pull the current
version, merge the changes, and update the review.
