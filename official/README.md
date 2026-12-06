# Official studios

Each `studios/<studio>/` holds its `STUDIO.md`, definitions, and resources. Cloud serves the packed files.

- **Publish**: every Cloud deploy's `npm run migrate` publishes it. A studio whose files changed becomes its new version; new tasks take it.
- **Shared skills**: declare a `scripts.prepack` command in the Studio's `package.json`, such as `node ../../scripts/pack-skills.mjs ui-mockup`. It copies the named skills from `shared/skills/` into the package's `skills/` folder. The same hook runs when loading local official Studios via `AI4KANBAN_STUDIOS`.
- **Chinese name**: `names: zh` in each `STUDIO.md`.
- **Test**: `node --test official/test/*.test.ts`. For the overlay test, install dependencies with `npm --prefix cli/scripts/mockup-environment ci`, install Playwright Chromium there, and have FFmpeg on PATH.
