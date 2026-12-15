<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo-dark.svg">
    <img src="brand/logo.svg" alt="WildCrane" width="260">
  </picture>
</h1>

<h3 align="center">用 Markdown，把任何重复交付的工作做成 Personal AI Studio。</h3>

<p align="center">
  不必再为每个细分场景多交一份 AI SaaS 订阅，也不必从头重写聊天界面、任务看板和跨端同步。<br>
  约 50 行 <code>STUDIO.md</code> + 可定制 HTML 预览，用你现有的本机 Agent 搭建专属 <strong>AI Studio</strong>。
</p>

<p align="center"><a href="README.md">English</a> · 简体中文</p>

<p align="center">
  <a href="#为什么选择-wildcrane">为什么选择 WildCrane</a> ·
  <a href="#用-studio-builder-创建-ai-studio">创建 AI Studio</a> ·
  <a href="#安装">安装</a> ·
  <a href="#本地优先架构">架构</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="https://wildcrane.ai/zh/studios">AI Studio 画廊</a> ·
  <a href="https://wildcrane.ai/docs">文档</a>
</p>

<p align="center">
  <a href="https://wildcrane.ai/zh">
    <img src="brand/readme/hero-tri-device.png" alt="在平板、电脑和手机上实时同步查看同一份 WildCrane 预览并在对话中精调" width="880">
  </a>
</p>

---

## 为什么选择 WildCrane

如今的 AI 工作流往往卡在两个极端：要么困在命令行聊天框里盯着几百次工具调用滚动；要么用 Vibe Coding 从头搭一套 Web 应用，把大半精力耗在界面打磨、聊天流、任务队列、权限和手机适配上。WildCrane 是一个 **Studio of Studios**。每个 AI Studio 定义一类工作的做法。你发起任务（**Task**），本机 **Runner** 启动 Agent，你在 **Preview** 中审阅成果。

### 更清晰的人机协作方式

真正好用的成品需要“人味”，而模型也有局限性——并非所有任务都有完备的上下文与绝对标准可以一步到位，许多关键细节依然需要人来把关、兜底和微调。

WildCrane 通过**预定义 Preview（审阅节点）**把人从琐碎的执行细节中解放出来：你只审那些真正需要你做判断的部分。例如在一个开发任务中，你不需要盯着执行日志或逐行代码改动；如果你只关心界面效果，WildCrane 会直接呈上可交互的产品拟真图，审阅微调后点击交付，剩下的实现与落地全部交给 Agent。人把控方向与品味，Agent 负责执行，边界清晰、互不干扰。

### 一个平台，为任何细分工作搭建专属 AI Studio

任何需要交付、对你足够高频却又偏小众的工作——3D 资产制作、视频复刻、口播制作、多语种配音、演示文稿，或是**所有还没被做成 AI SaaS、以及你不想再单独付费的场景**——都可以拥有自己的 **Personal AI Studio**，直接跑在你已有的本机 Agent 订阅上。

