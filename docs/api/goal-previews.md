# Goal Preview selection

The effective catalog combines the Studio’s Previews and the Goal’s custom definitions. A Goal or Task saves the selected IDs in `review_plan`. An undecided Goal has a null selection. See [Task Previews](task-review.md).

## CLI

```sh
akb goal new --title "Write the copy" --body-file goal.md --previews copy
akb goal save --id "$goal_id" --previews copy,examples
akb task create 'Write the copy' --studio editorial --previews copy
akb task review W-818 --previews copy,examples
```

Select Preview IDs with `--previews`. Use `--previews ''` to select none. Omission preserves an existing selection or leaves a new selection undecided.

The definitions file contains the complete custom list.

```json
[{
  "id": "accessibility-report",
  "title": {"en": "Accessibility report", "zh": "无障碍检查报告"},
  "instructions": "Check keyboard navigation, visible focus and contrast.",
  "components": ["Asset"]
}]
```

- **Limits**. Use up to 50 definitions with stable lowercase IDs, English and Chinese titles of up to 100 characters, and nonblank instructions of up to 10,000 characters. Omit `components` to allow all standard Preview Components.
- **Draft**. `GET /v1/discussions/{id}` and `wildcrane_draft_read` return definitions per Goal. The tool also returns Studio Preview display names. `PUT /v1/discussions/{id}/draft` and `wildcrane_draft_save` accept `preview_definitions?` and `review_plan: { previews: string[] }` per Goal, under `goals`. Omitting definitions preserves the saved list. An explicit `[]` clears it.
- **Validation**. Invalid plans or definitions reject the entire write and preserve the saved draft. The HTTP endpoint returns `400 bad_request`, the MCP tool returns `isError: true`, and the CLI exits with a nonzero status. `PATCH /v1/discussions/{id}/goals/{goal}` validates the saved plan and definitions against the selected Studio before changing it. Concurrent changes return `409/version_conflict`.

`POST /v1/discussions/{id}/goals/{goal}/start` takes `{ expectedVersion?, action?, project?, machine?, runtime? }` and returns the Task with status 201. A stale version returns `409/version_conflict`. External discussions require `expectedVersion` and can retry to recover the same Task.

- `action: "start"` copies the saved definitions and plan. An explicit empty selection starts implementation. Selected Previews start refinement. An undecided selection returns `409/conflict`.
- `action: "refine"` starts with refinement and copies the Preview selection and definitions.
- Omitting `action` starts refinement for an undecided plan and uses the saved plan when available.
- `runtime` selects the environment for the first operation. Implementation after refinement uses its own runtime selection.

Example request body: `{"expectedVersion":2,"action":"refine"}`.
