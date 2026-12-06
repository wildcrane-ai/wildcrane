# Antigravity CLI

Install and sign in to the official [Antigravity CLI](https://antigravity.google/docs/cli/getting-started/)
on the computer running WildCrane. `agy --version` and `agy models` should work there.
Select **Antigravity CLI** in runtime settings, choose a model or leave it empty for the CLI
default, then test the connection. Use that runtime in discussions, previews and tasks.
It uses the CLI's local login and credits; WildCrane billing is unchanged.

## Existing API

| Request | Antigravity support |
| --- | --- |
| `akb agent check antigravity` | Readiness, binary, version, diagnostics and exit status |
| `GET /v1/runtimes` | Connector `antigravity`, availability, connector version, settings and models from the connected computer |
| `POST /v1/runtimes` | `{ "name": "Antigravity", "runner": "<machine UUID>", "connector": "antigravity", "model": "<agy model id>" }`; omit model for default |
| `PATCH /v1/runtimes/{id}` | Existing `connector` and `model` fields; `null` clears the model |
| `POST /v1/runtimes/{id}/test` | Existing asynchronous connection test on the bound computer |

Existing ownership, computer and task authorization apply. No new endpoints or MCP tools.
To use WildCrane from an Antigravity CLI session, install the [WildCrane plugin](../../plugins/antigravity/README.md).

## Chat pictures

Paste or attach images alongside text in discussions and task chats, including resumed
conversations. Antigravity sends image bytes as inline ACP content when the agent advertises
image support and the format can be identified. Otherwise it supplies local paths in the same
ACP turn and requires a successful tool read for each required image.

## Model selection

Model lists collapse effort suffixes into one base ID, for example `gemini-4-carbon`.
The `model` and `settings.reasoning` settings select ACP's `model` and `thought_level`.
Empty settings keep the agent's selection. A model ID with an effort suffix uses that
effort unless the runtime specifies one separately.

## Execution

- **Protocol** — Tasks, card chats and Goal discussions run `agy acp` with Antigravity CLI 1.5.21 or later. Live thought summaries and tool progress refresh the 11-minute idle timer. The limit covers the CLI's 10-minute silent thinking window and one minute for native retries. Session setup and replay do not refresh the timer. [Antigravity ACP](https://antigravity.google/docs/cli/acp/) · [CLI changelog](https://antigravity.google/docs/changelog)
- **Customization** — Use ACP serving flags such as `--add-dir` and `--sandbox`. Legacy print, output-format and conversation flags produce a setup error. WildCrane's `--model` and `--effort` command overrides become session selections. Language rules are added with a generated `--add-dir`, alongside existing project instructions.
- **Permissions** — Unattended runs default to `--dangerously-skip-permissions`, subject to the CLI's deny rules. WildCrane rejects ACP permission requests and reports a denial even if the prompt ends normally.
- **Recovery** — WildCrane saves the new session ID before submitting the first prompt. `session/resume` reopens the exact saved ID, including sessions created before ACP. A missing or mismatched session requires restoring the original conversation. Temporary provider and network failures follow the shared retry budget. Sign-in, invalid configuration, permission, quota, rate-limit and cancellation failures leave the run for manual action.
- **Usage and cost** — Counts cover this attempt's completed responses, with cache reads separate from fresh input and thinking included in output. The estimate prices unique completed generations, including checkpoints and generations saved before failure, using the actual returned model and the existing API-equivalent rates. Missing usage or prices mark the estimate incomplete. [Global standard API rates](https://cloud.google.com/model-garden/pricing)
- **Context window** — The latest completed response's fresh input and cache reads are paired with that generation's effective window from the local conversation database. A missing or unreadable record leaves the ring blank. This accounting uses Node's SQLite support.
- **Brand** — The unmodified SVG comes from [official press assets](https://antigravity.google/press).

## Release and rollback

Apply `0208_antigravity.sql`, deploy Cloud, publish CLI contract 14 and Runner protocol 20,
then deploy Web. Keep the global protocol floor: list and claim checks prevent older Runners
from receiving Antigravity jobs, including direct claims. Use the normal Alpha/candidate/stable
gates in [Deploy](../deploy.md).

To roll back, stop new Antigravity dispatch and stop or finish its running jobs, then roll back
applications and withdraw the Runner/CLI release through their existing channels. Keep expanded
constraints, runtime records and history. Never substitute another connector.

## Model discovery

All runtime model sources use `{ id, name }` entries and the same background policy:
one read per agent at a time, a 15-second timeout and a refresh every 30 seconds.
Missing, failed or empty reads keep the last successful list and retry automatically.
Source changes retain display names; saved models, CLI defaults and manual IDs remain usable.
The visible runtime settings panel reloads every 10 seconds. File readers, read-only CLI
commands and ACP discovery (`initialize`, `session/new`) never submit a generation prompt.
Antigravity 1.5.9 was verified with its signed-in `agy models` list and saved selections;
see [regression evidence](https://github.com/wildcrane-ai/wildcrane-private/blob/2f2879f8d62ce1faf6362ae6a36f76f2f18a9de3/docs/qa/runner/agent-model-recovery/case.md).
