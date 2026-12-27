# Changelog

DSH Better Chat 的版本变更记录。每个版本都对应一个 GitHub Release，安装包、校验和与验证记录见链接。

## v1.3.1 — 2026-12-27

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v1.3.1)

适配 DSH 0.4.0-rc.1，修复工作区目录迁移与纯账号登录问题。

- **工作区兼容**：统一通过 `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` 解析工作区主目录，保留旧版 Host 的 `workspace.path` 回退。工作区列表按单条容错，环境缺失或查询异常不会清空整个列表；新建、重复注册检测和 Documents 共享工作区同步适配。兼容 DSH 0.3。
- **账号鉴权**：账号是否可用优先按 `deepseekAuth.candidates()` 中账号候选的 `configured()` 判断，聊天和朗读继续优先使用 `deepseekAuth.authorize()`。需要直接取得账号请求凭据时使用 `resolveRequestCredential(url)` 并原样发送 Host 返回的请求头，不再调用 `resolveToken()` 或自行拼接账号鉴权头。纯账号登录且没有 API Key 时，可以正常发送消息、显示登录状态和获取用户称呼；HTTP 401 拒绝与登出撤销会通知 Host。
- **兼容范围**：继续支持 DSH `>=0.3.0-rc.1`，暂不设置上限；压缩配置、Agent Preset 与数据格式不变，无需迁移。

## v1.3.0 — 后台生成与跨会话并行

回复生成时，可以切换会话、新建对话或回到 Agent。返回 Chat 后即可查看最新进度，后台完成的回答会自动保存。

- 最多 3 个会话同时生成，另可排队 12 个任务。同一会话一次只运行或排队一个任务。
- 侧栏显示生成、排队、完成未读和失败状态。点击转圈图标或省略号可单独停止对应任务。Agent 的 Chat 入口也会提示后台活动。
- 切换会话时保留各自的草稿、附件、滚动位置、模型和知识库选择。刷新页面后可重新查看 Host 上的活跃任务，未发送的草稿和附件不会跨刷新保留。
- 上游返回 429 时，暂停启动新任务 5 秒。Host 重启后保留已写入的部分回答，不自动重发请求。

沿用现有历史格式，无需迁移数据，也没有新增运行时依赖。

## v1.2.1 — 2026-12-21

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v1.2.1)

- 修复点击「朗读」后无法正常播放的问题。停止朗读或切换回复后，旧请求返回的音频不会再播放。
- 改进本地知识库检索。按单元整理课件时优先匹配对应文件，保留后半部分的页码，并向模型说明可核实的总页数和本次覆盖范围。检索不完整时会在回复和历史记录中提示。
- Chat 侧栏的模式切换箭头保持朝下，与 Agent 模式一致。

知识库仍依赖文档文本层，图片、光路图和部分公式符号可能无法提取。

## v1.2.0 — 2026-12-13

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v1.2.0)

适配 DSH 0.3.0-rc.1，并加入朗读、文档预览增强、会话面板与官方语音输入支持。

### 新增

- **朗读回复**：每个已完成的回答下方新增「朗读」按钮，调用 DeepSeek 云端语音合成并直接播放；按字符计费，单条最多 6000 字符，可随时停止。
- **文档预览**：Documents 预览改为连续页堆叠，按滚动位置分批加载页面，支持 50–300% 适应宽度缩放、翻页与键盘导航；新增「在 DSH 预览中打开」，把文件交给官方预览（桌面端启用 Office 预览 bundle 时使用原生渲染）。
- **会话面板**：在 Agent 模式打开文档会话时，会话面板显示该会话的 Chat 文档任务状态、生成文件与等待审批标记。
- **官方语音输入**：未配置 API Key 且当前 DSH 启用了官方语音输入（实验性 bundle）时，录音交给 `ctx.speechToText` 识别，账号登录用户也能使用语音。

### 适配 DSH 0.3.0

