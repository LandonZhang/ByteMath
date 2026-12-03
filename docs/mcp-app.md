# Equation.io in MCP Apps hosts

`show_graph` returns validated equations and share links with an MCP Apps UI
resource (`ui://equation/graph-v10.html`). The UI reuses the website's editor and
WebGL renderer. `encode_graph_url` and `decode_graph_url` remain data-only tools.
No API key, account, or OpenAI API calls are needed by the server.

The UI uses `@modelcontextprotocol/ext-apps` for initialization, tool results,
theme changes, fullscreen, external links, and model-context updates. Changes
to equations and sliders are sent through `ui/update-model-context`, throttled
by the editor's existing URL-save interval. This does not send a chat message
or trigger a model response. ChatGPT's optional widget state stores edited rows
for the matching original result. Graphs still have shareable URLs.

### 将当前图附到对话

当图表已加载时，点「附上当前图」。如果宿主声明支持图片上下文，ByteMath 会将刚绘制的画布合成为 PNG（便携式网络图形），同时保留坐标轴和标签。最长边为 1280 像素。上传的图像上下文包含截图时的表达式、滑块值、二维范围或三维相机和动画时间。随后在对话中提问，宿主可把图像和这些数据交给模型。

后续编辑仍会同步当前表达式。已选择的附件保留截图当时的状态。再次点击可附上新图，从宿主移除附件后，后续编辑不会重新附上旧图。

### 在浏览器中打开当前图

图表加载后，右上角提供紧凑的纯图标「在浏览器中打开」按钮。点击前会先同步当前编辑器中的公式和已回写的视角行，编码出最新的 `/g/<payload>` 链接，优先通过 MCP Apps 的 `ui/open-link` 交给宿主在外部浏览器打开；若宿主未声明 `openLinks` 或拒绝打开，则自动回退到新标签页或显示备用链接。

### 保存当前图为 PNG

点图表右下角的「保存图片」，即可把当前视角的画布、坐标轴和标签按画布原始像素尺寸导出为 `bytemath-graph.png`。ByteMath 通过 `ui/download-file` 交给宿主下载，保存位置由宿主的下载设置或保存对话框决定。若宿主不支持直接下载，卡片会提供独立网页链接。

### Agent 在出图前试画

本地开发服务提供 `render_graph_preview`。传入与 `show_graph` 相同的完整表达式列表，滑块和视角通过 `a = 2`、`view(...)` 或 `camera(...)` 行设置。后台 Chromium 运行同一个图表界面，返回 PNG 图片内容块及 `graph_snapshot`。发现无效表达式时先返回逐行错误。Agent 可看图、调整输入和重试，选定后只用一次 `show_graph` 打开交互图。

### 三维坐标

AI 可向 `show_graph` 和 `render_graph_preview` 提交 `axes3d(...)`，例如 `axes3d(x = -2..2, y = -2..2, z = -3..3, x_axis = -3..3, z_step = 1)`。省略的刻度间隔按各轴的屏幕投影自动调整，缩放和旋转时绘制范围保持固定。浅灰 xOy 平面默认显示，网格默认关闭。快照的 `coordinate_bounds` 记录三维坐标范围，`camera` 记录实际观察视角。

运行 `PORT=5173 pnpm web` 即可启用本地预览。开发服务使用 Playwright 安装的 Chromium 或本机 Google Chrome。预览不需要远端浏览器服务。生产构建目前不注册此工具。

Embedded graphs start with the equation editor collapsed. Host theme, color and
font variables style the controls, and host safe-area insets keep controls clear
of overlays. Reset appears when the equations differ from the confirmed tool
result and restores those original rows, the viewport, and the simulation
clock. Expand/Collapse is
available only when the host supports the destination mode, and follows the
mode the host actually grants. Escape requests a return to inline mode when
fullscreen, using the same capability checks.

Tool arguments render immediately on `ontoolinput`, before server validation
returns. `ontoolinputpartial` previews streamed equations, coalescing bursts
every 32 ms; unfinished expressions use the editor's normal error handling.
Matching tool results confirm the existing graph without resetting animations
or slider edits. Preview rows are not persisted or published to model context
until a successful tool result confirms them. Hosts that send only results
continue to work.

Following the official [Shadertoy example](https://github.com/modelcontextprotocol/ext-apps/tree/main/examples/shadertoy-server),
graphs pause rendering when off-screen or when the document is hidden. The
simulation clock also pauses, so animations resume without jumping ahead.
Teardown saves pending edits and stops render timers, tracing work, the worker,
and GPU resources.

The Worker reads the built `/mcp-app/` HTML through `ASSETS` and resolves its
asset URLs against the server origin. The page names no hashed bundle: hosts
keep the copy they were served (ChatGPT stores one with each conversation), so
it loads `/mcp-app/app.js` and `/mcp-app/app.css`, stable files that import
the current build's hashed entries and are revalidated on every load
(`mcpAppLoader` in vite.config.ts). A kept copy therefore runs the current
build rather than the one it was served with, or nothing once that build's
bundles are gone. Hashed assets allow cross-origin reads;
the website retains its existing CSP. The UI runs directly in the host's frame
and does not embed another website. Its resource CSP allows only our assets
and blob scripts for the background curve-tracing worker. It makes no API
requests. CSV files stored on the author's device are not transferred to chat.

Sandbox domain formats differ between hosts. We omit `ui.domain` so Claude
uses its default sandbox, and provide `openai/widgetDomain` for ChatGPT's
unique widget origin requirement using its supported compatibility alias.

## Known gaps

A central `app.onerror` handler is not implemented yet. Individual bridge calls
handle failures, but general SDK/transport error reporting remains a future
improvement.

## Local verification

`PORT=5173 pnpm web` 启动开发服务。Codex 的 MCP 地址可填
`http://localhost:5173/mcp`。开发服务会将内嵌图表的脚本和样式放入 MCP
资源。修改源码后，下一次读取资源会自动重新生成页面。宿主可能缓存已经打开的卡片，测试新代码时刷新连接并重新调用 `show_graph`。

内嵌图表先完成 MCP Apps 握手，再启动绘图编辑器。若浏览器的 WebGL 2（网页图形接口）不可用，卡片会显示错误及独立页面链接。

```sh
MCP_TEST_ORIGIN=http://localhost:5173 MCP_TEST_INLINE=1 node scripts/mcp-app-test.ts
pnpm test:prod   # builds, serves it with wrangler dev, runs scripts/mcp-app-test.ts and friends
pnpm exec vitest run worker/mcp.test.ts
pnpm typecheck
```

The browser test loads the production MCP resource in a separate-origin,
sandboxed iframe with CSP restrictions and exercises the bridge and graph UI.
It is a host simulation; verify integration with supported hosts separately.

Hosts can cache resources. Bump the UI resource URI for breaking UI contract
changes.

Reference: [MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview).
