# Compare

`<Compare a="asset:sections/hero/design.html" b="asset:sections/hero/reference.html" label="Hero" a-label="Current design" b-label="Reference" />`

- Use the two source files directly. Optional `label` names the comparison, and `a-label` and `b-label` override the filenames.
- Two web pages automatically get a shared device switch. Desktop is the default. Choose Phone to switch both viewports. The card and fullscreen share the selection.
- Two images share a viewer, and two videos share playback. Other pairs use their own Asset viewers. Nested Compare and Studio reviews are unsupported.
- When A is a video and B is a video or shot storyboard, `shots="asset:shots.json"` can reference A's storyboard or a list of `{ "id": "S1", "start": 0, "end": 2.25, "name": "..." }` with unique IDs and contiguous times in seconds covering A from zero.
- When B is a storyboard, its shot IDs match A's timeline. Use the Storyboard contract and validator for both storyboards.