- Documents 预设改挂 `@deepseek-ai/dsh-tool-document`（`dsh-tool-office` 已在 DSH 0.2.3-alpha.2 改名）。
- 进度与时间线识别 `document_render` / `document_convert` / `document_recalculate`。
- 预设补挂 `@deepseek-ai/dsh-working-directory-context`，模型请求恢复 `Current working directory` 行。
- 模型与文件请求优先通过 `ctx.deepseekAuth` 授权，凭据按部署绑定；旧版 DSH 仍走原有的本地解析顺序。
- `engines.dsh` 提升为 `>=0.3.0-rc.1`，README 与兼容性徽章同步更新。

### 升级说明

- 需要 DeepSeek Harness `0.3.0-rc.1` 或更高。
- 从 1.1.0 升级：安装 `@samuelchung2010/dsh-better-chat@1.2.0`，重载插件并刷新页面；旧的 `@samuelchung2010/dshift` 请先移除。
- 数据目录 `$DSH_HOME/deepseek-chat/`、聊天历史、长期记忆、知识库与模型偏好格式不变，无需迁移。
- 桌面端原生 Office 预览需要额外在 Plugins 中启用官方的 Office preview 实验性 bundle；未启用时使用官方 PDF/表格预览。

## v1.1.0 — 2026-12-13

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v1.1.0)

插件更名为 **DSH Better Chat**（原 DSHift）。

### 变更

- npm 包名由 `@samuelchung2010/dshift` 改为 `@samuelchung2010/dsh-better-chat`，插件模块 id 同步更新；README、文档、预设文案与插件标题统一使用新名称。
- 插件实例 id `deepseek-chat-mode`、数据目录 `$DSH_HOME/deepseek-chat/`、HTTP 路由与已有聊天、记忆、知识库数据保持不变，无需迁移。
- 旧包 `@samuelchung2010/dshift` 停留在 v1.0.0；从旧包升级需先移除旧插件，再安装新包。

### 升级说明

- 从 npm 升级：先移除旧插件，再执行 `dsh plugin add @samuelchung2010/dsh-better-chat`。
- 从 GitHub 安装：`dsh plugin add github:SamuelChung2010/dsh-better-chat`。
- 升级后重启 DSH 或重载插件，浏览器端刷新一次；聊天历史、长期记忆、导入记录与知识库配置不受影响。

## v1.0.0 — 2026-12-12

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v1.0.0)

首个正式版：在语音输入、文档编辑与聊天导入的基础上，加入本地只读知识库。聊天历史、长期记忆、导入记录与模型偏好格式与 v0.4.0 保持一致，无需迁移。

### 新增

- **本地知识库**：输入框 `＋` 菜单新增「知识库」。可用系统原生目录选择器添加一个或多个本机文件夹，按会话启用；输入框显示当前会话的知识库标签，切换会话互不影响。支持添加、重命名、移除与启用/停用。
- **自动检索与回答依据**：提问时在已启用的文件夹中递归匹配文件名与正文，自动读取相关文件内容，作为当前问题的上下文交给模型；不需要每次手动上传。支持 PDF、PPTX、DOCX、TXT、MD / Markdown。
- **可核对来源**：回答下方显示 `知识库 · N 个文件`，展开后列出知识库名、相对路径、文件名，以及 PDF 页码 / PPTX 幻灯片编号；提示词也要求模型在正文中标注来源。
- **明确的空结果**：没有匹配资料或本次检索失败时，会明确告诉模型「未找到 / 未读取」并禁止编造；界面同样显示未找到提示。
- **真实只读保护**：目录扫描、真实路径校验与文件读取全部在 Host 端完成。根目录经 `realpath` 规范化，文件真实路径必须位于根内，拒绝 `..`、符号链接与目录链接逃逸；扫描跳过链接与隐藏/依赖目录，读取使用只读标志。知识库文件夹不会交给 Agent 工具，模型只收到命中片段。
- **本地优先与隐私**：检索、文本提取与片段选择在本机完成；整库不会上传，只有与当前问题匹配的少量片段随当前提问发送给模型。配置保存在 `$DSH_HOME/deepseek-chat/knowledge.json`。

### 实现说明

