<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo-dark.svg">
    <img src="brand/logo.svg" alt="WildCrane" width="260">
  </picture>
</h1>

<h3 align="center">The Studio of Studios — Turn any recurring work into a Personal AI Studio.</h3>

<p align="center">
  Stop paying for single-purpose AI SaaS tools—or rebuilding chat UIs, task boards, and mobile sync from scratch.<br>
  Define an <strong>AI Studio</strong> in ~50 lines of <code>STUDIO.md</code>, customize its visual Previews with HTML, and run it on your local agents.
</p>

<p align="center">English · <a href="README.zh.md">简体中文</a></p>

<p align="center">
  <a href="#why-wildcrane">Why WildCrane</a> ·
  <a href="#build-an-ai-studio-with-studio-builder">Build a Studio</a> ·
  <a href="#install">Install</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="https://wildcrane.ai/studios">Studio Gallery</a> ·
  <a href="https://wildcrane.ai/docs">Docs</a>
</p>

<p align="center">
  <a href="https://wildcrane.ai">
    <img src="brand/readme/hero-tri-device.png" alt="Live WildCrane Preview and review chat synced across iPad, laptop, and phone" width="880">
  </a>
</p>

---

## Why WildCrane

Most AI workflows get trapped between noisy terminal chats and vibe-coded web apps that burn weeks on chat UIs, task queues, permissions, and mobile sync. WildCrane is a **Studio of Studios**. Each AI Studio defines how to handle one kind of work. Start a **Task**, and the local **Runner** starts your agent. You review the agent's work in **Previews**.

### A better way for human–agent collaboration

Good work needs human taste—and models still have blind spots. Not every task comes with complete context or an objective rubric an agent can nail in one shot; many details still need a person to judge and fine-tune.

WildCrane solves this with **predefined Previews**: each Studio declares only the checkpoints that actually need human review, cutting away process noise. On a coding task, for example, you don't have to babysit execution logs or line-by-line code edits—if you only care about the interface, WildCrane puts a realistic, interactive UI mockup in front of you. Fine-tune it in chat, approve it, and let the agent handle the rest. Clear ownership, clean boundaries.

### One platform, a Studio for any kind of work

