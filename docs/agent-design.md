# 设计说明：聊天控制 pi agent，虚拟桌面实时展示

> 本文写于 CapyDesk 用 pi 运行 agent 的时期。现在 agent 运行在 CapyDesk 自己的 CapySpark 上，pi 已删除；文中 pi 进程、`agent/` 扩展和标题前缀通道的部分，对应的实现见 [agent-runtime-design.md](agent-runtime-design.md)。

本文说明 CapyDesk 中 agent 功能的设计，以及当前实现的样子。使用方法见 [README](../README.md)。

## 目标

- **通用智能体**：agent 可以完成这台电脑上的各种任务，不限于写代码。它可以用终端，也可以操作图形界面。
- **看得见**：agent 的每一步都发生在用户正在看的虚拟桌面上。没有在后台悄悄执行的操作。
- **控得住**：用户可以随时插话、停止、接管桌面；有风险的操作按审批模式处理。
- **自用**：一个项目对应一个用户、一个桌面、一个 agent。配置和会话都保存在项目的 `.capydesk/` 目录里。

## 架构

```
浏览器
├─ 聊天面板 ─────── WS /agent ─────────┐
└─ 桌面 (noVNC) ─── WS /websockify ──┐ │
                                     ▼ ▼
server.ts ─┬─ AgentBridge ⇄ pi --mode rpc        (子进程，stdin/stdout 上的 JSONL)
           │                 └─ agent/extension.ts（用 -e 加载）
           │                      ├─ bash → tmux「Agent 终端」窗口
           │                      ├─ 截图/点击/输入 → ImageMagick / xdotool
           │                      └─ 审批 → ctx.ui.select → 聊天中的审批卡片
           └─ VNC 代理 ⇄ x11vnc
                                  ▼
               虚拟桌面 DISPLAY=:99（Xvfb + Xfce，CPU 渲染）
```

### 为什么让 pi 作为子进程运行（RPC 模式）

- **隔离**：agent 卡死或崩溃不会影响网页服务。以后可以改为以专用用户的身份运行，或者放进容器。
- **协议现成**：发任务、插话、排队、停止、新建会话、切换模型，都有对应的 RPC 命令。扩展弹出的对话框（`select` / `confirm`）也能通过 RPC 转发到浏览器，审批就是靠它实现的。
- pi 自带的 `RpcClient` 不能回复扩展发来的对话框，所以 `lib/agent/pi-process.ts` 自己实现了一个精简的 JSONL 客户端。它只按 LF 分行，因为 JSON 字符串里可能包含 U+2028/2029。

### AgentBridge（`lib/agent/bridge.ts`）

- 启动 pi 之前，先确保虚拟桌面已经运行，并把 pi 的 `DISPLAY` 指向这个桌面。
- 用 `--continue` 接着上一次的会话。出错重启后，用 `--session <file>` 回到原来的会话。
- 用 pi 的事件维护一份聊天记录。浏览器端使用同一个 reducer（`lib/agent/transcript.ts`），所以中途打开的标签页也能先拿到完整快照，再接着接收实时事件。
- 状态会同步给所有打开的标签页：运行状态、模型、审批模式、排队中的消息、待回答的对话框、审批结果、接管状态。

## 让每一步都看得见

| 工具 | 桌面上看到的 | 实现 |
|---|---|---|
| `bash` | 「Agent 终端」窗口里依次出现命令和输出 | 替换 pi 的 `BashOperations`：任务通过文件和 FIFO 交给 tmux 窗格里的 `terminal-runner.sh` 执行；输出用 `tee` 同时显示在窗口里和写入文件，扩展从文件里读出来回传给模型。停止和超时都通过向窗格发送 Ctrl+C 实现 |
| `read` / `write` / `edit` | 终端里出现 `[read]`、`[write]`、`[edit]` 行，编辑操作附带彩色 diff | 在 `tool_result` 钩子里输出 |
| `screenshot` | （在聊天中显示截图） | 用 ImageMagick 的 `import` 截屏，缩放后转成 JPEG |
| `click`、`type_text`、`press_keys`、`scroll`、`drag`、`move_mouse` | 鼠标和键盘真的在动；网页在目标位置画出波纹，并显示一行说明 | 通过 xdotool 操作；网页上的提示层由工具参数生成 |
| `open_app` | 应用窗口出现在桌面上 | 以独立进程启动，日志写到 `.capydesk/logs/apps.log` |
| `browser_*`（打开、读取、点击、输入网页等） | agent 自己的 Chrome 窗口里网页在变化；真实的鼠标键盘不动 | 通过 Chrome DevTools Protocol（CDP）驱动：网页读成文字，按元素编号（如 `[e12]`）操作；没有桌面的 agent 用无窗口的浏览器。见 [capyspark.md](capyspark.md) 的 Browser tools |

**坐标**：截图会缩放到 1280×800 以内。模型给出的是截图上的坐标，工具执行时换算回桌面的实际像素。网页上的提示层用同一个函数（`lib/agent/coords.ts`）把位置画到 noVNC 画布上。

**为什么不用 `xdotool mousemove --sync`**：鼠标已经在目标位置时，这个参数会让命令一直卡住。

## 交互控制