- 零新增外部依赖：DOCX / PPTX 复用现有 ZIP 读取器与 XML 文本提取；PDF 使用内置文本层解析（间接对象、对象流、页面树、FlateDecode、ToUnicode）；检索使用轻量词法评分，没有 Embedding 或向量数据库。
- 新增 Host 路由 `/api/deepseek-chat/knowledge`，仅 owner 可用；`bootstrap` 返回知识库目录，`stream` 在保存本轮消息前完成检索并持久化来源元数据。
- 新增测试覆盖：路径穿越 / 符号链接逃逸 / 不可变校验、知识库持久化与会话隔离、PDF/DOCX/PPTX 文本与页码/幻灯片、端到端提示块与空结果、客户端管理框与来源面板。

### 升级说明

- 聊天历史、长期记忆、导入记录与模型偏好格式未变；新增 `knowledge.json`，无需迁移。
- 升级后重启 DSH 或重载插件，浏览器端刷新一次；原有上传、Documents、语音输入与长期记忆功能不受影响。
- 知识库配置不上传云端；原始文件夹和文件不会被修改、删除或移动。

### 已知限制

- 第一版使用文件名与正文的轻量匹配；同义改写且没有关键词时可能检索不到。
- 扫描版 PDF、纯图片 PPT 与加密 PDF 没有可提取文本，会报告不可读；不提供 OCR。
- 单次提问最多解析 40 个候选文件，最多提供 3 个来源、约 9,000 字符；首次检索在缓存为空时可能较慢。
- PDF 文本层使用 FlateDecode / ASCIIHexDecode 与 ToUnicode；少见编码或缺少 ToUnicode 的特殊字体可能只读到部分文字。

## v0.4.0 Beta — 2026-12-10

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v0.4.0)

### 新增

- **语音输入**：Chat 输入框右侧新增麦克风按钮，点击录音、再次点击停止。浏览器用 MediaRecorder 采集并转为 16 kHz 单声道 PCM16 WAV，经 Host 代理调用 DeepSeek `/v1/tools/asr` 转写；结果插入草稿光标处，不覆盖已有文字、不自动发送。录音期间显示计时与取消，识别期间显示状态；切换会话或模式会中止任务并释放麦克风。
- **麦克风选择与电平**：设置 → 语音输入可检测并选择麦克风，录音横幅显示当前设备名与实时电平；录音结束后先做本地静音检测，选错设备或麦克风静音时直接提示，不再上传空录音。
- **API Key 与隐私**：语音识别只使用 `DEEPSEEK_CHAT_API_KEY` 或 `DEEPSEEK_API_KEY`，不接受 DSH 账号登录令牌；录音只在浏览器内存中处理，经 Host 转发给 DeepSeek ASR，不写入磁盘或聊天历史。
- **错误提示**：覆盖未配置 Key、麦克风权限被拒绝、无设备、设备被占用、超出 120 秒 / 8 MiB、余额不足、超时、网络失败和无语音内容等情况。

### 其他改进

- 发布包不再包含 README 演示 GIF 和 `docs/perf` 原始测试数据，只保留运行文件与用户文档；README 演示图改为仓库直链。

### 升级说明

- 聊天历史、长期记忆、导入记录与模型偏好格式未变，无需迁移。
- Host 新增仅 owner 可用的 `/api/deepseek-chat/asr` 路由；升级后重启 DSH 或重载插件，浏览器端刷新一次。
- 语音输入需要可用的 DeepSeek API Key；没有 Key 时仍可使用原有文字聊天、导入、记忆和文档功能。

### 已知限制

- 语音输入为单次非流式识别，最长 120 秒、最大 8 MiB；不支持边录边识别或本地模型。
- 可用麦克风取决于操作系统是否枚举该设备；如果耳机麦克风没有出现在 Windows/macOS 输入设备列表，DSH 也无法选择。
- 识别会产生 DeepSeek ASR 用量费用；网络、余额和服务可用性会影响结果。

## v0.3.0 — 2026-12-03

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v0.3.0)

### 新增

