# WildCrane for dsh

Shape goals with dsh in your own chat and start them as WildCrane tasks, run on this computer.

- **Needs**: dsh, [pnpm](https://pnpm.io/installation) 10.5 or later, and Node 24 or later. macOS and Linux.
- **`discuss-goal`**: Shape new work with dsh; review, switch Studios, discard, or start goals on the web.
- **`task`**: Discuss, refine, revise, resolve questions, implement, or land an existing task.
- **Ask dsh**: Inspect your projects, recent discussions, and AI tool connections.

## Install

1. Add the plugin to dsh:

```sh
dsh plugin --profile web add -w wildcrane-dsh
```

2. Confirm and install the pinned `wildcrane-runner` once (no network download happens on startup before you confirm):

```sh
wildcrane-dsh install
```

3. Restart `dsh web`.

Alternatively, restart `dsh web` first; the plugin starts in a zero-network placeholder mode and exposes `wildcrane_install_runner`. Confirm the prompt in chat (`wildcrane_install_runner({ confirm: true })`), then restart `dsh web`.

## Update

When a new plugin version is available:

```sh
dsh plugin --profile web add -w wildcrane-dsh@latest
wildcrane-dsh install
```

Then restart `dsh web`. If the pinned `wildcrane-runner` version is already installed locally, `wildcrane-dsh install` reuses it without downloading.

## Settings

Run `/wildcrane` in a dsh chat to open WildCrane settings in your browser: sign in, project folders, and AI tools.

## Security & Version Pinning

- **Pinned Runner version**: `wildcrane-dsh` pins an exact `wildcrane-runner` version and `sha512` digest in `package.json` (`wildcrane.runner`). By default, dsh does not silently hot-update the Runner or fetch unpinned `akb` builds from the cloud.
- **User confirmation before download**: When the pinned Runner is not yet installed under `~/.wildcrane/bin/runner/<version>`, startup makes zero network requests and runs no remote code until you confirm via `wildcrane-dsh install` or `wildcrane_install_runner({ confirm: true })`.
- **Official source & integrity checks**: Downloads require `https://registry.npmjs.org` (custom `npm_config_registry` mirrors are rejected), validate every redirect hop and the final URL against the official origin, verify both the pinned `sha512` and npm `dist.integrity`, verify npm registry `dist.signatures` against official signing keys, and refuse path traversal or symlinks during extraction. (`wildcrane-dsh` itself is published with npm provenance.)

### Environment Overrides

- **`WILDCRANE_RUNNER_DIR=<path>`**: Use a local unpacked Runner directory and skip downloads and updates.
- **`WILDCRANE_RUNNER_PIN=<semver>`**: Pin an exact `wildcrane-runner` version and disable automatic updates.
- **`WILDCRANE_RUNNER_SHA512=sha512-<base64>`**: Override or supply the expected tarball SHA-512 digest.
- **`WILDCRANE_RUNNER_AUTO_UPDATE=1|0`**: Defaults to `0` on dsh (pinned); set `1` to re-enable cloud hot updates.
- **`WILDCRANE_RUNNER_REQUIRE_CONFIRM=1|0`**: Defaults to `1` on dsh (confirm before download); set `0` to download automatically on first start.
