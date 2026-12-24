<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo-dark.svg">
    <img src="brand/logo.svg" alt="WildCrane" width="260">
  </picture>
</h1>

<h3 align="center">用 Markdown，把任何重复交付的工作做成 Personal AI Studio。</h3>

<p align="center">
  为每类工作定义专属的审阅预览（Preview），用你本机已有的 Coding Agent 跑完整个任务，<br>
  在电脑、平板和手机上随时查看结果、对话微调并交付。
</p>

<p align="center">
  想直接体验开箱即用的个人 AI 工作台？请访问 <a href="https://wildcrane.ai/zh"><strong>wildcrane.ai</strong></a> 与 <a href="https://wildcrane.ai/zh/studios"><strong>AI Studio 画廊</strong></a>。
</p>

<p align="center"><a href="README.md">English</a> · 简体中文</p>

<p align="center">
  <a href="#为什么需要-ai-studio">为什么需要 AI Studio</a> ·
  <a href="#studio-是怎么运作的">Studio 运作原理</a> ·
  <a href="#内置预览与自定义-preview-frame">自定义预览</a> ·
  <a href="#完整架构与多端同步">系统架构</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#开源范围与仓库结构">开源范围</a> ·
  <a href="#路线图">路线图</a> ·
  <a href="#常见问题">常见问题</a>
</p>

---

## 为什么需要 AI Studio

### 1. 纯 Skill 的瓶颈：直接看结果，比反复提问更好

**Agent Skill** 本质上定义的是「如何自动化」——它教 Agent 掌握一项可复用的执行步骤。但真实交付很少能一路全自动跑完：界面品味、字幕节奏、内容取舍，关键细节依然需要人来把关。

纯 Skill 需要人工介入时，最多只能借用 Coding Agent 自带的终端提问。但抽象提问有个很现实的问题：**很多时候人连问题本身都看不懂，更不知道该选哪一项。** 如今的 Agent 执行得越来越快，与其停下来反复追问，不如**直接呈上阶段性结果让人看**——哪里不满意直接指出来改，既直观又高效。

### 2. 为什么不在 Skill 里塞一个本地 Web Server

另一个常见思路是在 Skill 里打包一个本地 Web Server，需要看页面时让 Agent 顺手拉起来。但实际用下来很快会遇到一堆麻烦：

- **运维琐碎**：端口冲突、后台进程清理、页面安全隔离都要自己兜底。
- **走不出本机**：服务绑在 `localhost`，离开电脑就没法在平板或手机上审阅。
- **重复造轮子**：每个 Skill 都要自己写一遍界面外壳、版本对比、审阅对话和任务状态。

### 3. WildCrane 的解法：统一底座 + 按需定义 Studio

WildCrane 把这套通用的**人机协作运行时与任务底座（Studio Runtime & Agent Harness）**统一做了出来：它接管本地 Agent 调度、预览渲染、审阅对话和跨端同步。你不用为每类工作从零开发 Web 应用，只要用一份 `STUDIO.md` 定义好工作流和审阅节点（必要时附带一个轻量 HTML 预览页），就能跑起一个专属的 **Personal AI Studio**。

| | Agent Skill | Skill + 本地 Web Server | **WildCrane AI Studio** |
| --- | --- | --- | --- |
| **怎么定义** | `SKILL.md`（自动化步骤） | `SKILL.md` + 自维护服务与前端 | **`STUDIO.md` + 专属 Skills（按需附带 HTML 预览）** |
| **人怎么把关** | 终端文字与问答 | 临时 `localhost` 页面 | **阶段性 Preview + 绑定结果的审阅对话** |
| **垂类看稿界面** | 无 | 每个场景重复写一套 | **内置常见格式渲染 + 业务自定义 HTML Preview Frame** |
| **任务管理与同步** | 无（单次会话） | 需自己开发看板与跨端同步 | **完整任务生命周期 + 电脑、平板、手机实时同步** |
| **代码与订阅** | 留在本机 | 留在本机 | **留在本机（用你现有的本地 Agent 执行）** |