- **内置多格式渲染与 Preview Frames**支持查看图片、音视频、Diff、Markdown、PDF、PowerPoint（Runner 需安装 LibreOffice）和 3D `.glb` 模型。用 `responsive` 帧检查不同屏幕尺寸的网页布局，用 `motion` 帧拖动时间轴审阅 HyperFrames 动画。
- **HTML for Everything**：文字或通用查看器不够用时，直接定制一个[自定义 HTML 预览帧](https://wildcrane.ai/docs/preview-frames)——可以是机械结构查看器、乐谱/音乐可视化、带字幕时间轴的配音播放器，或是论文审阅器。你只需定义这个领域的审阅体验，WildCrane 接管 Studio 之外的全部平台框架（AI 对话、任务看板、团队协作与跨端同步）。
- **按 Studio 隔离 Skill Set**：每个 Studio 只绑定自己需要的 Skills，避免一人公司管理几十个全局 Skill 时上下文膨胀、召回率下降。

| | Agent Skill | Vibe Coding 自建 Web App | **WildCrane AI Studio** |
| --- | --- | --- | --- |
| **构建成本** | 约 50 行 Markdown | 数千行前后端代码 | **约 50 行 `STUDIO.md`**（或用 Studio Builder 生成） |
| **人机协作与审阅** | 终端日志与纯文本 | 自行设计与维护 | **预定义 Preview + 自定义 HTML 预览帧** |
| **对话、任务与跨端同步** | 无 | 自行开发与部署 | **电脑、平板、手机开箱同步，支持团队协作** |
| **Skill 作用域** | 全局平铺 | 手写路由逻辑 | **按 Studio 分层绑定** |
| **代码与订阅留在本机** | 是 | 通常需托管上云 | **是 — 通过本机 Agent 插件本地执行** |

## 从 `STUDIO.md` 到可运行的 AI Studio

一份 `STUDIO.md` 定义 AI Studio 的工作流和审阅节点。以官方视频本地化与配音 Studio 为例，左图是定义，右图是配音视频播放器、字幕时间轴与实时审阅对话。[Studio 源码与用法](official/studios/video-localization/README.zh.md)

<p align="center">
  <a href="brand/readme/studio-md.png"><img src="brand/readme/studio-md.png" alt="视频本地化与配音 Studio 的 STUDIO.md 定义与审阅设置" width="48%"></a>
  <a href="brand/readme/preview-chat.png"><img src="brand/readme/preview-chat.png" alt="配音视频预览旁直接通过对话要求缩小字幕、让配音更温暖" width="48%"></a>
</p>

在 [**AI Studio 画廊 →**](https://wildcrane.ai/zh/studios)探索更多 AI Studio，也可以浏览[英文版](https://wildcrane.ai/studios)。

## 制作动态桌宠

「桌宠制作」Studio 可以把文字描述、照片或角色图做成动态桌宠。四条路线统一输出透明帧，用于预览和生成经校验的安装包。

- **2D 纯代码像素**在固定像素网格上为分层部件制作动作。
- **2D 生图条带**以已确认的角色图为参考生成一组动作姿势。
- **2.5D Sprite Stacking**从四视图雕刻体素分件，通过切片堆叠制作动作。
- **3D 精灵动画**用 3D 姿态代理引导重绘，或从模型直接渲染动画帧。

**星灯机甲**是带发光细节的 2.5D Sprite Stacking 桌宠。下方动图展示了它的 16 方向转向。

![星灯机甲的 16 方向转向](brand/readme/desktop-pet-lumen-mech.webp)

[桌宠制作工作室用法与案例](official/studios/desktop-pet/README.zh.md)

## 用 Studio Builder 创建 AI Studio

WildCrane 内置 **Studio Builder**，可以根据你描述的工作流创建一个可试跑的 AI Studio。[打开 Studio Builder](https://app.wildcrane.ai/studios/wf_builtin_studio_builder)

1. **安装本机 Agent 插件**并绑定一个项目目录（见下方[安装](#安装)）。
2. **打开 [Studio Builder](https://app.wildcrane.ai/studios/wf_builtin_studio_builder) 新建任务**，描述工作流和想试跑的样例。
   ```text
   搭建一个视频本地化 AI Studio：先让我确认目标语言和字幕样式，再对视频进行语音转写、
   翻译和字幕对齐，并在保留原背景音的情况下完成配音，让我能在同一播放器里审阅字幕和配音成片后再导出。
   用附件视频试跑一次，制作西班牙语字幕和配音。
   ```
3. **审阅 `STUDIO.md` 与试跑成果。** Studio Builder 会起草定义、配置 Preview Components 并试跑样例。你可以在对话中调整工作流，审阅通过后将 AI Studio 发布到自己的工作区。

<details>
<summary><strong>底层长什么样？看看视频本地化 Studio 的 <code>STUDIO.md</code></strong></summary>

这个精简示例展示了工作流和两个审阅节点，并引用了随 Studio 打包的音频 Skill。Studio 定义是纯 Markdown，可直接编辑并纳入 Git 管理。[完整视频本地化定义](official/studios/video-localization/STUDIO.md) · [音频 Skill 源码](shared/skills/video-audio-localization/SKILL.md) · [Studio 编写指南](https://wildcrane.ai/docs/studio-md)

```markdown
---
name: Video Localization & Dubbing
names: { zh: 视频本地化与配音 }
description: 为成片制作其他语言的字幕版或配音版，对齐字幕时间并保留原有背景音。
previews:
  config:
    title: { en: Task configuration, zh: 任务配置 }
    description: { en: "Confirm target languages, delivery mode, and subtitle style.", zh: "确认目标语言、交付模式与字幕样式。" }
  video:
    title: { en: Localized video, zh: 本地化成片 }
    description: { en: "Review timed subtitles and dubbed playback in one player.", zh: "在同一播放器中审阅字幕时码与配音成片。" }
---

## Planning
开始处理前，先确认目标语言、字幕样式与交付模式（字幕、配音或两者皆要）。

## Work
- 使用随 Studio 打包的 video-audio-localization Skill 完成语音转写、按说话人切分、翻译并检查换行。
- 字幕审阅通过后，按需使用经授权的说话人音色参考合成配音，并与原背景音乐和音效混音。

## Land
导出审阅通过的 MP4 成片与 WebVTT 字幕文件。

## Previews
### config
在原片画面上预览字幕样式，并确认目标语言与交付模式。

### video
在原片播放器上审阅字幕与时码；需要配音时，在同一播放器中检查配音同步与成片效果。
```

</details>

## 安装

安装对应 Agent 的 WildCrane 插件即可开始使用。插件会在首次使用时自动下载、拉起并持续更新本机 Runner，一个 Runner 即可服务本机所有已接入的 Agent。

### Claude Code

需要 Node.js 24+（[环境要求与详细配置](plugins/claude-code/README.md)）：

```sh
claude plugin marketplace add wildcrane-ai/wildcrane
claude plugin install wildcrane@wildcrane
```

### Codex

需要 Node.js 24+（[环境要求与详细配置](plugins/codex/README.md)）：

```sh
codex plugin marketplace add wildcrane-ai/wildcrane --ref codex-plugin
codex plugin add wildcrane@wildcrane
```

### 3 步开始使用

1. 在 Claude Code 中输入 `/wildcrane`，或在 Codex 中输入 `$wildcrane`，打开 WildCrane 本机设置。
2. 登录并绑定一个本机项目目录——插件会自动启动 Runner。
3. 打开[网页控制台](https://app.wildcrane.ai/)，选择一个 AI Studio（或直接打开 [Studio Builder](https://app.wildcrane.ai/studios/wf_builtin_studio_builder)）开始任务。

<details>
<summary><strong>更多支持的 Agent 插件（Antigravity CLI、Cursor、DSH、Grok Build、Kimi Code、OpenCode、ZCode）</strong></summary>

| Agent | 插件安装方式 |
| --- | --- |
| [**Antigravity CLI**](plugins/antigravity/README.md) | `agy plugin install https://github.com/wildcrane-ai/wildcrane/tree/antigravity-plugin` |
| [**Cursor**](plugins/cursor/README.md#install) | 打开 **Customize**，搜索 **WildCrane** 并选择 **Install**。 |
| [**DSH**](plugins/dsh/README.md#install) | `dsh plugin --profile web add -w wildcrane-dsh` |
| [**Grok Build**](plugins/grok/README.md) | `grok plugin install wildcrane-ai/wildcrane@grok-plugin --trust` |
| [**Kimi Code**](plugins/kimi-code/README.md#install) | 在 Kimi Code 会话中运行 `/plugins install https://github.com/wildcrane-ai/wildcrane/tree/kimi-plugin`。 |
| [**OpenCode**](plugins/opencode/README.md#install) | `npx --yes wildcrane-opencode@latest install` |
| [**ZCode**](plugins/claude-code/README.md#install) | 在「设置 → 插件管理 → 发现」中点击 **＋** 添加 `wildcrane-ai/wildcrane`，然后获取 **wildcrane** 插件。 |

</details>

## 一个看板，并行运转多个 AI Studio

在同一个工作台里并行推进软件开发、视频配音、演示文稿、技术博客与你的自定义 AI Studio。需要你拍板的草稿自动汇总到 **Needs you**，其余任务留在你的电脑后台安静推进。

<p align="center">
  <img src="brand/readme/board.png" alt="WildCrane 看板同时运转 Coding、Blog Post、Slide Deck 和 Video Localization 等多个 AI Studio 任务" width="880">
</p>

## 本地优先架构

<p align="center">
  <img src="brand/readme/architecture.png" alt="WildCrane 架构图，显示浏览器与本机 Runner 如何连接 WildCrane Cloud" width="880">
</p>

- **Runner 仅发起出站连接。** Runner 连接 WildCrane Cloud，无需开放入站端口。
- **本机执行。** Agent 在本机项目目录里使用现有工具和模型订阅工作。WildCrane Cloud 在设备之间同步任务状态与 Preview 资产。
- **内置媒体工具。** AI Studio 可以通过 WildCrane 调用托管的图像、语音和音频工具，无需另行配置服务商密钥。

本仓库开源各 Agent 插件、本机 Runner、`akb` CLI、官方 AI Studio、共享 Studio Skills、Preview Component 清单与渲染模型、共享的资产范围处理代码和 HTML 预览桥接，以及公开 API 文档。[Agent 插件](plugins/) · [Runner](runner/) · [CLI](cli/) · [AI Studios](official/studios/) · [共享 Skills](shared/skills/) · [Preview Components](preview-components/) · [API 文档](docs/api/)

WildCrane Cloud、托管网页控制台和官网为闭源服务。本机运行时通过公开 API 连接 Cloud。[网页控制台](https://app.wildcrane.ai) · [官网](https://wildcrane.ai)

## 常见问题

### AI Studio 和 Skill 有什么区别？

**Skill** 教 Agent 掌握一项可复用的单点能力，比如对齐字幕时码或检查数据库结构。**AI Studio** 则把专属的 Skill Set、完整工作流、可视化 **Preview** 审阅面板与交付规范组合在一起——既提供面向人的审阅工作台，又通过分层作用域隔离不相关 Skill，避免上下文膨胀与误调。

### 为什么用 Markdown 定义 AI Studio，而不是用 Vibe Coding 自己搭 Web 应用？

哪怕做一个轻量的专属 Web 应用，也绕不开界面视觉打磨、AI 对话流、任务管理、工作区权限、团队协作以及电脑与手机的实时同步。WildCrane 把这些通用底座全部封装在平台层，让你的 `STUDIO.md` 只聚焦于工作流和审阅体验。遇到需要专用播放器或交互审阅器的场景，随时挂载[自定义 HTML 预览帧](https://wildcrane.ai/docs/preview-frames)即可。

### 哪些工作在本机运行，哪些内容通过 Cloud 同步？

Runner 在你的本机仓库中使用已安装的 Agent 执行任务。Git 分支、本地工具和 Agent 凭据保留在本机。看板、审阅对话和已上传的 Preview 通过 WildCrane Cloud 同步，方便你在其他设备上审阅。

## 参与贡献

欢迎提交 [Issue](https://github.com/wildcrane-ai/wildcrane/issues) 反馈问题或提出建议，也可以发起 [Pull Request](https://github.com/wildcrane-ai/wildcrane/pulls)。采纳后，维护者会将改动合入主开发仓库；下一次公开同步时，变更与贡献者署名会一并发布到这里。

## 许可证

采用 [Apache License 2.0](LICENSE) 开源许可。第三方署名与声明见 [NOTICE](NOTICE)。
