<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo-dark.svg">
    <img src="brand/logo.svg" alt="WildCrane" width="260">
  </picture>
</h1>

<h3 align="center">Turn any recurring deliverable into a Personal AI Studio — defined in Markdown.</h3>

<p align="center">
  Define visual review Previews for each kind of work, run the whole task on the local coding agents you already use,<br>
  and inspect results, iterate in chat, and ship from desktop, tablet, or phone.
</p>

<p align="center">
  Looking for a ready-to-use personal AI workspace? Visit <a href="https://wildcrane.ai"><strong>wildcrane.ai</strong></a> and the <a href="https://wildcrane.ai/studios"><strong>Studio Gallery</strong></a>.
</p>

<p align="center">English · <a href="README.zh.md">简体中文</a></p>

<p align="center">
  <a href="#why-ai-studios">Why AI Studios</a> ·
  <a href="#how-a-studio-works">How a Studio Works</a> ·
  <a href="#built-in-previews-and-custom-preview-frames">Custom Previews</a> ·
  <a href="#full-architecture-and-multi-device-sync">Architecture</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#open-source-scope-and-repository-layout">Open Source</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#faq">FAQ</a>
</p>

---

## Why AI Studios

### 1. The bottleneck with plain Skills: show, don't ask

An **Agent Skill** defines *how to automate* — a reusable procedure an agent can execute. Real deliverables rarely run straight to completion without human judgment: visual polish, subtitle pacing, and editorial tradeoffs still need a person in the loop.

When a plain Skill needs human input, it can only fall back to the coding agent's terminal Q&A. Abstract questions break down quickly: **people often cannot even parse the question, let alone pick the right option in the dark.** Modern agents are fast enough that instead of pausing to interrogate you, it is far better to **surface an intermediate result you can actually inspect** — point to what is off, refine it, and move forward.

### 2. Why not bundle a local web server inside a Skill?

Another common approach is packaging a local web server inside a Skill and having the agent spin it up whenever a visual check is needed. In practice, that creates friction fast:

- **Operational drag**: port conflicts, dangling background processes, and iframe/origin isolation become every Skill's problem.
- **Trapped on `localhost`**: once you step away from your desk, you cannot review from a tablet or phone.
- **Reinventing the shell**: every workflow rebuilds its own viewer chrome, version comparison, review chat, and task state.

### 3. WildCrane's approach: a shared runtime + declarative Studios

WildCrane extracts that shared **Studio Runtime & Agent Harness**: local agent orchestration, Preview hosting and rendering, review chat, and multi-device sync. Instead of building a custom web app for each workflow, write one `STUDIO.md` declaring the workflow and review checkpoints (plus a lightweight HTML Preview Frame when a domain needs one) to spin up a dedicated **Personal AI Studio**.

| | Agent Skill | Skill + Local Web Server | **WildCrane AI Studio** |
| --- | --- | --- | --- |
| **Definition** | `SKILL.md` (automation steps) | `SKILL.md` + self-maintained server & UI | **`STUDIO.md` + scoped Skills (optional HTML preview)** |
| **Human review** | Terminal text & Q&A | Ephemeral `localhost` page | **Intermediate Previews + result-bound review chat** |
| **Domain-specific UI** | None | Rebuilt per workflow | **Built-in format renderers + custom HTML Preview Frames** |
| **Task lifecycle & sync** | None (single session) | Build your own board & sync | **Full task lifecycle + live sync across desktop, tablet & phone** |
| **Code & subscriptions** | Local | Local | **Local (runs through your existing coding agents)** |

---

## How a Studio works

A **Studio** is a shared environment where an agent and a human collaborate on one kind of work. Using WildCrane comes down to three concepts: start a **Task**, let its **Studio** drive your local agent, and inspect or refine the output in **Previews**.

- **Visual review checkpoints inside a Skill workflow**: Plain Skills run straight through — either a black box or a wall of terminal tool logs. `STUDIO.md` composes those Skills into an end-to-end workflow and specifies **which checkpoints must surface a visual Preview before proceeding** — for example, confirming subtitle styling and task settings first, then reviewing the dubbed video with a subtitle timeline, and only exporting after approval.
- **Scoped Skill sets per Studio**: Keep task-specific `SKILL.md` files inside each Studio directory. Video work loads video Skills; coding loads coding Skills — instead of stuffing dozens of unrelated Skills into one flat global context.

