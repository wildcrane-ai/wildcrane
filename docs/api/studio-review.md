# Studio file reviews

```sh
akb studio preview <card> --folder <draft> --base <baseline|empty>
```

- **Inputs**. Pass the complete draft and its unchanged baseline. For an existing Studio, both `version.json` files must name the same Studio ID and version. For a new Studio, use `--base empty` and omit `version.json` from the draft.
- **Output**. Under `studio-review/` in the card's Asset folder, the command writes the draft `STUDIO.md` as `.txt` and adds a unified `.diff` when it changed. For supporting files, it includes only changed `.md` files (writing a unified `.diff` and draft `.txt` when present, with `/dev/null` for additions and deletions) and changed bitmap images declared under `package.json` `wildcrane.cover` or `wildcrane.ogImage` (written directly as image files, with before/after variants when modified). Scripts, custom frame code, configs, undeclared images, and unchanged files are skipped.
- **Studio Preview**. Paste all printed Asset and Set tags here. A diff and its source share a label and render as one item. Three or more changed supporting files appear in a Set.
- **Sample Preview**. When both Previews are selected, save the Studio Preview and request confirmation with `akb task update-questions <card> --append "Confirm the Studio draft?" --mode confirm`. Wait for confirmation before running the trial. Show results from `trial/` in the Sample Preview using Preview Components suited to the output.
- **Failure**. Missing cards report `no-such-card`, invalid Studio definitions report `studio-problems`, and invalid versions or unreadable files report `bad-args`. Failed generation preserves the previous preview files.

```html
<Asset src="asset:studio-review/STUDIO.md.diff" label="STUDIO.md" />

<Asset src="asset:studio-review/STUDIO.md.txt" label="STUDIO.md" />
```

After approval, run `akb studio validate <folder>` on the local draft, then publish with
`akb studio create` or `akb studio push`. Keep the pulled version file for an update and reuse
the publication request ID and payload on retry. If the base is stale, pull the current
version, merge the changes, and update the review.
