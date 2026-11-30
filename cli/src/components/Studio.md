# Studio

`<Studio src="asset:studio-review/review.json" />`

- Run `akb studio preview <card id> --folder <draft> --base <baseline>` to freeze the full draft and generate its Studio and attachment tags. Use `--base empty` for a new Studio.
- Put the Studio tag in the Studio Preview and the attachment Markdown in the Files Preview when present. Attachments include source and diffs, grouped in a Set for three or more changed files.
- Show trial results beside Studio using regular Preview Components. Regenerate the snapshot after edits and publish the approved fingerprint. [Studio review contract](https://github.com/wildcrane-ai/wildcrane/blob/main/docs/api/studio-review.md)
