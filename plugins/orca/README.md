# WildCrane Plugin for Orca

WildCrane plugin (`manifestVersion: 2`, `execution: "trusted-worker"`, Host API 1.10) for [Orca](https://github.com/stablyai/orca):

- **Offline Goal Discussion Sidebar (`wildcrane-sidebar`)**: Runs inside Orca's offline sandbox (`ui: "html"`) and talks to the local WildCrane Runner exclusively through Worker RPC (`window.orca.plugin.request` / `on`) — Goal Discussions list, New Goal composer with attachments & runtime picker, Goal Discussion chat with streaming updates, and bottom `GoalCard` to inspect details and start tasks. Board, Previews, and Settings open externally via `window.orca.shell.openExternal`.
- **Zero-config Runner & Declarative MCP**: Auto-starts the shared local Runner via `process.execPath` + `server/dist/start.mjs`, and declares the `wildcrane` stdio MCP server (`npx -y wildcrane-runner@latest --mcp orca`) in `contributes.mcpServers`.
- **Live Terminal Dispatch**: Routes planning, implementation, and rework (`flow`) jobs to Orca worktrees (`workspace.create`) and live terminals (`agent.launch` / `terminal.sendText`) when Orca is online and `orcaDispatch` is `'auto'`, injecting task context environment variables through `agent.launch.before` and falling back to the built-in Runner when offline.

## Build

Build the shared Runner and `plugins/orca/server/dist/start.mjs` from the repo root:

```sh
cd runner && npm run build
```

## Validate with Orca CLI

On macOS with Orca installed (add `/Applications/Orca.app/Contents/Resources/bin` to `PATH`, or invoke the binary directly):

```sh
orca plugin validate ./plugins/orca
orca plugin inspect ./plugins/orca
```

## Local Verification in Orca

1. **Load & approve the dev plugin**:

   ```sh
   orca plugin dev load ./plugins/orca
   orca plugin enable local.wildcrane --approve
   orca plugin open local.wildcrane wildcrane-sidebar
   ```

2. **Sidebar & Runner bridge**:
   - Confirm the status bar shows `WildCrane` (or `WildCrane: Setup` before sign-in/binding) and clicking it opens the board or local settings.
   - Open the right-sidebar `WildCrane` panel: verify sign-in/binding guidance when unbound, or Goal Discussions list, New Goal creation, live chat replies, and `GoalCard` expand/Start once bound.
   - Verify RPC directly via CLI if needed:

     ```sh
     orca plugin dev request local.wildcrane wildcrane.state '{"refresh":true}'
     ```

3. **Declarative MCP injection**:
   - Start a Claude Code or Codex terminal in Orca and verify the `wildcrane` MCP server is connected (`wildcrane_status`, `wildcrane_draft_read`, `wildcrane_open_settings`).
   - Standalone check:

     ```sh
     npx -y wildcrane-runner@latest --mcp orca
     ```

4. **Live terminal dispatch & hook**:
   - Ensure local settings have Orca dispatch set to `auto` and the current repository is open in Orca.
   - Start a task from the sidebar `GoalCard` or WildCrane web board; confirm Orca opens a worktree/live terminal with WildCrane task env injected via `agent.launch.before` (`orca plugin logs local.wildcrane`), and follow-up turns reuse the live terminal.

5. **Unload when finished**:

   ```sh
   orca plugin dev unload ./plugins/orca
   ```