<p align="center">
  <img src="brand/readme/studio-layers.png" alt="Four-layer WildCrane Studio architecture: Local Execution, Studio Definition, Preview Runtime, and Human Review" width="880">
</p>

Take the official Video Localization & Dubbing Studio: `STUDIO.md` defines the workflow and review checkpoints (left), which automatically map to a dubbed video player, subtitle timeline, and live review chat (right) ([Studio source and guide](official/studios/video-localization/README.md)):

<p align="center">
  <a href="brand/readme/studio-md.png"><img src="brand/readme/studio-md.png" alt="Video Localization STUDIO.md definition and Preview settings" width="48%"></a>
  <a href="brand/readme/preview-chat.png"><img src="brand/readme/preview-chat.png" alt="Dubbed video Preview beside live review chat asking for subtitle and voice tweaks" width="48%"></a>
</p>

<details>
<summary><strong>What a real <code>STUDIO.md</code> looks like (official Programmatic Video Studio excerpt)</strong></summary>

Full source: [`official/studios/programmatic-video/STUDIO.md`](official/studios/programmatic-video/STUDIO.md). It declares three progressive review checkpoints (`config`, `media`, `video`) and uses `buildPreviews` to compile storyboard and narration data into a dedicated preview bundle:

```markdown
---
name: Programmatic Video
names: { zh: 编程化视频 }
buildPreviews: node scripts/build-previews.mjs
previews:
  config:
    title: { en: Script and style, zh: 脚本与风格 }
    description: { en: Confirm style direction, aspect ratio, narration script and voice (when narrated), or paid budget., zh: 确认风格方案、画幅、口播稿与音色（含口播时）或付费预算。 }
  media:
    title: { en: Shots and media, zh: 逐镜分镜与素材 }
    description: { en: Review the shot-by-shot storyboard, selected media or UI captures, and inline audio when narrated., zh: 逐镜审阅分镜文案、选定素材或真实界面采集，口播视频支持单句试听。 }
  video:
    title: { en: Video, zh: 成片 }
    description: { en: Review the live playable HyperFrames composition., zh: 审阅可播放的实时 HyperFrames 成片。 }
---

## Workflow
- Use bundled editing, narration, and screen-demo Skills to pick or pair styles, source media, and prepare audio.
- When `media` is selected, write `media/shots.yaml`; `buildPreviews` compiles `media/index.html` during `akb task validate`.
- Build or edit the live HyperFrames composition in `video/` matching `media/shots.yaml` and reusing approved audio.

## Delivery
After `video` is approved, render and verify the MP4 locally, deliver it to the requested destination, and record the paths.

## Previews
### media
Show `<Asset bundle="asset:media/" label="Shots and media" />` to review shot order, copy or narration, and real media or UI captures.

### video
Show `<Asset src="asset:video/index.html" frame="motion" shots="asset:video/shots.yaml" />` to review motion craft, sound, and caption sync.
```

</details>

---

## Built-in Previews and custom Preview Frames

Different deliverables demand different ways of reviewing. WildCrane's Preview layer combines out-of-the-box viewers with domain-specific customization:

### Built-in Previews out of the box

Common deliverables require zero frontend code: built-in viewers handle images, audio, video, diffs, Markdown, PDFs, PowerPoint decks (with LibreOffice on the Runner), 3D `.glb` models, multi-viewport web stages (`responsive` / `responsive-full`), and HyperFrames motion timelines (`motion`). Combined with four built-in Preview Components — `Asset`, `Set`, `Compare`, and `Storyboard` — Studios get multi-file switching, side-by-side comparison, and fullscreen zoom automatically.

### Domain-specific view? Ship a custom HTML Preview Frame

<p align="center">
  <img src="brand/readme/preview-frame.png" alt="Studio output routed to built-in Previews or an isolated-origin custom HTML Preview Frame integrated into the WildCrane host via window.wildcranePreview" width="880">
</p>

