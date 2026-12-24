# AKB command coverage inventory

[Coverage and open gaps](coverage.md) · [HTTP inventory](coverage-http.md)

Checked **2026-11-17**, CLI **0.11.71**, contract **18**, source baseline
`d730c1dae7e3938805303328e9aa451a4f364aa0`. This is the source command tree,
not whichever version happens to be on PATH. `wildcrane` is the same executable alias.

## Arguments and shared options

`<arg>` is required; `[arg]` is optional; `...` is variadic. Commands use the project's
linked board unless given `--board <dir>` (or `AI4KANBAN_BOARD`), which takes precedence
over `--dir <path>`. Commands print text. Use `-h, --help` or `help [command]` for help. Root `-v, --version` prints the version. All nonshared
options, including hidden ones, are listed below. A required option is marked `*`.

Local commands operate on the linked board or run. Runner synchronization can later write its
files through board commits; this is not equivalent to a direct Cloud API command.
Rows marked **Local** have no API for their business operation. Shared startup may still
refresh Studio definitions or renew an execution lease. Neither startup traffic nor
Runner synchronization implies that a local command exposes the Cloud operation's parameters.

Agent sessions read guides, product docs and Preview Component usage from the read-only
`$WILDCRANE_GUIDES_DIR` and `$WILDCRANE_DOCS_DIR` directories. They read pinned Studio
files from `$WILDCRANE_STUDIO_DIR`. The terminal read commands are listed below.

## Cloud commands and local tools

