# ByteMath 项目指南

## 协作要求与当前阶段

- 默认使用中文沟通、撰写文档和编写代码注释。用户明确指定其他语言时，按其要求执行。保留必要的英文专业名词，并在首次出现时用括号给出中文释义。代码标识符、路径和命令沿用原名。
- 当前阶段是代码调查和需求分析。应用代码、接口、构建及部署配置的改动留待后续实现任务。
- 本文记录 2026 年 12 月 2 日对本地 `main`（基线 `f6f7a5c`）的调查。后续改动前以相关源码、测试和目标 ChatGPT 客户端的实测为准。

## 项目目标

ByteMath 派生自开源绘图项目 Equation.io，面向 ChatGPT 中的数学学习、AI（人工智能）算法研究和数学概念展示。当前主线沿用 MIT（麻省理工学院）许可证，分发时保留上游版权与许可声明。[ByteMath 仓库](https://github.com/LandonZhang/ByteMath) · [上游仓库](https://github.com/aantthony/equation.io) · [许可证](LICENSE)

- AI 通过 MCP（模型上下文协议）提交数学表达式、绘图参数和视角，ChatGPT 在对话中展示可交互的图。
- 支持一元函数的二维图、二元函数的三维曲面，叠加切线、切平面、点和向量。数学推导主要由 AI 完成，应用负责校验、计算绘图所需的值并渲染。继续复用上游已有的符号与数值功能，避免重建 CAS（计算机代数系统）。
- 用户能在 ChatGPT 中增改表达式、平移、缩放、旋转三维视角，并把有意义的变化提供给 AI。目标体验类似 Notion 的独立编辑工作区，具体呈现和保存范围由宿主能力及后续产品需求决定。
- 导出当前视角下的图片，供用户保存到学习笔记。后续考虑运动轨迹、梯度下降、动态参数和数学动画。
- 使用 MCP Apps（模型上下文协议应用）连接交互界面与宿主。云端提供 MCP 服务、表达式校验及前端资源分发。浏览器负责交互、绘图和 GPU（图形处理器）渲染。

## 架构与入口

| 职责 | 入口与现有实现 |
| --- | --- |
| 数学语言与分析 | `lib/expr.ts` 和 `lib/lang/` 负责词法和语法分析，`lib/defs.ts` 解析定义及依赖，`lib/analysis.ts` 准备文档并汇总逐行分类、错误和渲染计划。网页与 MCP 服务共用这条链路。`worker/graph.ts` 只是对 `analyzeRows` 的导出。 |
| 数学对象与编译 | `lib/plot.ts`、`lib/math-object.ts` 负责分类及对象表示。`lib/geom.ts`、`lib/pga.ts` 等处理点、向量、平面和其他几何。`lib/compiler.ts` 生成 CPU（中央处理器）和 GPU 绘图计划，`lib/vm.ts` 与 `lib/glsl.ts` 分别提供数值执行和 GLSL（着色语言）生成能力。 |
| 编辑与渲染 | `web/index.html` 和 `web/mcp-app/index.html` 共用 `web/main.ts` 的编辑器与启动逻辑。`web/app-state.ts`、`web/session.ts` 管理共享状态、画布、面板和绘图时钟，`web/scene.ts` 组织每帧。`web/render2d.ts`、`web/render3d.ts` 使用 WebGL 2（浏览器图形接口），二维覆盖层绘制文字等信息。曲线和曲面可用隐式方程的零等值集表示，三维隐式曲面使用光线步进。 |
| 会话内嵌界面 | `web/mcp-app.ts` 使用 `@modelcontextprotocol/ext-apps` 实现宿主握手、工具参数预览、结果确认、模型上下文更新、主题、尺寸和全屏。离屏时暂停渲染与时钟，卸载时保存待同步的表达式并释放绘图资源。 |
| 云端与资源 | `worker/index.ts` 提供 `/mcp`、`/api/health`、`/g/*` 等路由。`worker/mcp.ts` 实现无状态 MCP Streamable HTTP（流式 HTTP 传输），当前使用 JSON-RPC（远程过程调用协议）请求和响应。`worker/mcp-app.ts` 提供 `ui://equation/graph-v2.html` 及 CSP（内容安全策略）元数据。`wrangler.jsonc`、`vite.config.ts` 配置 Cloudflare Workers（边缘运行环境）和 Vite（构建工具），通过 `ASSETS` 分发前端。 |
| 链接与发现 | `lib/link.ts` 编解码 `/g/<payload>` 及历史 `/#…` 链接。表达式行直接编码在链接里，持链接者可以读出。`server.json`、`worker/catalog.ts`、`worker/discovery.ts` 和 `plugin/` 提供 MCP 注册、发现与 ChatGPT 插件元数据。 |

现有渲染会话绑定页面中的画布、编辑器元素和共享状态。复用时优先沿用当前页面入口和 `web/mcp-app.ts` 的 `GraphEditor` 连接接口。

详细语法、现成示例、数学对象和宿主集成都有仓库内参考资料。上游集成文档存在滞后。当前嵌入编辑器默认展开，`#app-open` 链接在界面上隐藏，链接仍会通过工具结果或上下文提供给模型。相关行为以 `web/main.ts`、`web/mcp-app/style.css` 及 `scripts/mcp-app-test.ts` 为准。[表达式语法](web/public/llms.txt) · [示例](web/examples.ts) · [数学对象](docs/math-objects.md) · [MCP Apps 集成](docs/mcp-app.md)

## 可复用能力与实现缺口

### AI 绘图与数学对象

- 直接复用 `show_graph`、`encode_graph_url` 和 `decode_graph_url`。`show_graph` 绑定绘图界面，`encode_graph_url` 校验并生成链接，`decode_graph_url` 将链接解码成表达式行。前两个工具接收完整的 `equations: string[]`，每个元素一行，并返回 `rows` 对应的逐行结果、`valid` 和 `share_url`。编辑已有图时提交完整行列表，保留相关定义和未编辑的行。
- 现有语法可以表达二维曲线 `y = f(x)`、三维曲面 `z = f(x,y)`、点 `(1, 2)` 或 `(1, 2, 3)`、箭头 `vector(A, B)`。切线可提交 AI 推导的 `y = 2x - 1`，同样可用上游导数语法在滑块改变时更新。切平面可以提交 `z = 2x - 1` 或 `plane((1, 0, 1), (-2, 0, 1))`，例如叠加在 `z = x^2 + y^2` 上。
- 现有工具通过表达式行接收视角和参数。用 `a = 2` 等定义设置滑块初值，用 `view(x = -4..4, y = -3..5)` 设置二维范围，用 `camera(-0.8, 0.5, 12, (0, 0, 2))` 设置三维视角。相机参数依次是绕转角、俯仰角、距离、可选目标点，角度以弧度计。如果后续需要独立的结构化参数，在工具层转换成原生行并复用原有校验，将最终表达式行作为统一的图表状态。
- 浏览器可先绘制工具参数的流式预览，收到结果后才允许同步该图的编辑。保留逐行错误和分享链接，方便用户修正表达式，也为没有嵌入界面的客户端提供打开方式。服务端的表达式校验可验证语法与编译计划，实际像素还取决于客户端渲染。

### 工作区与状态同步

- 编辑器已经支持增改表达式、滑块、撤销和重做。二维可平移和缩放，三维可旋转和缩放。初步工作区可沿用嵌入视图和现成的 `requestDisplayMode`，由宿主决定是否允许切到 `fullscreen`（全屏）。ChatGPT 官方的全屏视图保留消息输入框，可在绘图时继续对话。[ChatGPT 界面指南](https://developers.openai.com/plugins/concepts/ui-guidelines)
- `web/main.ts` 的 `saveUrl` 合并高频变化，嵌入时把表达式行交给 `web/mcp-app.ts`。后者通过 `ui/update-model-context` 同步 `{equations, share_url}`，供后续对话参考，这个操作本身不会发送聊天消息或触发模型回复。ChatGPT 可选的 `window.openai.setWidgetState` 为单个组件实例保存编辑后的行，并按原始工具结果匹配恢复。[MCP Apps 概览](https://modelcontextprotocol.io/extensions/apps/overview) · [ChatGPT 状态管理](https://developers.openai.com/plugins/build/chatgpt-ui#manage-state)
- `web/scene.ts` 目前只回写现有、有效且未锁定的 `view(...)` 或 `camera(...)` 行。缺少这类行时，缩放或旋转只改变运行中的视图，单靠分享链接或模型上下文无法恢复该手势后的视角。后续先验证为图提供显式视角行的做法。若默认图也要保存任意视角，可扩展现有视角回写或在发布时生成视角快照，并检查多面板、锁定视角和二维宽高比变化的语义。
- `show_graph` 的输入契约是提交一张完整图。收到不同的图时，当前编辑器替换文档并重置撤销历史、视角及绘图时钟。模型后续改图时应读取最新行，保留用户改动。宿主是否复用原绘图组件、编辑后如何接续和避免覆盖更新，需要在真实 ChatGPT 中验证。
- 当前服务无数据库、图表 ID（标识符）或跨会话工作区。若产品要求长期保存、跨会话或跨设备打开图表，再设计 ByteMath 自有的图表存储、账户访问权限与版本控制。[ChatGPT 状态管理](https://developers.openai.com/plugins/build/chatgpt-ui#manage-state)

### 图片导出

- 直接复用 `web/capture.ts`、`lib/capture.ts` 的截图能力。现有实现先重绘一帧，再合成 WebGL 图像与二维覆盖层，导出保留标签的 PNG（便携式网络图形）。独立网页支持下载、剪贴板复制及短视频录制。嵌入页面没有挂载截图入口。MCP 工具当前只返回文本及结构化数据，分享页使用站点通用预览图，`server.json` 的 PNG 预览描述已与实现不符。
- 需要给嵌入界面增加导出操作，复用浏览器端的截图合成。先在目标 ChatGPT 客户端验证直接下载和剪贴板权限。若受宿主沙箱限制，可验证显式调用 ChatGPT 提供的 `window.openai.uploadFile`、`window.openai.getFileDownloadUrl`，或提供打开同一图的独立网页入口。选择独立网页时，链接需带上最新视角，且应检查不同窗口比例对二维图幅的影响。[ChatGPT 文件接口](https://developers.openai.com/plugins/reference#file-apis)

### 后续扩展

- `t`、滑块、`trail(...)` 和二维、三维参数曲线已提供动态参数和运动轨迹的基础。`lib/state.ts`、`lib/ode.ts`、`web/session.ts` 提供 ODE（常微分方程）与仿真时钟能力。动画的播放、暂停、逐步查看和嵌入导出体验按后续需求完善。
- 梯度下降可先将 AI 给出的迭代点和目标函数转成点、折线、曲面等已有对象，并复用滑块展示步数。`lib/seq.ts` 和 `lib/vector-calculus.ts` 分别有递推与向量微积分能力。专门的梯度下降演示流程及参数控件仍待设计。

## 实现顺序与验证

1. 先用现有 `show_graph` 契约验证二维切线、三维切平面、点和向量、滑块及初始视角。随后补齐明确要求的视角同步和 PNG 导出。优先调整工具契约或嵌入连接层，沿用共享数学分析与渲染链路。
2. 验证 ChatGPT 对话内嵌、全屏、模型跟进、组件重新载入、手势和导出。连接方式以目标账户和工作区为准。官方支持公开 HTTPS（加密超文本传输协议）端点或 Secure MCP Tunnel（安全 MCP 隧道）测试。工具和资源定义变动后，刷新 ChatGPT 中的连接。[ChatGPT 连接与测试](https://developers.openai.com/plugins/deploy/connect-chatgpt)
3. 将上游的名称、域名、插件及注册描述、站点和 MCP 资源元数据、Cloudflare 配置和域名验证文件作为部署前核对项。仓库现有配置仍指向 Equation.io。`vite.config.ts` 提供路径稳定的 `/mcp-app/app.js`、`/mcp-app/app.css` 以适配宿主缓存，破坏性界面契约变化需更新 `ui://` 资源版本。按官方文档核对 ChatGPT 由 MCP 端点生成的组件来源及现有域名元数据，避免把 `openai/widgetDomain` 当作固定的沙箱地址。[ChatGPT 组件来源迁移指南](https://developers.openai.com/plugins/guides/widget-origin-migration)
4. 根据宿主实测判断是否需要独立网页入口和长期工作区，再推进轨迹、梯度下降和动画交互。建议验收目标包括编辑后的数学行可供 AI 跟进、视角可恢复、导出图片包含当前图像及坐标标签。

### 本地命令与调查结果

- 运行环境为 Node.js 24 或更高版本，仓库指定 `pnpm@12.18.0`。`pnpm web` 启动本地站点与 Worker，`pnpm web:build` 生成 `dist-web/`，`pnpm typecheck` 检查类型。
- `pnpm exec vitest run` 覆盖数学、链接和 Worker 接口。本次 99 个测试文件通过，共 3,003 项通过、1 项跳过。另直接用 `analyzeRows` 验证了二维切线与向量、三维曲面与切平面、点与相机、运动轨迹，并校验了对应表达式行的链接往返。
- `pnpm test:prod` 构建并通过本地 Wrangler（Cloudflare 开发工具）运行 CSP、网页嵌入及 MCP Apps 浏览器测试，后者以受限的跨来源 `iframe`（内嵌框架）模拟宿主。本次未运行该浏览器套件，也未连接真实 ChatGPT。