- **插话**（steer）：当前这一步执行完后，agent 就会看到这条消息。**排队**（follow-up）：等当前任务全部完成后再处理。**停止**：立即中止当前任务。
- **接管**：中止 agent，桌面变为可操作，四周显示琥珀色边框。**交还**：自动发一条消息，让 agent 先截图确认当前状态，再继续之前的任务。
- agent 运行时，桌面只能看、不能操作，防止用户的鼠标键盘和 agent 的操作冲突。agent 空闲时，用户可以直接操作桌面。

## 审批模式

在聊天顶部切换，保存在 `.capydesk/agent.json`。扩展在每次调用工具前都会重新读取这个文件，所以切换后立即生效。

| 模式 | 需要审批的工具 | 处理方式 |
|---|---|---|
| 我来审批（`user`，默认） | bash、write、edit、open_app、click、type_text、press_keys、drag，浏览器的打开网页、点击、输入、选择和按键，以及其他扩展或 MCP 提供的工具 | 聊天里弹出审批卡片：允许 / 本次会话都允许此类操作 / 拒绝 |
| 智能体自审（`agent`） | bash、write、edit、open_app、type_text，浏览器的打开网页、点击、输入、选择和按键，以及其他扩展或 MCP 提供的工具 | 用当前模型进行一次审查，结合用户最近的请求，输出 `{"decision","reason"}`。操作太长、一次审不完时（比如写一个大文件）分段审查，每段都完整地审，全部通过才放行。如果审查本身失败，转为询问用户 |
| 完全放行（`auto`） | — | 不做任何审查 |

- 只读工具（read、ls、grep、find、screenshot、wait、scroll、move_mouse，以及 browser_snapshot、browser_scroll、browser_screenshot、browser_tabs）在任何模式下都不需要审批。
- 自审模式下不审查桌面点击：只有坐标、看不到屏幕，审查无法判断。浏览器的点击不同：审批前会先查出元素编号对应的是什么（例如 `button "Place order"`），审批卡片和审查都能看到，所以浏览器点击也要审查。
- 被拒绝的调用会返回原因给模型，并提示它换一种做法或询问用户。
- 每个审批结果都会作为自定义条目（`capydesk-review`）写进 pi 会话，显示为工具卡片上的标签，重新打开会话后依然可见。

## 通信协议（`/agent`）

见 `lib/agent/protocol.ts`。

- **浏览器 → 服务器**：
  - `prompt`（可带图片和 `steer` / `followUp`）
  - `abort`、`restart`、`new_session`
  - `set_model`、`set_approval_mode`、`set_api_key`
  - `ui_response`
  - `take_over`、`hand_back`
- **服务器 → 浏览器**：
  - `snapshot`：当前状态和有界的最新消息窗口（约 40 条 / 1 MiB 文本，保留完整工具调用组）
  - `load_history` / `history_page`：按会话 epoch 和游标定向读取更早的一页，不覆盖实时状态。图片通过同源 URL 按需读取；浏览器只保留一个历史页。pi 本身仍持有完整会话条目，因此总内存并非硬上限。
  - `event`：pi 的原始事件
  - `meta`：部分状态更新
  - `error`
- 服务器会检查 Origin（同源，或在 `CAPYDESK_ALLOWED_ORIGINS` 中），并校验收到的每条消息的结构。
- 同源请求还要求 Host 是 localhost、IP 地址，或在 `CAPYDESK_ALLOWED_HOSTS` 中，用来防止 DNS 重绑定（恶意网站把自己的域名解析到 127.0.0.1，冒充同源）。

## 数据存放位置

| 路径 | 内容 |
|---|---|
| `.capydesk/agent.json` | 审批模式、选择的模型 |
| `.capydesk/pi/auth.json` | 在网页上保存的 API Key（权限 600） |
| `.capydesk/pi/sessions/` | pi 的会话记录（JSONL，包含截图） |
| `.capydesk/agent-terminal/` | Agent 终端的任务文件和 FIFO |
| `.capydesk/logs/` | 桌面进程和 `open_app` 启动的应用的日志 |

整个 `.capydesk/` 目录已加入 `.gitignore`。

## 安全

- agent 拥有启动服务的那个系统用户的全部权限。网页或文件里的内容可能试图操控 agent（提示词注入）。审批模式能降低风险，但不能替代隔离。涉及敏感数据时，请用专用用户运行，或者放进容器或虚拟机。
- 服务默认只监听 127.0.0.1。需要远程访问时，推荐用 SSH 隧道。
- API Key 只保存在服务器上，网页无法读回。以 `!` 开头的值会被拒绝，因为 pi 会把这种值当作命令执行。

## 已知限制和后续计划

- Ubuntu 24.04 自带的 Firefox / Chromium 是 snap 包，在容器里通常无法运行。需要浏览器时，请另外安装 deb 版本：`scripts/install-ubuntu-deps.sh --chrome` 从 Google 的 APT 源安装 Chrome（仅 amd64），agent 的浏览器工具（`browser_*`，基于 CDP）就用它；桌面上的 Firefox 可以用 Mozilla 官方 APT 源的 deb 版本。
- 浏览器工具不能上传文件；JavaScript 弹窗自动处理（提示框接受，确认框取消）；跨站的 iframe 里的内容读不到。
- 每个项目只有一个桌面和一个 agent，也还没有历史会话列表（目前只支持新建对话和自动接着上次的会话）。
- 截图会保存在会话文件里，长时间的会话文件会变大。以后可以只在上下文中保留最近几张截图。
- 后续可以做：操作录像和回放、文件编辑时在桌面上用编辑器打开并定位到对应行、多会话和多桌面。
