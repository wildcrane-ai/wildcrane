# Plugin skills

`discuss-goal` prepares new work, `task` handles existing tasks, and `wildcrane` opens settings.
After upgrading, use `task` in place of `card-chat`. OpenCode calls it `wildcrane-task`.
Claude Code and ZCode also provide settings through the native `/wildcrane` command.

Edit `skills/` only. `runner/scripts/plugin-skills.mjs` selects complete files by host;
`npm run build` in `runner/` generates each plugin's `skills/` copies. Do not edit those copies.
Variants contain only necessary host differences; no other host's instructions reach a session.
