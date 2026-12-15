# Agent Harness contract

The CLI watcher and Runner use the registry in `cli/src/lib/agent/harnesses`. Each adapter declares its capabilities, adds its session arguments, discovers its model catalog, and constructs a `HarnessTransport`. Claude Code and Kimi can print a stream. OpenCode, DSH, Grok and Antigravity use ACP. Codex and ZCode keep their app-server protocols behind the same transport interface.

Start at `harnesses/index.ts`. Each registered adapter lives at `harnesses/<name>/index.ts` or in `harnesses/opencode.ts`. Its directory holds its protocol client, stream parser, and session or cost readers as needed. `harnesses/shared/` holds ACP session negotiation, JSON-RPC, structured events, stream utilities, and launch planning. Adapter extensions supply protocol-specific behavior to the shared ACP client. The CLI watcher and Runner both enter through `harnesses/launch.ts`. Codex starts a dedicated stdio app server for each run and uses the saved rollout for recovery checks.

| Entry point | Purpose |
|---|---|
| `HARNESS_NAMES` / `HarnessName` | Shared identifiers for the registry and runtime settings. |
| `Harness.idleTimeoutMs?: number` | Positive duration in milliseconds to wait for verifiable progress. Defaults to five minutes. |
| `HarnessPlan.idleTimeoutMs: number` | Resolved idle limit for the CLI watcher and Runner, including transport fallback. |
| `planHarnessTurn(req: HarnessPlanRequest): HarnessPlan` | Resolve arguments, credentials, language, attachments and the transport for a start, resume or fork. The `saved` session variant reuses CLI argv and accepts `forkSource?: string` for a pending protocol fork. |
| `promptInput(plan: HarnessPlan, prompt: string, writePrompt?: (prompt: string) => string)` | Bind the prompt to the spawn command. An argument-based caller can provide a file writer for oversized prompts. |
| `executeHarnessTurn(plan: HarnessPlan, input: HarnessTurnInput, options?: { previousSessionCostUsd?: number \| null }): Promise<HarnessTurnResult>` | Run a turn over a spawned child's pipes. Deliver progress, logging, session, model and context callbacks, then return the verdict, reply, usage, cost and any classified failure. |
| `discoverHarnessModels(harness: HarnessName, options): Promise<ModelCatalog>` | Read or probe the adapter's model catalog and append historical IDs. A failed probe may reuse prior model names. OpenCode, Kimi, Grok and ZCode require current confirmation for model-specific levels. |
| `resolveImageDelivery(harness: HarnessName, files: readonly string[]): ImageDelivery` | Select image arguments, protocol images or prompt paths. |
| `resolveForkStrategy(harness: string, resumeId?: string \| null): 'native' \| 'transcript_fallback'` | Plan a native attempt when the harness can fork and a source ID is available. The transport checks conditional capabilities at startup. Otherwise the caller starts a new session with the transcript. |
| `describeHarnessMatrix(harnesses?: readonly Harness[]): HarnessMatrixRow[]` | Build the capability matrix from the adapter declarations. |

The idle watchdog starts with each attempt and resets on verifiable progress. Provider deadlines for response headers, gaps in the stream and entire requests run independently.

The caller owns process lifecycle, stop confirmation, leases and checkpoints. A plan can provide a fallback. Call it only when a result sets `canFallback`, submission is known not to have happened, and the first process is confirmed stopped. Codex can fall back when app-server initialization fails. Kimi can fall back to a print turn with image paths and uses print up front when its saved options cannot be translated to ACP. Antigravity runs every turn over native ACP and resumes only the supplied session ID.

## Capability matrix

The JSON receipt for `akb raw agent` includes `harnessMatrix: HarnessMatrixRow[]` alongside the configured runtimes. Each row retains its adapter fields and adds `support: Readonly<Record<HarnessCapability, HarnessSupport>>`. The Runtime picker uses the same states for its gap labels.

