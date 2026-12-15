# Real product UI

- **Source** Pin a permitted checkout. Extract the real components, styles, fonts and icons for close-ups or mount the full workflow for continuous capture.
- **Local data** Stub auth, API and sync with seeded data, fixed timestamps and IDs, and repeatable loading and result states. Keep components live, reset before every take and verify the workflow offline without real accounts or production data.
- **Continuous take** Script cursor movement, scrolling, clicks, responses and holds in headless Chromium. Capture at 2× device pixel ratio (1280 × 720 CSS pixels yields 2560 × 1440) and 60 fps. Use a fixed 1/60-second clock and frame sequence if real-time capture falls behind.
- **Composition** Recreate the reference’s added motion over the new UI in editable layers. Track the relevant elements through pans, zooms and scrolling while preserving the product’s actual behavior.
- **Verify** Check raw dimensions and cadence with `ffprobe`. Step through motion for dropped or repeated frames and play the composition at output size for legibility, continuity and cue timing. Save the revision, local fixture, viewport, capture settings and script with the project.