---

## Studio 是怎么运作的

**Studio** 是 Agent 与人类围绕一类工作协同的环境。使用 WildCrane 时，你只需要关心三个概念：发起一个 **Task**（任务），交给对应的 **Studio** 驱动本机 Agent 执行，在它呈上的 **Preview**（审阅预览）里看结果、聊修改。

- **在 Skill 执行流里插入「可视化审阅点」（Preview）**：普通 Skill 只负责让 Agent 一路把步骤跑完，过程要么是黑盒、要么是满屏终端日志。`STUDIO.md` 把这些 Skill 组织成一条完整工作流，并明确规定**哪几个关键节点必须先拿出可视化成果给人看**——比如做视频配音时，先展示「字幕样式与配置」预览，再展示「带时间轴的配音成片」预览；你对着真实画面和声音拍板或提修改意见，确认后再交给 Agent 继续执行与导出。
- **每个 Studio 只加载自己的 Skills**：把这项工作专用的 `SKILL.md` 放在 Studio 目录里——做视频时只加载视频相关 Skill，写代码时只加载开发 Skill，不把几十个无关 Skill 全堆进同一个全局上下文。

<p align="center">
  <img src="brand/readme/studio-layers.png" alt="WildCrane Studio 四层架构拆解：Local Execution、Studio Definition、Preview Runtime 与 Human Review" width="880">
</p>

以官方「视频本地化与配音」Studio 为例：左边是 `STUDIO.md` 定义的工作流与审阅节点，右边自动对应出带字幕时间轴的配音播放器与审阅对话（[查看 Studio 源码](official/studios/video-localization/README.zh.md)）：

<p align="center">
  <a href="brand/readme/studio-md.png"><img src="brand/readme/studio-md.png" alt="视频本地化与配音 Studio 的 STUDIO.md 定义与审阅设置" width="48%"></a>
  <a href="brand/readme/preview-chat.png"><img src="brand/readme/preview-chat.png" alt="配音视频预览旁直接通过对话微调字幕与配音" width="48%"></a>
</p>

<details>
<summary><strong>看看真实 <code>STUDIO.md</code> 长什么样（官方「编程化视频」Studio 节选）</strong></summary>

完整源码见 [`official/studios/programmatic-video/STUDIO.md`](official/studios/programmatic-video/STUDIO.md)。它声明了三个递进的审阅节点（`config`、`media`、`video`），并用 `buildPreviews` 把分镜与口播数据自动编译成专属预览页：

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
- 按需使用剪辑、口播与录屏 Skill 完成风格搭配、素材准备与音频制作。
- 选择 `media` 时写入 `media/shots.yaml`，校验任务时由 `buildPreviews` 自动编译 `media/index.html` 审阅包。
- 在 `video/` 中构建或编辑与 `media/shots.yaml` 对齐的实时 HyperFrames 成片，并复用已确认音频。

## Delivery
在 `video` 审阅通过后本地渲染并校验 MP4 成片，导出到目标目录并记录交付路径。

## Previews
### media
使用 `<Asset bundle="asset:media/" label="逐镜分镜与素材" />` 审阅分镜顺序、文案或口播，以及选定素材或真实界面采集。