```ts
type HarnessCapability =
  | 'modelDiscovery' | 'loginProbe' | 'resume' | 'fork' | 'earlyResume'
  | 'imageInput' | 'imageReply' | 'rateLimitExit'
  | 'tokens' | 'model' | 'context' | 'cost'
type HarnessSupport = 'native' | 'fallback' | 'conditional' | 'unsupported'
```

The states describe the WildCrane integration.

| State | Meaning |
|---|---|
| `native` | The adapter provides the capability in its supported workflow. |
| `fallback` | The workflow uses a substitute such as an attachment path or a fresh session with the transcript. Path delivery retains its `verified` flag. |
| `conditional` | The capability depends on the executable, protocol, transport, provider or data available for the turn. |
| `unsupported` | The adapter supplies neither the capability nor a substitute. |

Use `discoverHarnessModels` with `allowProbe: false` for local discovery. ZCode uses `models: 'app_server_probe'` for live discovery and reads its local provider configuration when probing is disabled. OpenCode can read cached models for authenticated providers. Grok probes ACP and can read cached model IDs offline. DSH can use its last catalog or built-in IDs. Kimi and Antigravity have no offline catalog of their own and can use history supplied by the caller.

Use the launch plan, protocol handshake and turn result to confirm availability for a run. OpenCode requires advertised ACP inline images. Grok also accepts inline images when version 1.x advertises `image: false`. DSH, Kimi, Antigravity and ZCode can use attachment paths when inline delivery is unavailable. DSH also falls back to paths when the bridge rejects inline images before accepting the prompt. `contextRequires` identifies the protocol data or local record used for conditional context readings. DSH reports `usage_update.used` and `size` as live context. Kimi can read its saved session records. ZCode reads `session/read`, and Antigravity requires matching local SQLite generation records.

OpenCode, Kimi and DSH use `TransportContext.forkSource?: string` and check `agentCapabilities.sessionCapabilities.fork` during ACP initialization. They call `session/fork({ sessionId: string, cwd: string, mcpServers: [] })` and record the distinct child ID before submitting the first prompt. Kimi uses ACP even for a text-only fork and verifies the source with `session/list` because Kimi inherits the source working directory. Kimi calls `session/close` when advertised so the turn is persisted before the process stops. When forking is unavailable, the caller can start a fresh session with the saved discussion or chat context.

DSH bridge 0.4.43 advertises native forking into the requested task directory, replay-free `session/resume`, and `session/close`. Bridge 0.4.14 uses `session/load` and forks through the transcript fallback. DSH sends `session/cancel` when an active turn is stopped. ACP fork output and per-turn usage come from the child prompt. Any cumulative cost uses only the selected child's pre-prompt baseline.

Grok Build starts ACP with `--no-leader` and noninteractive startup hints, authenticates with the negotiated method before opening a session, and sends `session/cancel` when stopped. `retry_state` notifications from the active session refresh the idle watchdog and inform provider failure classification. A missing saved session (`FS_NOT_FOUND`) can restart with the caller's recovery prompt.

Grok Build checks sign-in through `grok models` and also searches `$GROK_HOME/bin/grok`. Probes and runs default to `GROK_DISABLE_AUTOUPDATER=1` and honor an explicit override.

Grok Build resolves the source session's working directory and calls `_x.ai/session/fork({ sourceSessionId, sourceCwd, newCwd })`. It records the returned `newSessionId` before loading the child in the task directory. The load replay stays out of turn output and usage. The caller can use the transcript when the fork method or source is unavailable before submission.

After a successful Grok Build turn, `_x.ai/session/info({ sessionId })` reads the active session, including a loaded session or the new fork. The adapter reports `result.context.used` and `result.context.total` as `context.used` and `context.limit`. Context is available only when the method returns both counts for that session. A missing method, failed read or unavailable counts leave context unset. Per-turn billing remains in `usage`.

