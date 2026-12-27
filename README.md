# DSH Better Chat

[![Release](https://img.shields.io/github/v/release/SamuelChung2010/dsh-better-chat?include_prereleases&label=release)](https://github.com/SamuelChung2010/dsh-better-chat/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.3.0--rc.1-5b6ee1)

**简体中文** | [English](README.en.md)

**在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）里，Chat 和 Agent 并列。** 你可以用本地课件提问并查看引用来源，导入 DeepSeek 聊天记录和已有记忆，聊清楚后再把任务交给 Agent。

[快速开始](#快速开始) · [核心特色](#核心特色) · [文档](#文档) · [更新日志](CHANGELOG.md)

![DSH Better Chat 界面演示](https://raw.githubusercontent.com/SamuelChung2010/dsh-better-chat/main/assets/dsh-better-chat-readme.gif)

**v1.3.1**  适配 DSH 0.4.0-rc.1 的工作区与账号鉴权接口，继续支持后台生成。[查看更新](CHANGELOG.md)

## 快速开始

需要 Windows 或 macOS 桌面端的 **DeepSeek Harness `>=0.3.0-rc.1`**，以及已登录的 DeepSeek 账号或可用的 API Key。

```sh
dsh plugin add @samuelchung2010/dsh-better-chat
```

安装后重启 DSH 或重载插件，在空白页顶部选择 **Chat**。浏览器端如有提示，刷新页面即可。在 **Chat 设置 → 认证** 选择登录方式。

**从 DSHift 升级？** 先移除旧插件 `@samuelchung2010/dshift`，再安装新包；原有聊天、记忆与知识库仍保存在同一数据目录。

<details>
<summary>其他安装方式</summary>

从 GitHub 安装 `main` 分支上的最新代码：

```sh
dsh plugin add github:SamuelChung2010/dsh-better-chat
```

也可以在 DSH 的 **Plugins** 页面选择本仓库目录，或安装 [GitHub Releases](https://github.com/SamuelChung2010/dsh-better-chat/releases) 中的 `.tgz`。使用 `.zip` 时，请先解压，再从目录安装。

</details>

## 核心特色

### Chat 与 Agent 双模式

使用顶部的 `Chat | Agent` 切换器，可以在同一窗口内切换两套独立界面。Chat 有自己的会话、搜索、草稿与输入框，Agent 有自己的会话和工作区。切换时会保留未发送的内容。切换器仅在空白页显示。进入已有会话或发送第一条消息后，只有切换器会自动隐藏，返回空白页时会重新显示。

### Chat → Agent 任务交接

在 Chat 里讨论完需求，点击「交给 Agent」。DSH Better Chat 会把对话整理成可编辑的任务说明，选择或新建 Harness 工作区后创建真实 Agent 会话，并把说明作为首条提示提交。不需要手工复制上下文。

### 本地知识库

在输入框的「＋」菜单中选择 **知识库**，用原生文件夹选择器添加本机目录，例如 `C:\Users\你的用户名\Documents\课程资料`。之后在这个会话里提问，Chat 会自动在已启用的文件夹中匹配相关文件，读取必要片段并结合原始资料回答，不需要每次手动上传。

- 支持多个知识库，按会话单独启用；输入框会显示当前会话的知识库标签，切换会话互不影响。
- 优先读取 PDF、PPTX、DOCX、TXT、MD；回答会标注来源文件名，PDF 标注页码，PPTX 标注幻灯片编号。
- 检索与解析在本机完成。只有与当前问题匹配的少量片段会随提问发送给模型；整个文件夹不会上传。
- 知识库文件夹以只读方式访问：Host 端校验真实路径、拒绝路径穿越和符号链接/目录链接逃逸，扫描和读取都不会写入、修改、删除或移动原始文件。
- 没有找到相关内容时会明确告诉用户，不会假装读过课件。

### DeepSeek 聊天记录导入

读取 DeepSeek App / 网页版导出的官方 ZIP，在本机解析、预览并选择会话导入。标题、时间、思考过程、搜索来源、分支版本、可恢复图片都会保留；重复导入自动去重，导入的会话可以继续聊天或交给 Agent。

### 长期记忆与跨平台迁移

跨会话记忆与聊天记录分开保存在本机。长期记忆默认开启，**自动提取默认关闭**，可在 **Chat 设置 → 长期记忆** 中按需开启自动提取。支持按问题相关度注入记忆、Memory Summary、Ask or Update，以及从 ChatGPT / Claude / Gemini 导入已有记忆。关闭长期记忆总开关后，检索、注入和自动提取全部停止。

### 文档编辑

在 Chat 输入框开启「文档编辑」，即可创建或修改 Word、Excel 和 PowerPoint 文件，也能生成 PDF。任务运行时可以查看进度、追加要求。完成后可在聊天里打开或下载文件，也可以预览受支持的格式。

### 语音输入

在 Chat 输入框右侧点击麦克风开始录音，再次点击停止。录音在浏览器内转为 16 kHz 单声道 PCM16 WAV 后交给语音服务转写；结果插入当前草稿的光标处，不覆盖已有文字，也不会自动发送。

- 录音时显示计时、当前麦克风与实时电平；可随时取消，切换会话或模式会中止任务并释放麦克风。
- 单次最长 120 秒、最大 8 MiB，非流式识别。
- 在 **设置 → 语音输入** 中可检测并选择麦克风；录音结束会先做本地静音检测，选错设备或麦克风静音时直接提示。
- 语音输入优先使用 DeepSeek API Key；未配置 Key 时，如果启用了 DSH 官方语音输入（实验性插件），则使用该服务识别。两者都不可用时会提示配置 API Key。

### 朗读回复

每个已完成的回答下方都有「朗读」按钮：点击后把这条回答交给 DeepSeek 云端语音合成，返回的音频在浏览器内播放，再次点击即可停止。朗读按字符计费，单条回复最多朗读 6000 个字符，更长的部分会提示只读了前一段。

- 使用与 Chat 相同的认证：DeepSeek 账号登录或 API Key 均可。
- 开始新的朗读或切换会话时，上一条会自动停止。

## 其他功能

- **联网搜索与深度思考**：输入框下方的独立开关；搜索回答带正文引用编号和可折叠来源列表。
- **附件与图片**：PDF / Word / PPT 走版面解析，图片可作为图片输入，文本、代码、表格与电子书走 `user_data`。
- **模型与推理等级**：`deepseek-flash` / `deepseek-v4-pro`，在同一个双层菜单中选择模型和 `Off / Low / High / Max`，按会话保存。
- **完整会话管理**：文件夹、置顶、归档、历史搜索；编辑消息、重新生成、回答版本切换、从已有正文继续生成。
- **Markdown / LaTeX / Mermaid**：代码高亮与复制、公式渲染（含 `\boxed{}`）、Mermaid 图表；失败时保留源码并说明原因。
- **本地化界面**：中英文、明暗主题、响应式布局，以及 macOS / Windows 原生风格适配。
- **零额外 npm 运行时依赖**，复用 Harness 提供的运行环境。

## 使用与认证

安装后，空白页顶部会出现 `Chat | Agent`。首次使用 Chat 需要完成认证：在 **Chat 设置 → 认证** 中可切换 DSH 账号或 API Key。默认按以下顺序取用：

1. Chat 设置中保存的 API Key（`DEEPSEEK_CHAT_API_KEY`）
2. DSH 凭证库 / 环境变量中的 `DEEPSEEK_API_KEY`
3. 已登录的 DeepSeek 账号（由 DSH Host 授权并提供当次请求凭据）

API Key 与账号凭据只在 DSH Host 进程中使用，不会发送到浏览器。输入框默认 Enter 发送、Shift + Enter 换行，可在设置中改为 Ctrl + Enter 发送；中文/日文输入法组合文字时 Enter 只确认候选，不会误发。语音输入的认证方式另见[配置说明](docs/configuration.md#认证)。

更多操作见 [用户指南](docs/user-guide.md)，认证与配置细节见 [配置说明](docs/configuration.md)。

## 隐私、兼容性与限制

- 聊天历史、长期记忆、导入暂存与图片都保存在本机 `$DSH_HOME/deepseek-chat/`；知识库配置保存在同目录的 `knowledge.json`，知识库原始文件保持原位。导入 ZIP 不上传。聊天、联网搜索、文件解析和记忆提取会按需调用 DeepSeek API，可能产生用量费用。
- 知识库检索与文本提取在本机完成；只有命中的必要片段会作为当前提问的上下文发送给当前模型，界面会在回答下方列出实际使用的文件。
- 使用 API Key 时，语音输入会把当次录音发送给 DeepSeek ASR 接口；走回退路径时，录音交给 DSH 官方语音输入服务；录音只在浏览器内存中处理，不写入磁盘，也不会保存到聊天历史。
- DSH Better Chat 不是 DeepSeek 官方产品。当前已核对 DSH `0.4.0-rc.1` 的工作区与账号鉴权接口，并保持 DSH `>=0.3.0-rc.1` 兼容；此前版本的 Windows 与 macOS 桌面界面已实机核对。Web 端已完成部分性能测试，完整兼容性仍待验证。
- 数学公式是面向聊天的 LaTeX 子集；Mermaid 支持流程图、时序图、饼图和基础类图；更复杂的语法会回退为源码而不是报错。
- 生成时可以切换会话、新建对话或回到 Agent。最多同时生成 3 个回答，可在侧栏单独停止。编辑同一会话的消息前须先结束该会话的生成。`deepseek-v4-pro` 不支持图片理解。
- 语音输入为单次非流式识别，最长 120 秒 / 8 MiB；可用麦克风取决于操作系统是否识别该设备。
- 知识库第一版使用轻量级文件名与正文匹配，不包含 Embedding 或向量 RAG；扫描版 PDF（没有文本层）只能报告无法读取，不能 OCR。
- 长会话首次挂载（500 条密集内容）仍约 3 秒，这是一次性成本，不在输入路径。

完整限制、平台差异与测试边界见 [已知限制](docs/limitations.md)。

## Beta 4 长会话性能

在 500 条密集 Markdown 消息的合成会话中，输入延迟 P95 从 118.3 ms 降至 14.5 ms。

<details>
<summary>测试环境与完整结果</summary>

Beta 4 重做了客户端订阅与渲染隔离：输入草稿不再触发历史消息、Markdown 或侧栏重渲染；流式输出只更新当前生成的消息。在 Windows 11、Intel Core Ultra 5 228V / 31.5 GB、Chrome 158 headless、真实 DSH Web UI、**合成会话** 下测得：

| 场景 | 修复前 P95 | 修复后 P95 |
| --- | --- | --- |
| 500 条密集 Markdown 消息 | 118.3 ms | **14.5 ms** |
| 500 条普通消息 | 32.0 ms | **16.6 ms** |
| 300 条普通消息 | 22.2 ms | **8.2 ms** |

普通输入时，历史消息、Markdown 和 `renderBlocks` 的重渲染次数均为 **0**。P95 指输入事件到绘制后任务的延迟；以上为本机合成数据，不代表所有用户或 macOS / Electron 的实际体验。完整方法、原始数据与剩余瓶颈见 [性能报告](docs/perf/long-chat-performance.md)。

</details>

## 文档

| 文档 | 内容 |
| --- | --- |
| [用户指南](docs/user-guide.md) | 聊天、搜索、附件、知识库、会话管理、交接、导入与记忆的完整操作 |
| [架构说明](docs/architecture.md) | Host / Client 结构、状态管理、流式协议、渲染与导入管线 |
| [配置说明](docs/configuration.md) | 认证、Host 配置、数据存储与模型偏好 |
| [开发指南](docs/development.md) | 构建、测试、检查、性能基准与本地安装 |
| [已知限制](docs/limitations.md) | 兼容性、功能边界与性能测试范围 |
| [长期记忆集成](docs/memory-integration.md) | 导入会话与记忆提取的接口契约 |
| [性能报告](docs/perf/long-chat-performance.md) | Beta 4 根因、修复与修复前后数据 |
| [更新日志](CHANGELOG.md) | 各版本变更与 GitHub Releases 链接 |

## 反馈、贡献与许可证

- 问题与建议：[GitHub Issues](https://github.com/SamuelChung2010/dsh-better-chat/issues)
- 参与开发：[开发指南](docs/development.md)；提交前请运行测试与检查，不要提交真实聊天记录或敏感数据。
- 发布包与校验信息：[GitHub Releases](https://github.com/SamuelChung2010/dsh-better-chat/releases)

DSH Better Chat 采用 **MIT** 许可证，详见 [LICENSE](LICENSE)。