No platform can hardcode a dedicated viewer for every niche workflow. For example, the [Programmatic Video Studio](official/studios/programmatic-video/STUDIO.md) needs a **shot-by-shot script and media review panel** — reading the continuous narration script while auditioning individual lines and checking each shot's visual asset or UI capture. WildCrane does not bake in a dedicated storyboard panel, so the Studio bundles its own lightweight HTML frame:

- **Data separated from UI (`buildPreviews`)**: The task agent only writes structured data (such as `media/shots.yaml`) and local media files; the Studio's build hook compiles them into an offline preview bundle during validation, mounted via `<Asset bundle="asset:media/" />`.
- **Isolated sandbox execution**: Custom frames run inside a sandboxed, isolated-origin `iframe` under a strict offline CSP (no outbound network fetches; all assets load from local relative paths). Use vanilla HTML/JS, Canvas, WebGL/Three.js, or any prebuilt frontend stack.
- **Native host integration (`window.wildcranePreview`)**: WildCrane automatically injects a lightweight bridge ([`shared/html-preview-bridge.js`](shared/html-preview-bridge.js)) so custom frames plug straight into host auto-sizing, native toolbar controls, a shared playback bar, and cross-item shared state.

See the [Preview Frames guide](https://wildcrane.ai/docs/preview-frames) for the full SDK and packaging specification.

---

## Full architecture and multi-device sync

Rendering previews alone is not enough for everyday work. WildCrane is a complete **Harness** carrying the full **Task lifecycle** and **multi-device sync** — you focus on authoring Studios and creating tasks, and WildCrane handles the rest:

<p align="center">
  <img src="brand/readme/architecture.png" alt="WildCrane system architecture: local Execution Harness connects outbound-only to WildCrane Cloud control plane and Preview Store, syncing live to desktop, tablet, and phone browsers" width="880">
</p>

- **Local execution — code and subscriptions stay on your machine (Execution Harness)**: The local Runner makes outbound-only connections to Cloud (no inbound ports required). It drives the coding agents already installed on your machine — Claude Code, Codex, Antigravity CLI, Cursor, OpenCode, Kimi Code, Grok Build, DSH, and ZCode — managing the full lifecycle from planning and execution to revision and landing, including session resume and fork. Source code, Git branches, and model subscriptions remain local.
- **Unified preview hosting and rendering (Preview Runtime)**: Local outputs and custom HTML preview bundles sync automatically to the cloud Preview Store and load from an isolated origin, giving built-in viewers and custom frames the same review shell.
- **Review anywhere across devices (Multi-Device Control Plane)**: Tasks across all your Studios converge on one board, surfacing drafts that need your call under **Needs you**. Previews and review chat sync live across desktop, tablet, and phone — with built-in image, voice, and audio tools ready to call without configuring separate provider keys.

<p align="center">
  <a href="https://wildcrane.ai">
    <img src="brand/readme/hero-tri-device.png" alt="Live WildCrane Preview and review chat synced across iPad, laptop, and phone" width="880">
  </a>
</p>

---

## Quick start

Install the WildCrane plugin for your agent to get started. The plugin downloads, starts, and auto-updates the local Runner on first use, and one Runner serves every connected agent on your machine.

### Claude Code

Requires Node.js 24+ ([requirements and setup](plugins/claude-code/README.md)):

```sh
claude plugin marketplace add wildcrane-ai/wildcrane
claude plugin install wildcrane@wildcrane
```

### Codex

Requires Node.js 24+ ([requirements and setup](plugins/codex/README.md)):

```sh
codex plugin marketplace add wildcrane-ai/wildcrane --ref codex-plugin
codex plugin add wildcrane@wildcrane
```

<details>
<summary><strong>More supported agent plugins (Antigravity CLI, Cursor, DSH, Grok Build, Kimi Code, OpenCode, ZCode)</strong></summary>

| Agent | Plugin install |
| --- | --- |
| [**Antigravity CLI**](plugins/antigravity/README.md) | `agy plugin install https://github.com/wildcrane-ai/wildcrane/tree/antigravity-plugin` |
| [**Cursor**](plugins/cursor/README.md#install) | Open **Customize**, search **WildCrane**, and select **Install**. |
| [**DSH**](plugins/dsh/README.md#install) | `dsh plugin --profile web add -w wildcrane-dsh` |
| [**Grok Build**](plugins/grok/README.md) | `grok plugin install wildcrane-ai/wildcrane@grok-plugin --trust` |
| [**Kimi Code**](plugins/kimi-code/README.md#install) | In a Kimi Code session, run `/plugins install https://github.com/wildcrane-ai/wildcrane/tree/kimi-plugin`. |
| [**OpenCode**](plugins/opencode/README.md#install) | `npx --yes wildcrane-opencode@latest install` |
| [**ZCode**](plugins/claude-code/README.md#install) | In **Settings → Plugin Management → Discover**, click **+**, add `wildcrane-ai/wildcrane`, then **Get** **wildcrane**. |

</details>

### Connect in 3 steps

1. Run `/wildcrane` in Claude Code (or `$wildcrane` in Codex), sign in, and link a local project folder — the plugin starts the Runner automatically.
2. Open the [Web Console](https://app.wildcrane.ai/) and pick an AI Studio to start a Task, or use built-in [Studio Builder](https://app.wildcrane.ai/studios/wf_builtin_studio_builder) to draft and trial a new Studio from a plain description.
3. To author or debug a Studio folder locally, validate and publish it to your workspace with the CLI (see the [Studio authoring guide](https://wildcrane.ai/docs/studio-md)):

```sh
akb studio validate ./my-studio
akb studio create ./my-studio --request-id create-my-studio
```

---

## Open-source scope and repository layout

This repository contains WildCrane's local runtime, agent plugins, CLI, Preview Component protocol, and official Studio sources:

| Directory | Description |
| --- | --- |
| [`plugins/`](plugins/) | Integration plugins for 9 coding agents |
| [`runner/`](runner/) | Outbound-only local Runner daemon, asset sync, and self-update |
| [`cli/`](cli/) | `akb` CLI, multi-agent harness adapters, and Studio/task validators |
| [`preview-components/`](preview-components/) | Built-in Preview Component manifests, asset dependency resolution, and rendering models |
| [`shared/`](shared/) | HTML Preview bridge ([`html-preview-bridge.js`](shared/html-preview-bridge.js)), asset-range helpers, and shared [Skills](shared/skills/) |
| [`official/studios/`](official/studios/) | Official AI Studio sources (`STUDIO.md`, references, and custom preview build scripts) |
| [`docs/api/`](docs/api/) | Public API specs for Studio definitions, agent harness contracts, and task asset storage |

WildCrane Cloud, the hosted Web Console, and the marketing website are closed source. The local runtime communicates with Cloud strictly through its public API. [Web Console](https://app.wildcrane.ai) · [Website](https://wildcrane.ai) · [Docs](https://wildcrane.ai/docs)

---

## Roadmap

- **Always-on team Runner**: Run a persistent Runner on a shared server or cloud host instead of tying project files and task assets to an individual laptop, so teams keep continuous preview access and smooth asset continuity across offline devices and member handoffs.

---

## FAQ

### How does an AI Studio differ from an Agent Skill?

A **Skill** teaches an agent how to automate a procedure, leaving terminal Q&A as the only built-in way to ask for human input. An **AI Studio** extends Skills by bundling scoped Skills, an end-to-end workflow, and visual **Previews** — so humans steer direction and approve details by inspecting concrete intermediate results.

### When should I use built-in Previews vs. a custom HTML Preview Frame?

Use built-in Previews for images, audio, video, diffs, Markdown, PDFs, PowerPoint decks, 3D `.glb` models, responsive web stages (`responsive`), and motion timelines (`motion`). When review depends on domain-specific chrome or interaction (a talking-head script & shot panel, a mobile social article shell, a CAD viewer, or a music score), bundle a custom HTML Preview Frame in the Studio and hook into host controls and playback via `window.wildcranePreview`.

### What stays local, and what syncs through Cloud?

The Runner executes tasks on your machine using your installed coding agents. Source code, Git branches, local tools, and agent credentials stay local. The task board, review chat, and uploaded Preview assets sync through WildCrane Cloud so you can review and approve work from any device.

---

## Contributing

Open an [issue](https://github.com/wildcrane-ai/wildcrane/issues) to report a bug or propose a change, or submit a [pull request](https://github.com/wildcrane-ai/wildcrane/pulls). Maintainers apply accepted PRs in the main development repository; the next public sync brings them here with contributor credit.

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attributions.