- **文档模式（Documents）**：输入框上方新增「文档编辑」开关，与联网搜索、深度思考并排。开启后，Chat 把需求交给带官方 Office 技能的 Agent 任务：创建和编辑 Word（.docx）、Excel（.xlsx）、PowerPoint（.pptx），并可生成 PDF；上传的 Word / Excel / PowerPoint / PDF 以只读副本参与修改，原文件保持不变。
- **共享文档工作区**：每段对话在共享的 Documents 工作区中拥有独立子目录；交付文件用 `present` 声明，聊天内直接显示文件卡片，可预览、打开与另存。同一对话的后续修改复用同一任务目录。
- **后台生成**：文档任务运行期间可以新建对话、切换历史会话或切回 Agent，任务在后台继续；返回时恢复实时输出与停止按钮，侧栏显示运行中与未读标记。
- **执行过程与交互**：文档卡片内嵌可折叠的真实执行轨迹（思考、加载技能、写入、运行命令、转换、检查、交付），不显示虚构进度；需要授权时直接在卡片内允许或拒绝，运行中还可以追加补充要求，切换会话或模式后状态保留。
- **输入框与菜单**：`＋`、联网搜索、深度思考、文档编辑统一为同高同圆角胶囊，开启为蓝色描边与浅蓝底、关闭为中性灰；Chat / Agent 模式菜单改用浏览器顶层浮层，不再被侧栏裁切，并随侧栏宽度自适应。

### 升级说明

- 聊天历史与长期记忆格式未变，无需迁移。
- 文档任务使用 DSH 自带的 Office 技能与工具，首次使用会加载 office 技能。
- Host 端改动（审批桥接、文档路由、执行事件）需要重启 DSH；浏览器端需刷新。
- 仍保持一次运行一个 Chat 生成：切换会话不会中断当前任务，但在另一个会话发送会提示等待。

### 已知限制

- PDF 不能直接编辑：需要改动 PDF 时先编辑源文档，再另存为 PDF。
- 文档任务共享同一个 Documents 工作区，隔离依靠任务提示约束，不是沙箱隔离。
- 授权请求经 DSH 原生审批流桥接到聊天卡片。

## v0.2.0-beta.4 — 2026-11-27

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v0.2.0-beta.4)

### 修复与优化

- **长会话输入性能**：`useChat` 改为基于 `useSyncExternalStore` 的选择器精确订阅，无变化的 store patch 不再广播；消息行、Markdown 与 Thread 增加稳定的 memo 边界，输入草稿不再触发历史消息重渲染。Windows 11 / Chrome 158 基准中，300 条会话输入 P95 从 22.2 ms 降到 8.2 ms，500 条从 32.0 ms 降到 16.6 ms，500 条密集 Markdown 从 118.3 ms 降到 14.5 ms；普通输入时历史消息与 Markdown 重渲染为 0，流式期间只更新当前消息。详见 [性能报告](docs/perf/long-chat-performance.md)。
- **公式渲染增强**：支持 `\boxed{}`、`\qquad`、顶层 `\\` 换行以及 `latex` / `math` / `tex` 围栏公式；流式中未闭合的括号或 TeX 围栏保持原文，闭合后再整体渲染，不再画出半截公式。公式字体栈调整为 KaTeX / Times New Roman / Cambria Math。

### 升级说明

- 聊天历史保持 v2 兼容，无需迁移；长期记忆文件格式未变。
- Host 端改动需要重启 DSH 或重载插件；浏览器端首次可能提示刷新。

## v0.2.0-beta.3 — 2026-11-23

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v0.2.0-beta.3)

### 修复

- **公式与 Markdown 渲染**：先保护代码块、行内代码与公式占位符，修复行内代码显示成 `code:...`、矩阵/`bmatrix` 布局错位、未支持或未闭合 LaTeX 只画出半截公式，以及流式公式完成后内容跳动的问题。未知环境整条回退为浅底等宽源码，不丢字、不报错。
- **模式切换时的文件选择器**：修复从 Agent 切回 Chat 时误弹系统文件选择器。上传改为“实时注册 input + 模式门禁”，切换期间加锁；隐藏 input 不再进入 Tab 顺序，拖拽、粘贴与导入上传共用同一道守卫。
- **Harness 原生控件**：`＋`、发送与停止按钮改用原生 16-unit 图形和 28/34px 正圆，补上 `corner-shape: round`，不再被主题的 `superellipse` 压成圆角矩形；`交给 Agent` 按钮调整为 40px 胶囊，与 Chat | Agent 切换器同高、同圆角并保持对齐，窄屏同步缩到 36px。
- **可观测性**：上传路径增加 `[upload]` 诊断日志与原生文件 input 点击栈，便于复现时定位触发来源。