ZCode resumes the source and reads `session/events({ sessionId })` and `session/messages({ sessionId })`. It selects the latest active workspace checkpoint with an assistant tool message. If the messages after that turn would require restoring files, it falls back to the saved transcript. Otherwise it calls `session/fork({ sessionId, target: { kind: 'message', messageId }, expectedRevision? })` and uses the returned `forkedSessionId` for the task. The fork keeps the checkpoint's assistant turn, including its final reply. A missing source, a missing safe target or an unavailable RPC method permits fallback before submission. The harness matrix reports `forks: true` for ZCode.

## Cost

`HarnessCapabilities.costSources?: readonly { source: CostSource; accounting: 'per_turn' | 'session_cumulative' }[]` lists available routes in priority order and their original accounting. `costAccounting` describes what the transport hands to the shared turn runner. Adapters that normalize an upstream session total internally declare `costAccounting: 'per_turn'`.

`HarnessTurnResult.costSource?: CostSource` identifies a known `costUsd`, including zero. Missing amounts and their sources are unset. A known partial amount can also carry `costIncomplete`.

| Harness | Source and condition |
|---|---|
| Claude Code | `upstream`. Uses the session's `total_cost_usd` and subtracts the previous total. |
| Codex | `built_in_rate`. Requires usage and a recognized OpenAI provider and model. |
| OpenCode | `upstream`. Uses the USD session total in ACP `usage_update`. |
| Kimi | `upstream` only if an ACP turn supplies a USD session total. Print turns leave cost unset. |
| DSH | `runtime_rate`, then `upstream` cumulative USD, then `built_in_rate`. See [DSH run costs](dsh.md#run-costs). |
| ZCode | Cost is unavailable. |
| Grok | `upstream`. Uses the cumulative USD update when available or the turn's reported USD ticks. |
| Antigravity | `built_in_rate`. Requires local SQLite usage matched to a priced generation. |

Claude Code preserves the raw cumulative amount in `sessionCostUsd`. Pass a `null` previous total when resuming without a known baseline. The turn keeps the session total and leaves `costUsd` and `costSource` unset. The Runner's reply ledger retains raw totals and settles recovered attempts separately.

OpenCode excludes replayed messages from turn output. When the first forked turn reports a cumulative cost and its inherited baseline is unknown, the client stores the total for later resumes and leaves the turn cost unreported.

## Model selection and attachments

`ModelChoice.reasoning` carries the model's native values unchanged. An empty list means the model declares no reasoning levels. When the field is absent, the picker uses `ModelCatalog.defaultReasoning` or the adapter's static setting choices. Models can still be entered by ID. The picker clears a saved reasoning value when the newly selected model excludes it.

ZCode discovers provider-qualified model IDs and reasoning choices in a temporary local app-server session without sending a prompt. Use `akb raw agent set reasoning [value] [--runtime <id> | --agent <name>]` to save a choice for the selected model or clear it by omitting the value. A bare model ID still runs on the session's provider. Settings show reasoning choices for confirmed provider-qualified models.

OpenCode, Kimi Code and Grok Build use the same CLI setting. `POST /v1/runner` reports native values in `runtimes[].models[].reasoning`. `GET /v1/runtimes` returns each Runner's `connectors[connector].{models,settings}`. Runtime create and update requests accept `settings.reasoning` for the selected model. A patch with `settings: { reasoning: "" }` clears the override and preserves other settings. Changing `model` clears an incompatible saved value in the same write.

OpenCode and Grok apply the setting over ACP after model selection. Kimi applies it per process for confirmed aliases on Kimi's own protocol and endpoints. The run logs a fallback when the selected model or transport cannot apply the saved effort.

Attachments use the same policy for CLI runs, Tasks, Goals and Card Chat. ZCode retries once with paths in the same session if parameter validation rejects the attachments field. ACP session setup sends an empty MCP server list. Each agent's own MCP tool calls remain visible as normal progress events.