| Command and arguments | Operation | Nonshared options | API relationship / UI coverage | Implementation |
| --- | --- | --- | --- | --- |
| `akb` | set up a board, and put an agent to work on it. | `-v, --version` | Command help; no API | [akb.ts](../../cli/src/lib/cli/akb.ts) |
| `akb update` | Repair an existing board and check for a CLI update | — | Local board repair plus npm version lookup; no project API | [update.ts](../../cli/src/commands/update.ts) |
| `akb __rules` | Hidden: Internal command | — | Hidden internal module-path read; no API | [setup.ts](../../cli/src/lib/cli/setup.ts) |
| `akb task` | Command group / help | — | Help/command group only; no operation | [agent.ts](../../cli/src/lib/cli/agent.ts) |
| `akb task list` | list tasks | `--project <id>`; `--workspace <id>`; `--status <status>` | GET /v1/tasks; project/workspace/status; partial G06 | [task.ts](../../cli/src/commands/task.ts) |
| `akb task show <task>` | read the card, review stages, Previews and task files | — | Local card, asset folder, and build details or GET /v1/tasks/{id} + /card with local build details | [task.ts](../../cli/src/commands/task.ts) |
| `akb task create <request...>` | create a task and prepare its card asynchronously | `--project <id>`; `--studio <id>` | POST /v1/tasks; --studio required by handler; partial G06 | [task.ts](../../cli/src/commands/task.ts) |
| `akb task review <task>` | read historical review and select Previews | `--previews <ids>`, `--add-previews <ids>`, `--preview-definitions-file <path>` | GET task or conditional POST review, with automatic revision selection | [task.ts](../../cli/src/commands/task.ts) |
| `akb task update-questions <task>` | append, rewrite, or remove open questions | `--append <text>`; `--update <n> <text...>`; `--drop <positions>`; `--clear`; `--option <text>`; `--recommended-option <text>`; `--mode <mode>`; `--agent <name>` | Current Runner task: local save for synchronization. Other tasks: GET /card + PATCH /questions with the version read | [task.ts](../../cli/src/commands/task.ts) |
| `akb task chat <task> [message...]` | read task chat history, follow or stop its reply, or send a message | `--limit <n>`; `--all`; `--follow`; `--stop` | GET/POST /chat; --stop → POST /chat/stop; --follow → job read/log; partial G08 | [task-chat.ts](../../cli/src/commands/task-chat.ts) |
| `akb task archive <task>` | archive an eligible task | — | Linked: POST /v1/tasks/{id}/archive; Runner mirrors files | [task.ts](../../cli/src/commands/task.ts) |
| `akb task remove <task> [reason...] [--discard]` | remove an unfinished task, including from a deleted Studio. Archived tasks from deleted Studios are read-only | `--discard` | Current local task via Runner sync, otherwise POST /v1/tasks/{id}/cancel | [task.ts](../../cli/src/commands/task.ts) |
| `akb task restore <task>` | restore a removed or completed task without starting it | — | POST /v1/tasks/{id}/restore; removed or completed task, no execution replay | [task.ts](../../cli/src/commands/task.ts) |
| `akb task resume <task>` | resume the saved local build or current Cloud task step | `--runtime <name-or-id>` | POST /v1/tasks/{id}/resume, shared with the web Resume action. Accepts a task number on the selected board, a Cloud key or a Cloud task ID. Returns queued or running, or a nonzero exit on refusal. G06 | [task.ts](../../cli/src/commands/task.ts) |
| `akb task stop <task>` | stop its current run | — | POST /v1/tasks/{id}/stop; execution only | [task.ts](../../cli/src/commands/task.ts) |
| `akb task comment <task> <text...>` | comment on a task | — | POST /v1/tasks/{id}/comments; text, session required | [task.ts](../../cli/src/commands/task.ts) |
| `akb goal` | Manage goals in the current discussion | See [Goal subcommands](#goal-subcommands) | Local goals file in Runner, Cloud external/draft/start otherwise; G10/G11 | [agent.ts](../../cli/src/lib/cli/agent.ts) |
| `akb workspace` | Command group / help | — | Help/command group only; no operation | [agent.ts](../../cli/src/lib/cli/agent.ts) |
| `akb workspace list` | list workspaces | — | GET /v1/workspaces; listing only; G01 | [task.ts](../../cli/src/commands/task.ts) |
| `akb project` | Command group / help | — | Help/command group only; no operation | [agent.ts](../../cli/src/lib/cli/agent.ts) |
| `akb project list` | list projects | `--workspace <id>` | GET /v1/projects; listing only; G02 | [task.ts](../../cli/src/commands/task.ts) |
| `akb runner` | Command group / help | — | Help/command group only; no operation | [agent.ts](../../cli/src/lib/cli/agent.ts) |
| `akb runner list` | list Runners | `--workspace <id>` | GET /v1/workspaces/{id}/runners; listing only; G03 | [task.ts](../../cli/src/commands/task.ts) |
| `akb account` | the account this MACHINE acts as | — | GET /v1/session; account identity only; no billing view | [cloud.ts](../../cli/src/commands/cloud.ts) |
| `akb account sign-out` | forget it: this machine stops reaching Cloud, and nothing on any board changes | — | Local: remove saved session; does not release Runner/revoke executors; G17 | [account.ts](../../cli/src/lib/cloud/account.ts) |
| `akb tool image [prompt...]` | generate an image through Cloud, using WildCrane API balance | `--aspect <ratio>`; `--tier <tier>`; `--ref <file>`; `--out <file>` | POST /v1/image; prompt, --aspect and --out required by handler; references repeatable | [cloud.ts](../../cli/src/commands/cloud.ts) |
| `akb tool tts [text...]` | generate speech in a hosted or cloned voice | `--voice <id>`; `--tier <tier>`; `--ref <audio>`; `--ref-text <text>`; `--language <code>`; `--text-file <file>`; `--out <file>` | POST /v1/speech | [cloud.ts](../../cli/src/commands/cloud.ts) |
| `akb tool tts --list-voices` | list hosted IDs, display names, gender, style tags, bilingual descriptions and samples as JSON | — | GET /v1/speech/voices | [voice-samples.ts](../../cli/src/lib/cloud/voice-samples.ts) |
| `akb tool tts --sample` | download a hosted MP3 sample by ID (case-insensitive) | `--voice <id>` (quote IDs with spaces); `--tier <tier>` (standard by default); `--out <file.mp3>` | GET /v1/speech/voices, GET /v1/speech/samples/{sha256}.mp3 | [voice-samples.ts](../../cli/src/lib/cloud/voice-samples.ts) |
| `akb tool music [prompt...]` | generate an instrumental track through Cloud, using WildCrane API balance | `--seconds <n>`; `--out <file>` | POST /v1/music; --out required by handler | [cloud.ts](../../cli/src/commands/cloud.ts) |
| `akb tool transcribe <media>` | transcribe the first audio stream in a Runner task | `--language <auto\|code>`; `--out <file>`; `--vtt <file>` | Upload the complete first audio stream within artifact limits and poll one job. Write JSON with `source.media` and word timings plus segment-level WebVTT. $0.00517 per minute, billed by the second. | [transcribe.ts](../../cli/src/commands/transcribe.ts) |
| `akb tool stem-separate [media]` | separate vocals and background | `--job <id>`; `--vocals <file.mp3>`; `--background <file.mp3>` | Submit or resume a task stem separation. | [stem-separate.ts](../../cli/src/commands/stem-separate.ts) |
| `akb tool capture <paths...>` | render static `.tsx` or `.html` previews to PNG offline | `-o, --out <dir>`*; `--viewport <spec>`; `--full-page` | Local: offline preview renderer and shared cache; `-o, --out` required by handler; no API | [capture.ts](../../cli/src/commands/capture.ts) |
| `akb template` | Command group / help | — | Help/command group only; no operation | [agent.ts](../../cli/src/lib/cli/agent.ts) |
| `akb template list-tags` | a category's tags, with how many templates carry each | `--category <category>` | GET /v1/templates/tags?category=; --category required by handler | [cloud-template.ts](../../cli/src/commands/cloud-template.ts) |
| `akb template search [words...]` | templates carrying a tag: metadata only, 5 by default, at most 10 | `--category <category>`; `--tags <tags>`; `--limit <n>` | GET /v1/templates; --category and --tags required by handler; limit 1–10 | [cloud-template.ts](../../cli/src/commands/cloud-template.ts) |
| `akb template preview <name>` | Download template catalog previews | `--to <dir>` | GET /v1/templates/{name}/previews + each preview file; --to required by handler | [cloud-template.ts](../../cli/src/commands/cloud-template.ts) |
| `akb template get <name>` | download every file of a template, checked against the catalog | `--to <dir>` | GET /v1/templates/{name} + files; --to required by handler; refuses overwrites | [cloud-template.ts](../../cli/src/commands/cloud-template.ts) |
| `akb template source <name>` | where a template came from, and the evidence captured at the time | `--to <dir>` | GET /v1/templates/{name}/source; --to also downloads evidence | [cloud-template.ts](../../cli/src/commands/cloud-template.ts) |
| `akb template publish <dir>` | publish a template (maintainers only) | `--poster <file>` (required on first publication to `og`; auto-compressed to WebP, up to 200 KiB), `--preview <file>` (up to 8), `--evidence <file>` (up to 10 files, 20 MB total; static images auto-compressed to WebP), `--replace` | POST /v1/templates, prints the poster URL when present. Omitting `--poster` on replacement keeps the existing poster. | [cloud-template.ts](../../cli/src/commands/cloud-template.ts) |
| `akb template showcase <name> <dir>` | set what wildcrane.ai/templates shows for a template (maintainers only) | — | PUT /v1/templates/{name}/showcase; auto-compresses cover images (`cover`, `localizedCovers.*`, `recreation.image`, and carousel `pages[0]` into `cover.webp` when `cover` is omitted) to WebP up to 200 KiB; publisher only | [cloud-template.ts](../../cli/src/commands/cloud-template.ts) |
| `akb template delete <name>` | take a template out of the catalog (maintainers only) | — | DELETE /v1/templates/{name}; publisher only | [cloud-template.ts](../../cli/src/commands/cloud-template.ts) |
| `akb agent` | Command group / help | — | Help/command group only; no operation | [agent.ts](../../cli/src/lib/cli/agent.ts) |
| `akb agent check <agent>` | whether WildCrane can run an agent here, and what is missing; exits 1 until it can | — | Local installation/version/login probe where supported; no /v1/runtimes/{id}/test; G03 | [agent-check.ts](../../cli/src/commands/agent-check.ts) |
| `akb telemetry` | whether this MACHINE reports anonymous usage | — | Local: reporting state, same as telemetry status; no API | [telemetry.ts](../../cli/src/commands/telemetry.ts) |
| `akb telemetry status` | what this machine reports, and the install id its reports carry | — | Local: reporting state; no API | [telemetry.ts](../../cli/src/commands/telemetry.ts) |
| `akb telemetry on` | turn reporting on | — | Local: enable reporting preference; no API mutation | [telemetry.ts](../../cli/src/commands/telemetry.ts) |
| `akb telemetry off` | turn reporting off | — | Local: disable reporting, drop queue/install ID; no API mutation | [telemetry.ts](../../cli/src/commands/telemetry.ts) |
| `akb studio` | List installed Studios and Preview outputs | — | Same as studio list | [studio.ts](../../cli/src/commands/studio.ts) |
| `akb studio list` | every Studio this workspace can run and its Preview outputs. Offline, the ones downloaded before, marked (offline). | — | GET /v1/studios + definitions/cache; not marketplace discovery; G05 | [studio.ts](../../cli/src/commands/studio.ts) |
| `akb studio pull <id> [folder]` | write the studio's current version into a folder to edit | — | GET /v1/studios/{id}; write current files/version.json locally | [studio.ts](../../cli/src/commands/studio.ts) |
| `akb studio clone <id> <folder>` | create an independent local Studio draft | `--name <name>` | GET /v1/studios/{id}; write reusable files locally | [studio.ts](../../cli/src/commands/studio.ts) |
| `akb studio create <folder>` | create a workspace studio from a local folder | `--request-id <id>`*; `--workspace <id>` | POST /v1/studios; --request-id required; complete folder | [studio.ts](../../cli/src/commands/studio.ts) |
| `akb studio push <folder>` | save the edited folder as the studio's next version, which new tasks take | `--request-id <id>`; `--dry-run` | GET/PATCH /v1/studios/{id}; version.json + request ID; --dry-run checks without saving | [studio.ts](../../cli/src/commands/studio.ts) |
| `akb studio publish <folder>` | alias for `studio push` | `--request-id <id>`; `--dry-run` | Same as `studio push` | [studio.ts](../../cli/src/commands/studio.ts) |
| `akb studio rule <studio>` | read or save a Studio's shared configuration | `--text <text>`; `--file <path>`; `--revision <n>` | GET studio-rules; PUT /v1/workspaces/{id}/studios/{studio}/rule with rule and revision | [studio.ts](../../cli/src/commands/studio.ts) |
| `akb studio instructions <agent>` | read or set a project background task's instructions | `--text <text>`; `--file <path>` | GET project agents; PUT project board-agent rule; no workspace Agent branch or schedule changes; G04 | [studio.ts](../../cli/src/commands/studio.ts) |
| `akb guide [topic]` | list or print workflow guides in a terminal | — | Local bundled guides; no API | [guide.ts](../../cli/src/commands/guide.ts) |
| `akb __watch <sessionId>` | Hidden: Internal command | — | Hidden local run watcher, no user API | [run.ts](../../cli/src/commands/run.ts) |

## Task archive

`akb task archive <task>` takes a task key, a task ID, or a number in a linked
project. On a linked board it uploads changed local attachments and sends the
card and their versions to Cloud. Cloud confirms completion and Runner mirrors
the archive to disk. An unlinked board archives the card locally. Success and safe
retries both print `Archive: archived`.

Land verifies the saved deliverable before archiving, then closes its session
and releases the lease. Cloud refuses an archive with open questions, unfinished
review, changed versions, or an active Land lease held by another job. The
command exits nonzero with the reason and retains the local card for retry.

Example: `akb task archive W-42`

## Raw commands

| Command and arguments | Operation | Nonshared options | API relationship / UI coverage | Implementation |
| --- | --- | --- | --- | --- |
| `akb board` | Local cards and conflicts | — | Command group | [agent.ts](../../cli/src/lib/cli/agent.ts) |
| `akb board conflict` | Command group / help | — | Local conflict operations; [contract](board-conflicts.md) | [board.ts](../../cli/src/lib/cli/board.ts) |
| `akb board conflict list` | list pending conflicts | — | Offline local records; no API | [board-conflicts.ts](../../cli/src/lib/shared/board-conflicts.ts) |
| `akb board conflict show <id>` | read saved three-way versions and a read credential | — | Offline local records and current files; no API | [board-conflicts.ts](../../cli/src/lib/shared/board-conflicts.ts) |
| `akb board conflict resolve <id>` | explicitly resolve the original atomic batch | `--expect <revision>`*; `--file <path>`* | Current execution required; GET board versions and POST /board/commits; no new HTTP route | [board-conflicts.ts](../../cli/src/lib/cloud/board-conflicts.ts) |
| `akb task create --source "#<card-number>" --slug <slug> <request...>` | Propose follow-up work from a Runner job | Source card number and a stable slug | Inherits the source project and Studio, queues planning, and reuses the receipt on retry. | [task.ts](../../cli/src/commands/task.ts) |
| `akb task create --title <title>` | Write one local card, body scaffold and index entry | `--studio <id>`; `--blocked-by <ids>`; `--related <ids>`; `--slug <slug>`; `--source <ref>` | Cloud assigns the number. The receipt gives the card ID and local path. A retry reuses an allocation when there is a matching receipt. | [board.ts](../../cli/src/lib/cli/board.ts) |
| `akb task update <id>` | rewrite a card's fields | `--title <title>`; `--status <status>`; `--blocked-by <ids>`; `--related <ids>`; `--add-blocked-by <ids>`; `--add-related <ids>`; `--source <ref>`; `--add-source <ref>`; `--slug <slug>`; `--studio <id>` | Local card fields; no direct PATCH /v1/tasks | [board.ts](../../cli/src/lib/cli/board.ts) |
| `akb raw update-questions <id>` | Hidden migration compatibility for numeric local cards | `--append <text>`; `--update <n> <text...>`; `--drop <positions>`; `--clear`; `--option <text>`; `--recommended-option <text>`; `--mode <mode>`; `--agent <name>` | Local question list; no direct PATCH /v1/tasks/{id}/questions | [board.ts](../../cli/src/lib/cli/board.ts) |
| `akb task validate [id]` | validate card format and report file, line, and repair instructions | — | Local explicit card/asset format diagnostic; no API | [board.ts](../../cli/src/lib/cli/board.ts) |
| `akb studio file <studio> <path>` | print one file of a studio | — | Local cached/pinned Studio file; definition download uses GET /v1/tasks/{id}/studio or /v1/studios/{id} | [cloud-studios.ts](../../cli/src/lib/agent/cloud-studios.ts) |
| `akb raw agent-file <agent> <path>` | Hidden: Internal command | — | Hidden compatibility local project-agent file read; no direct API | [board.ts](../../cli/src/lib/cli/board.ts) |
| `akb memory file <name>` | print one global memory's rules, its MEMORY.md | — | Local bundled memory rules; no API | [board.ts](../../cli/src/lib/cli/board.ts) |
| `akb board list` | the open cards: id, title, meta, summary, path — or, with --archived, the cards that landed | `--stale`; `--archived`; `--since <time>`; `--studio <id>` | Local card/landing list; not Cloud task listing | [board.ts](../../cli/src/lib/cli/board.ts) |
| `akb raw reject <id>` | legacy local removal | `--discard`; `--reason <text>` | Local board only | [board.ts](../../cli/src/lib/cli/board.ts) |
| `akb raw init` | scaffold docs/kanban/; on an existing board add only what is missing | — | Local board scaffold/repair; no API | [board.ts](../../cli/src/lib/cli/board.ts) |
| `akb raw version` | print the installed version | — | Local installed version; no API | [board.ts](../../cli/src/lib/cli/board.ts) |
| `akb task implement <id> [note...]` | build the card | `--runtime <id>`; `-p, --print` | Local delivery/run start; not Cloud resume | [flows.ts](../../cli/src/lib/agent/flows.ts) |
| `akb task refine <id>` | plan the card | `-p, --print` | Local planning run; no direct API counterpart | [flows.ts](../../cli/src/lib/agent/flows.ts) |
| `akb task resolve <id> [note...]` | apply the user's answers to its open questions | `-p, --print` | Local answers run; no direct API counterpart | [flows.ts](../../cli/src/lib/agent/flows.ts) |
| `akb raw card approve <id>` | Approve a local card | `-p, --print`, `-f, --follow`, `--events` | Local boards and previously dispatched Runner work | [run.ts](../../cli/src/commands/run.ts) |
| `akb task revise <id> <what...>` | change the card to say something else | `-p, --print` | Local revision run; no direct API counterpart | [flows.ts](../../cli/src/lib/agent/flows.ts) |
| `akb delivery` | Command group / help | — | Help/command group only; no operation | [agent.ts](../../cli/src/lib/cli/agent.ts) |
| `akb task cancel-build <task>` | end the task’s active local build | — | Preserves the card, workspace and branch | [run.ts](../../cli/src/commands/run.ts) |
| `akb run` | Command group / help | — | Help/command group only; no operation | [agent.ts](../../cli/src/lib/cli/agent.ts) |
| `akb run list` | what is running, and what ran lately | `-c, --card <id>`; `-a, --all` | Local run/session records; no general Cloud job listing | [run.ts](../../cli/src/commands/run.ts) |
| `akb run start [prompt...]` | start a sub-run of the run you are inside, and return its id | `--runtime <id>`; `--file <path>` | Local child run; requires parent run; no direct API | [run.ts](../../cli/src/commands/run.ts) |
| `akb run wait [id...]` | wait up to 90 seconds for this run's sub-runs to end | — | Local child-run wait; no API | [run.ts](../../cli/src/commands/run.ts) |
| `akb run log [id]` | one run's log | `-f, --follow`; `--events`; `--full` | Local run log; no general Cloud job log | [run.ts](../../cli/src/commands/run.ts) |
| `akb run stop [id]` | end a run | — | Local process stop; not Cloud task or chat stop | [run.ts](../../cli/src/commands/run.ts) |
| `akb run resume [id]` | continue a run from its saved work | `-f, --follow`; `--events`; `--fresh` | Local saved session; --fresh takes over | [run.ts](../../cli/src/commands/run.ts) |
| `akb raw memory` | Command group / help | — | Help/command group only; no operation | [agent.ts](../../cli/src/lib/cli/agent.ts) |
| `akb raw memory prune` | squeeze the memory back down to what helps planning | `-p, --print`; `-f, --follow`; `--events` | Local memory agent run; no API for pruning | [flows.ts](../../cli/src/lib/agent/flows.ts) |
| `akb memory review` | read archived tasks' cards and chats, and write down what they settled | `--task <task:card...>` | Local review run, --task required by workflow; reads archived Cloud task chats/decisions | [flows.ts](../../cli/src/lib/agent/flows.ts) |
| `akb raw review-dismissals` | learn what the user does not want from their reasons for removing tasks | `-p, --print`; `-f, --follow`; `--events` | Agent workflow: GET /v1/rejections + POST /v1/rejections/reviewed; no review UI operation | [flows.ts](../../cli/src/lib/agent/flows.ts) |
| `akb memory describe-project` | rewrite the project description the planning flows read | — | Local project-memory rewrite run; no API | [flows.ts](../../cli/src/lib/agent/flows.ts) |
| `akb raw reflect` | propose the work that should follow some finished cards | `--cards <id...>`; `-p, --print`; `-f, --follow`; `--events` | Local reflection run, submits eligible follow-ups with `task create --source` | [flows.ts](../../cli/src/lib/agent/flows.ts) |
| `akb studio previews` | list Preview IDs, titles and descriptions | `--studio <id>` | Studio Preview catalog metadata | [previews.ts](../../cli/src/commands/previews.ts) |
| `akb raw agent` | what runs the board, and how it is set up | — | Local runtime settings read; no GET /v1/runtimes | [agent.ts](../../cli/src/commands/agent.ts) |
| `akb raw agent use <name>` | the harness Global default runs | — | Local default harness; no Cloud runtime update | [agent.ts](../../cli/src/commands/agent.ts) |
| `akb raw agent set <key> [value...]` | one runtime setting, or its key | `--runtime <id>`; `--agent <name>` | Local runtime setting/secret; no Cloud runtime update | [agent.ts](../../cli/src/commands/agent.ts) |
| `akb raw agent picks <json>` | Hidden: Internal command | — | Hidden local replacement of per-agent runtime picks; no Cloud assignment | [agent.ts](../../cli/src/commands/agent.ts) |
| `akb components [component...]` | list Preview formats or print component usage in a terminal | — | Local bundled component reference; no API | [components.ts](../../cli/src/commands/components.ts) |
| `akb raw components` | compatibility command for listing the Preview Component registry | `--studio <id>`*; `--docs` | Local bundled component reference for a known Studio; no API | [components.ts](../../cli/src/commands/components.ts) |
| `akb studio validate <folder>` | validate the complete Studio definition and its references | — | Local Studio folder validation; no API | [studio.ts](../../cli/src/commands/studio.ts) |
| `akb studio preview <card>` | write Studio diffs and print Asset previews | `--folder <draft>`*; `--base <baseline>`* | Local `.diff` and `.txt` task assets | [studio-preview.ts](../../cli/src/commands/studio-preview.ts) |

## Goal subcommands

Each subcommand has its own `--help`. See the [Goal implementation](../../cli/src/commands/goal.ts)
and [Cloud adapter](../../cli/src/commands/goal-cloud.ts).

| Subcommand | Nonshared options | API or local effect |
| --- | --- | --- |
| `goal context` | `--studio <id>` | Prints the discussion guide, installed Studios, and current Goals. With a Studio ID, prints its planning context in the discussion's workspace. |
| `goal list` | — | Reads the current discussion and lists non-withdrawn Goal IDs, titles, Studios, and start states. |
| `goal show` | `<id>` | Reads one non-withdrawn Goal in the current discussion as Markdown, including its outcome, acceptance criteria, and Preview configuration. |
| `goal new` | `--title <text>` and one of `--body <markdown>` or `--body-file <path>`; optional `--studio <id>`, `--previews <ids>`, and `--preview-definitions-file <path>` | Saves a Goal through PUT draft and returns its Cloud-assigned ID. Defaults to the first installed Studio. Use `## Done when` for acceptance criteria. |
| `goal save` | `--id <goal>` plus any of the options from `goal new` | Updates the current draft; PUT draft with expectedVersion. Omitting both body options preserves the body. `--previews ''` explicitly selects none. Omission preserves the saved selection. |
| `goal drop` | `--id <goal>` | Withdraws an open Goal by saving the remaining goals through PUT draft. |
| `goal start` | `--id <goal>` | Starts a task immediately through POST `/goals/{goal}/start` with the current version. |

- **Current session**: both Runner discussions and external sessions use the Cloud discussion API. The discussion is resolved from `WILDCRANE_DISCUSSION` or the external host session.
- **Chat modes**: without message, `task chat` reads the latest 20 retained messages; `--all` and `--limit` are alternatives. `--follow` follows only the reply selected at entry; `--stop` stops that reply, not task execution. Send/read/follow/stop combinations are validated by [task-chat](../../cli/src/commands/task-chat.ts). There is no image, runtime, clear or continue option.
- **Ordered questions**: append/update/drop/clear run in typed order. Choice/mode/agent flags belong to the preceding append/update; positions are 1-based. Each batch takes 1–50 edits. New or rewritten questions take 2–20 distinct options and up to one recommendation. Question text is limited to 4,000 UTF-8 bytes and each option to 200. The command prints the edits and the number of open questions. On `version_conflict`, read the card again and check positions before resubmitting.
- **Local list**: `board list --archived --since <time> [--studio <id>]` reads landing receipts. `--stale` filters local cards.
- **Flow options**: `--print` prints instructions without starting and conflicts with `--follow`. `--events` adds structured log output to `--follow`. The Runner can pass `--transcript` to `task implement` as a read-only reference and use `--session` to resume the task's implementation session. `--new-session` selects a fresh session.
- **Studio publication**: `studio create` requires a request ID; push uses local `version.json` and expectedVersion, optionally a request ID; dry-run writes nothing. `studio rule/instructions` reads without text/file and clears with empty text. Instructions set project board-agent rules; Workspace Studio Agent routes are removed (HTTP 404); Studio/Preview names are rejected by `studio instructions`. They do not set schedules.
- **Local secrets**: `raw agent set` stores local runtime secrets/settings. It cannot manage Cloud runtimes or their immutable computer binding. `agent check` probes installation and login where supported; it does not perform a Cloud runtime's prompt-based connection test.

## Declarations that do not imply support

| Declaration or old spelling | Current behavior / source |
| --- | --- |
| Former Studio role commands | `raw previews <agent> <id>` and `raw agent run <studio> <agent>` refuse without starting a run. |
| `raw create --recurring/--cadence`, `raw update --cadence` | Hidden compatibility flags are refused by [board CLI](../../cli/src/lib/cli/board.ts); not recurring-task support. |
| Old top-level `create`, `inspect`, `runs`, `log`, `stop`, `resume`, `cancel`, `discard`, `version`, flow names, `cloud`, `task inspect`, `delivery` | [moved](../../cli/src/lib/cli/moved.ts) prints replacements. Use the commands listed above. |
| Hidden `__rules`, `__watch`, `raw agent-file`, `raw agent picks` | Still declared internal paths, explicitly included above; not advertised UI coverage. |

The current source tree is authoritative when help prose or older API notes disagree.

## Notes commands

- `akb studio rule <studio> [--text <text>|--file <path>] [--revision <n>]` reads the
  current rule and prints `Revision: <n>` when called without either write option.
  In a workspace-bound agent session, `akb update` refreshes the read-only
  `$WILDCRANE_STUDIO_RULES_DIR/<studio>.json` file. Pass the revision you read with
  `--revision <n>` when saving or clearing the rule.
- `akb studio instructions <agent> [--text <text>|--file <path>]`: the same read,
  replace and clear behavior for this project's background tasks listed in
  `GET /v1/projects/{id}/agents`'s `board`. Prints the instructions or the save/clear result.
  Never reads workspace Studio Agent rows. Unsupported names, including retired
  Studio/Preview names, fail with `no-such-agent`, list valid project choices and
  write nothing. It does not set schedules or runtime.
- Both require a Cloud-linked board and sign-in (`needs-cloud` otherwise);
  `--text` and `--file` are mutually exclusive. Cloud refusals use `cloud-refused`.

```sh
akb studio rule coding
akb studio rule coding --file notes.md --revision 4
akb studio rule coding --text '' --revision 5
akb studio instructions memory-pruner
akb studio instructions memory-pruner --file instructions.md
akb studio instructions memory-pruner --text ''
# Fails with no-such-agent; no writes.
akb studio instructions builder --text 'Old note'
```