### 升级说明

- 无数据格式变化；从 Beta 2 升级无需迁移。Host 端改动需要重载插件或重启 DSH。

## v0.2.0-beta.2 — 2026-11-21

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v0.2.0-beta.2)

### 修复

- **Windows 主面板对齐**：Chat 主内容区左上角改用框架同款 `--dsh-windows-content-radius`（16px）圆角，并按原生中间列的方式裁切内容、由侧栏底色填充缺口；Windows 下同时去掉 Chat 侧栏右边线，与原生 Windows 布局一致。
- **macOS 顶栏与侧栏**：`Chat | Agent` 切换器改为按当前模式的主内容列居中；Chat 打开时隐藏被遮住的原生侧栏开关；侧栏底色、分隔线与抽屉遮罩对齐原生。
- **macOS 拖拽区与可读性**：Chat 侧栏品牌行退出 `-webkit-app-region: drag`，盖在原生拖拽行上的控件仍可点击；对话框主按钮与开关改用原生强调色 token，深色模式不再白底白字；发送快捷键提示在 macOS 显示 Command + Enter。

### 升级说明

- 只包含界面修复，无数据格式变化；从 Beta 1 升级无需迁移。

## v0.2.0-beta.1 — 2026-11-20

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v0.2.0-beta.1)

### 新增

- **聊天记录导入**：读取 DeepSeek App / 网页版导出的官方 ZIP，在本机解析、预览并选择会话导入。消息、思考过程、搜索步骤、引用来源、分支版本与可恢复图片都会转换到 Chat 历史；重复导入不会产生重复会话，导入的会话可以搜索、管理并继续聊天。
- **长期记忆**：可选的跨会话记忆，支持自动记忆提取、按问题相关度检索、Memory Summary、Ask or Update、手动增删改、从 ChatGPT / Claude / Gemini 导入已有记忆，以及记忆总开关与隐私控制。记忆保存在本机 `memory.json`，与聊天记录分开。
- **原生界面收尾**：输入框、`＋` 菜单和模型座统一到 Harness 原生风格。`＋` 是贴近输入框、近乎等宽的大圆角浮层，左侧图标与名称、右侧简短说明；模型与推理等级合并在同一个双层菜单中；`＋` 与发送按钮保持圆形，联网搜索与深度思考仍是独立按钮。
- **导入后提取记忆**：导入完成页可选择部分导入会话分析长期记忆；默认不勾选、不调用模型，确认费用提示后才逐个分析，候选记忆先预览再合并。已分析的会话会标记并默认跳过，提取失败不影响已导入的聊天。

### 升级说明

- 聊天历史升级为 v2 节点树；旧 v1 历史在加载时自动迁移，迁移前保留 `state.json.v1-backup-*` 备份。
- 长期记忆使用独立的 `$DSH_HOME/deepseek-chat/memory.json`。

## v0.1.0-beta.1 — 2026-11-19

[GitHub Release](https://github.com/SamuelChung2010/dsh-better-chat/releases/tag/v0.1.0-beta.1)

首个公开 beta：DSH 中的原生 Chat 模式、独立历史与输入框、流式回答与停止、多轮上下文、模型选择、文件上传、Chat → Agent 交接，以及 Markdown / LaTeX / Mermaid 渲染。本版本面向早期试用，后续版本增加了导入、长期记忆和渲染/性能改进。

## 更早版本

所有历史版本、安装包与校验信息见 [GitHub Releases](https://github.com/SamuelChung2010/dsh-better-chat/releases)。
