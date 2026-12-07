# Video

Use the confirmed `format.yaml` to build an editable project for the full video. Keep source clips, audio, captions, overlays and coded animations editable in the project where used. Include the source files and media needed to reopen and render it, along with tool versions and short instructions for editing and rendering.

Follow the confirmed subject and design throughout. Replace the reference's copy, media and any branding. Use original or redistributable copy, media and fonts in the editable project.

Render the complete `recreation.mp4` with overlays and audio included. Keep the editable project and MP4 on the same revision.

## Review

Put the complete reference on side A and the complete recreation on side B. Add `shots="asset:format.yaml"` when both videos share the reference timing. Update the same comparison after changes.

- Review pacing, cuts, audio and overlays in synchronized playback.
- Check that the video follows the confirmed subject, any change in subject or category fits the reference's style and mood, and any source branding has been fully replaced.
- Check that the palette, typography and key design details are visibly distinct from the reference.
- Before catalog publication, verify that the editable project bundles only original or redistributable copy, media and fonts.

```markdown
<Compare a="asset:reference.mp4" b="asset:recreation.mp4" a-label="Reference" b-label="Recreation" />
```

## Deliver

Reopen the project, verify that a representative edit can be rendered, and play the MP4 through. Check the render with Node 18+ and `ffprobe`.

```sh
node scripts/validate-assets.mjs video recreation.mp4
```

Publish the approved project folder to the shared template catalog. Keep the final MP4 in the task. Add a root `template.md` with `name`, `category: video`, `title`, `summary`, `description`, and reference provenance in `source.site`, `source.references`, `source.captured` (with time zone) and `source.note`. Keep capture evidence outside the project folder. Use assets and evidence cleared for catalog sharing.

Publish with a catalog maintainer account, within the 500-file and 50 MiB template limits, then verify the project downloads into an empty folder. Record the published template name and download command on the task.

```sh
akb template publish <project-folder> --evidence <reference-capture>
akb template get <name> --to <empty-folder>
```