### video
使用 `<Asset src="asset:video/index.html" frame="motion" shots="asset:video/shots.yaml" />` 审阅动效、配乐与字幕同步。
```

</details>

---

## 内置预览与自定义 Preview Frame

不同类型的交付物需要不同的看稿方式。WildCrane 的 Preview 层同时兼顾了「开箱即用」和「业务自由定制」：

### 开箱即用的内置预览

常见交付物不用写一行前端代码：直接支持图片、音视频、Diff、Markdown、PDF、PowerPoint（本机需安装 LibreOffice）、3D `.glb` 模型，以及网页多端适配视图（`responsive` / `responsive-full`）和 HyperFrames 动效时间轴（`motion`）。配合 `Asset`、`Set`、`Compare`、`Storyboard` 四个内置组件，天然支持多稿切换、左右对比与全屏缩放。

### 平台没有的业务视图？自己配一个自定义 HTML Preview Frame

<p align="center">
  <img src="brand/readme/preview-frame.png" alt="Studio 输出按需接入内置预览或隔离源自定义 HTML Preview Frame，经 window.wildcranePreview 桥接融入 WildCrane 宿主界面" width="880">
</p>

平台不可能为每一种细分业务写死专用界面。比如上面的[编程化视频 Studio](official/studios/programmatic-video/STUDIO.md) 需要一个**分镜脚本与逐镜素材联审面板**——一边通读连续口播稿或分镜文案，一边单句试听配音并核对每个镜头的画面素材或真实界面采集。WildCrane 并不内置这种专用视图，所以这个 Studio 自己附带了一个轻量的 HTML 预览页：

- **数据与视图分离（`buildPreviews`）**：任务 Agent 只管产出结构化数据（如 `media/shots.yaml`）和音视频素材；Studio 的构建脚本在校验时自动把它们打包成离线预览目录，用 `<Asset bundle="asset:media/" />` 直接挂载。
- **隔离沙箱运行**：自定义预览页跑在隔离的 `iframe` 中，默认离线运行且禁止外部网络请求，全部加载本地相对路径资源；里面可以自由使用原生 HTML/JS、Canvas、WebGL/Three.js 等任意前端技术。
- **无缝接入宿主界面（`window.wildcranePreview`）**：宿主会自动注入一个轻量桥接脚本（源码见 [`shared/html-preview-bridge.js`](shared/html-preview-bridge.js)），让自定义页面也能直接用上宿主的自动撑高、顶部工具栏控件、统一播放条和跨页状态同步。

完整开发说明见 [Preview Frames 文档](https://wildcrane.ai/docs/preview-frames)。

---

## 完整架构与多端同步

如果只负责把预览渲染出来，还远远撑不起日常工作。WildCrane 是一套完整承载**任务生命周期**与**多端同步**的 Harness——你只需要关注 Studio 的定义和创建需求，剩下的都交给它：

<p align="center">
  <img src="brand/readme/architecture.png" alt="WildCrane 系统架构：本机 Execution Harness 通过出站连接对接 WildCrane Cloud 控制面与预览资产库，实时同步至桌面、平板和手机浏览器" width="880">
</p>

- **本机执行，留住代码与订阅（Execution Harness）**：本机 Runner 只对外发起出站连接（无需开放入站端口），统一驱动你电脑上已有的 Claude Code、Codex、Antigravity CLI、Cursor、OpenCode、Kimi Code、Grok Build、DSH、ZCode 等 Agent，接管从规划、执行、审阅返工到最终交付的完整生命周期，并支持会话恢复与分叉。代码、Git 分支和模型订阅全程留在本机。
- **统一预览托管与渲染（Preview Runtime）**：本地产出的文件与自定义 HTML 预览包自动同步至云端资产库，由隔离域名安全加载，内置渲染器与自定义预览共用同一套交互体验。
- **随时随地在多端审阅（Multi-Device Control Plane）**：多个 Studio 的任务汇聚在同一个看板里，需要你拍板的草稿自动出现在 **Needs you**；电脑、平板、手机实时同步预览画面与审阅对话，还自带图像、语音与音频工具，无需另配服务商密钥。

<p align="center">
  <a href="https://wildcrane.ai/zh">
    <img src="brand/readme/hero-tri-device.png" alt="同一份 WildCrane Preview 与审阅对话实时同步至平板、电脑与手机" width="880">
  </a>
</p>

---

## 快速开始

安装对应 Agent 的 WildCrane 插件即可接入。插件会在首次使用时自动下载、启动并持续更新本机 Runner，一个 Runner 即可服务本机所有已接入的 Agent。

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

### 3 步联通本机

1. 在 Claude Code 中输入 `/wildcrane`（或在 Codex 中输入 `$wildcrane`），登录并绑定一个本机项目目录，插件会自动拉起 Runner。
2. 打开[网页控制台](https://app.wildcrane.ai/)选择一个 AI Studio 发起任务，或用内置 [Studio Builder](https://app.wildcrane.ai/studios/wf_builtin_studio_builder) 直接用自然语言起草并试跑新 Studio。
3. 如果想手写或调试本地 Studio 目录，可用 CLI 校验并发布到工作区（详见 [Studio 编写指南](https://wildcrane.ai/docs/studio-md)）：

```sh
akb studio validate ./my-studio
akb studio create ./my-studio --request-id create-my-studio
```

---

## 开源范围与仓库结构

本仓库包含 WildCrane 的本地运行时、Agent 插件、CLI、预览组件协议与官方 Studio 源码：

| 目录 | 说明 |
| --- | --- |
| [`plugins/`](plugins/) | 适配 9 款 Coding Agent 的接入插件 |
| [`runner/`](runner/) | 本机出站 Runner 守护进程、资产同步与自更新 |
| [`cli/`](cli/) | `akb` CLI、多 Agent 适配层、Studio 与任务校验工具 |
| [`preview-components/`](preview-components/) | 内置 Preview Components 清单、资产依赖解析与渲染模型 |
| [`shared/`](shared/) | HTML 预览桥接脚本（[`html-preview-bridge.js`](shared/html-preview-bridge.js)）、资产处理与共享 [Skills](shared/skills/) |
| [`official/studios/`](official/studios/) | 官方 AI Studio 源码（含 `STUDIO.md`、参考文档与自定义预览脚本） |
| [`docs/api/`](docs/api/) | Studio 定义规范、Agent Harness 契约与资产存储公开 API 文档 |

WildCrane Cloud、托管网页控制台与官网为闭源服务，本机运行时全部通过公开 API 与 Cloud 通信。[网页控制台](https://app.wildcrane.ai) · [官网](https://wildcrane.ai/zh) · [文档](https://wildcrane.ai/docs)

---

## 路线图

- **常驻团队 Runner**：支持将 Runner 部署在团队共享服务器或云主机上持续运行，不再把项目文件与任务资产绑定在个人电脑上，确保成员离线或交接时预览仍可持续访问、任务资产不断档。

---

## 常见问题

### AI Studio 和 Agent Skill 的区别是什么？

**Skill** 教 Agent 怎么自动化完成某项步骤，需要人把关时只能靠终端问答；**AI Studio** 是 Skill 的扩展，它把专属 Skill、工作流和可视化 **Preview** 审阅节点组合到一起，让你直接看阶段性结果来把控方向和细节。

### 什么时候用内置预览，什么时候写自定义 HTML Preview Frame？

图片、音视频、Diff、Markdown、PDF、PPT、3D `.glb`、响应式网页（`responsive`）和动效（`motion`）直接用内置预览即可；当看稿方式强依赖具体业务（比如口播脚本分镜联审、公众号手机排版壳、CAD/乐谱查看器）时，在 Studio 里附带一个自定义 HTML Preview Frame，通过 `window.wildcranePreview` 接入宿主工具栏和播放条。

### 哪些东西留在本机，哪些会经过 Cloud 同步？

Runner 只在你的电脑上调用已安装的 Agent 执行任务，代码、Git 分支、本地工具和 Agent 凭据始终留在本机。任务看板、审阅对话以及上传的 Preview 资产通过 WildCrane Cloud 同步，方便你在其他设备上审阅。

---

## 参与贡献

欢迎提交 [Issue](https://github.com/wildcrane-ai/wildcrane/issues) 反馈问题或提出建议，也可以发起 [Pull Request](https://github.com/wildcrane-ai/wildcrane/pulls)。采纳后，维护者会将改动合入主开发仓库；下一次公开同步时，变更与贡献者署名会一并发布到这里。

## 许可证

采用 [Apache License 2.0](LICENSE) 开源许可。第三方署名与声明见 [NOTICE](NOTICE)。