Any recurring workflow that produces a deliverable—3D asset prep, video cloning, talking-head production, dubbing, slide decks, or anything nobody has turned into an AI SaaS (or you'd rather not pay another subscription for)—can have its own **Personal AI Studio** powered by the local agent subscriptions you already own.

- **Built-in renderers & Preview Frames** let you inspect images, audio, video, diffs, Markdown, PDFs, PowerPoint decks (with LibreOffice on the Runner), and 3D `.glb` models. Use the `responsive` frame to check web layouts across screen sizes or the `motion` frame to scrub HyperFrames animations.
- **HTML for everything**: whenever text or generic viewers fall short, build a [custom HTML Preview Frame](https://wildcrane.ai/docs/preview-frames)—a mechanical/CAD viewer, a music score, a synced dubbing player, or a paper annotator. You customize the domain review experience; WildCrane handles everything outside the Studio (AI chat, task board, team collaboration, and desktop/mobile sync).
- **Scoped Skill sets**: each Studio binds only the Skills it needs, so solo builders managing dozens of Agent Skills don't suffer context bloat or low recall from a flat global pool.

| | Agent Skill | Vibe-coded Web App | **WildCrane AI Studio** |
| --- | --- | --- | --- |
| **Authoring effort** | ~50 lines of Markdown | Thousands of lines of app code | **~50 lines of `STUDIO.md`** (or via Studio Builder) |
| **Human–agent review** | Terminal text & raw logs | Build & maintain yourself | **Predefined Previews + custom HTML frames** |
| **Chat, tasks & team sync** | None | Build & host yourself | **Included across desktop, tablet & phone** |
| **Skill scoping** | Flat global pool | Manual routing | **Scoped per Studio** |
| **Code & subscriptions** | Local | Usually cloud-hosted | **Local — runs through your agent plugin** |

## From `STUDIO.md` to a live AI Studio

One `STUDIO.md` defines the workflow and review checkpoints for an AI Studio. The official Video Localization & Dubbing Studio shows how the definition (left) maps to the dubbed video player, subtitle timeline, and review chat (right). [Studio source and usage](official/studios/video-localization/README.md)

<p align="center">
  <a href="brand/readme/studio-md.png"><img src="brand/readme/studio-md.png" alt="Video Localization STUDIO.md definition and Preview settings" width="48%"></a>
  <a href="brand/readme/preview-chat.png"><img src="brand/readme/preview-chat.png" alt="Dubbed video Preview beside live review chat asking for smaller subtitles and a warmer voice" width="48%"></a>
</p>

Explore more AI Studios in the [**Studio Gallery →**](https://wildcrane.ai/studios).

## Make a desktop pet

Desktop Pet Studio turns a description, photo, or character artwork into an animated pet. All four routes produce transparent frames for previews and validated packages.

- **2D code-only pixel art** animates layered parts on a fixed pixel grid.
- **2D generated strips** create illustrated poses from approved character art.
- **2.5D Sprite Stacking** carves separate voxel parts from four views and animates them as stacks.
- **3D sprite animation** uses a 3D pose proxy to guide repainting or renders frames directly from a model.

**Lumen Mech** is a glowing 2.5D Sprite Stacking pet shown here turning through 16 directions.

![Lumen Mech turning through 16 directions](brand/readme/desktop-pet-lumen-mech.webp)

[Desktop Pet Studio guide and examples](official/studios/desktop-pet/README.md)

## Build an AI Studio with Studio Builder

WildCrane includes **Studio Builder**, an AI Studio that turns a workflow you describe into a Studio you can try. [Open Studio Builder](https://app.wildcrane.ai/studios/wf_builtin_studio_builder)

1. **Install a plugin** for your local agent and link a project folder ([see Install](#install)).
2. **Start a task in [Studio Builder](https://app.wildcrane.ai/studios/wf_builtin_studio_builder)** and describe the workflow and a sample to try.
   ```text
   Create a Video Localization Studio that lets me confirm target languages and subtitle style first,
   then transcribes, translates, and dubs the clip while keeping the original background audio,
   so I can review subtitles and dubbed playback in one player before exporting.
   Trial it with the attached clip, with Spanish subtitles and dubbing.
   ```
3. **Review the `STUDIO.md` and trial output.** Studio Builder drafts the definition, configures Preview Components, and runs the sample. Adjust the workflow in chat, then approve it to publish the Studio to your workspace.

<details>
<summary><strong>Under the hood: what a <code>STUDIO.md</code> looks like (Video Localization)</strong></summary>

This simplified example shows the workflow, its two review points, and a reference to the bundled audio Skill. Studio definitions are plain Markdown you can edit and check into Git. [Full Video Localization definition](official/studios/video-localization/STUDIO.md) · [Audio Skill source](shared/skills/video-audio-localization/SKILL.md) · [Studio authoring guide](https://wildcrane.ai/docs/studio-md)

```markdown
---
name: Video Localization & Dubbing
description: Localize videos into subtitled or dubbed versions with retained background audio.
previews:
  config:
    title: { en: Task configuration, zh: 任务配置 }
    description: { en: "Confirm target languages, delivery mode, and subtitle style.", zh: "确认目标语言、交付模式与字幕样式。" }
  video:
    title: { en: Localized video, zh: 本地化成片 }
    description: { en: "Review timed subtitles and dubbed playback in one player.", zh: "在同一播放器中审阅字幕时码与配音成片。" }
---

## Planning
Confirm target languages, subtitle style, and delivery mode (subtitles, dubbing, or both).

## Work
- Use the bundled video-audio-localization Skill to transcribe speech, split by speaker, translate, and check wrapping.
- Once subtitles are approved, dub when requested using authorized speaker references. Mix the speech with the original music and effects.

## Land
Export approved MP4s with WebVTT subtitles.

## Previews
### config
Show target languages, delivery mode, and subtitle rules on a source frame.

### video
Review subtitles and timing on the source video. In the same player, check dubbed speech and sync.
```

</details>

## Install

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

### Connect in 3 steps

1. Run `/wildcrane` in Claude Code or `$wildcrane` in Codex to open WildCrane settings.
2. Sign in and link a local project folder—the plugin starts the Runner for you.
3. Open the [Web Console](https://app.wildcrane.ai/), pick an AI Studio (or launch [Studio Builder](https://app.wildcrane.ai/studios/wf_builtin_studio_builder)), and start a Task.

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

## One board, many Studios

Run Coding, Video Localization, Slide Deck, and your custom AI Studios side by side. Tasks that need your decision surface in **Needs you**—everything else keeps moving in the background on your machine.

<p align="center">
  <img src="brand/readme/board.png" alt="WildCrane board running Coding, Blog Post, Slide Deck, and Video Localization tasks in parallel" width="880">
</p>

## Architecture

<p align="center">
  <img src="brand/readme/architecture.png" alt="WildCrane architecture showing a browser and the local Runner connecting to WildCrane Cloud" width="880">
</p>

- **Outbound-only Runner.** The Runner connects to WildCrane Cloud without opening inbound ports.
- **Local execution.** The agent works in your local project using your existing tools and model subscription. WildCrane Cloud syncs task state and Preview assets across devices.
- **Built-in media tools.** Studios can call hosted image, voice, and audio tools through WildCrane without configuring separate provider keys.

This repository contains the open-source Agent plugins, local Runner, `akb` CLI, official AI Studios, shared Studio Skills, Preview Component manifests and rendering models, shared asset-range helper and HTML Preview bridge, and public API docs. [Agent plugins](plugins/) · [Runner](runner/) · [CLI](cli/) · [AI Studios](official/studios/) · [Shared Skills](shared/skills/) · [Preview Components](preview-components/) · [API docs](docs/api/)

WildCrane Cloud, the hosted Web Console, and the marketing website are closed source. The local runtime connects to Cloud through its public API. [Web Console](https://app.wildcrane.ai) · [Website](https://wildcrane.ai)

## FAQ

### How does an AI Studio differ from a Skill?

A **Skill** teaches an agent one reusable technique—like timing subtitles or checking a database schema. An **AI Studio** bundles its own scoped Skill set with a complete workflow, visual **Previews**, and delivery rules. That gives reviewers a dedicated workbench and keeps unrelated Skills out of the agent's context so recall stays high.

### Why define an AI Studio in Markdown instead of vibe-coding a web app?

Even a small custom web app demands real effort: visual polish, AI chat streaming, task queues, workspace permissions, team collaboration, and live sync across desktop and phone. WildCrane absorbs all of that platform plumbing so your `STUDIO.md` stays focused on the workflow and review experience. Whenever a domain needs a bespoke viewer or controls, attach a [custom HTML Preview Frame](https://wildcrane.ai/docs/preview-frames).

### What runs locally, and what syncs through Cloud?

The Runner executes tasks in your local repository with your installed Agent. Your Git branches, local tools, and Agent credentials stay on your machine. The board, review chat, and uploaded Previews sync through WildCrane Cloud so you can review work on another device.

## Contributing

Open an [issue](https://github.com/wildcrane-ai/wildcrane/issues) to report a bug or propose a change, or submit a [pull request](https://github.com/wildcrane-ai/wildcrane/pulls). Maintainers apply accepted PRs in the main development repository; the next public sync brings them here with contributor credit.

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attributions.
