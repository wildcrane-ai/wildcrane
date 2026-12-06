#!/bin/sh
# Tells the model this Cursor conversation's id, which discuss-goal keeps its goals under, and the
# Runner's `akb`. Cursor puts no conversation id in the agent's shell, so the model passes it.
[ -n "${WILDCRANE_JOB:-}" ] && exit 0
id=$(tr -d '\n' | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([A-Za-z0-9_.:-]*\)".*/\1/p')
[ -n "$id" ] || exit 0
akb="${WILDCRANE_HOME:-$HOME/.wildcrane}/bin/cli/akb"
akb=$(printf '%s' "$akb" | sed 's/\\/\\\\/g; s/"/\\"/g')
printf '{"additional_context":"WildCrane: run the executable at `%s` for `akb` commands (quote the path), and set `CURSOR_CONVERSATION_ID=%s` for discuss-goal."}\n' "$akb" "$id"
