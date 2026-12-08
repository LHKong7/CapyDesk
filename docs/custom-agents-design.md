# 设计说明：自定义多 Agent

> 本文写于 CapyDesk 用 pi 运行 agent 的时期。现在 agent 运行在 CapyDesk 自己的 CapySpark 上，pi 已删除；文中 pi 进程、`agent/` 扩展和标题前缀通道的部分，对应的实现见 [agent-runtime-design.md](agent-runtime-design.md)。

本文设计第一项功能：**用户按自己的需求创建多个 agent**，每个 agent 有自己的指令、模型、技能（Skills）、工具和会话，可以同时运行。尚未实现。

第二项功能 **Agent Team（群组）**单独设计（多个 agent 在一个群组里共享内容），见 [agent-team-design.md](agent-team-design.md)。它建立在本文的多实例基础之上。那份文档还设计了**工作区管理**，已经代替了本文配置里的“工作目录”（`cwd`）：以前设置过的 `cwd` 在服务器启动时变成关联工作区。

现有单 agent 的设计见 [agent-design.md](agent-design.md)。

## 目标

- 用户可以在网页上新建、编辑、复制、删除 agent。
- 每个 agent 可以单独设置：名称和头像、指令（追加到系统提示词，或完全替换系统提示词）、模型和思考级别、技能、可用工具、审批模式、工作目录、使用哪个桌面。
- 有一个**技能库**：在网页上新建、编辑、上传技能，再按 agent 勾选使用。
- 多个 agent 可以同时运行，各自有独立的会话历史；每个 agent 都能单独插话、停止、接管。
- 新 agent 默认共用一个桌面，桌面画面上**标出每个 agent 正在做什么、在操作哪个窗口**。
- 以 2 GiB 内存的机器为基准，能同时运行的 agent 数和独占桌面数**按机器内存自动扩展**。
- 现有的 agent 成为“默认 agent”，数据和行为都不变，不需要迁移。

**暂不做**：在网页上上传或编辑扩展代码（见“安全”一节）；从 git 仓库或网址导入技能；按 agent 配置 MCP 服务器；agent 之间互相通信（属于 Agent Team）。

## 现状：哪些地方默认“只有一个”

| 单例点 | 位置 | 改法 |
|---|---|---|
| 一个 `AgentBridge` | `server.ts` 里 `new AgentBridge()` | 每个 agent 一个实例，由注册表管理 |
| 会话选择 | `bridge.ts` 用 `--continue` | 每个 agent 一个 `--session-dir`，`--continue` 只接自己的会话 |
| 审批模式和模型 | `.capydesk/agent.json` 全局一份 | 每个 agent 一个配置文件 |
| Agent 终端 | `agent/terminal.ts`：tmux socket `capydesk-agent`、目录 `agent-terminal/` 写死 | 按 agent id 区分 |
| 一个桌面 | `lib/desktop/manager.ts` 每个 state 目录一个 `desktop.json` | 桌面池 + 共享桌面上的操作租约 |
| VNC 代理 | `vnc-proxy.ts` 的 `getVncTarget()` 只看默认桌面 | 增加 `desktop` 参数 |
| 协议 | `protocol.ts` 的消息不带 agent 标识 | 加 `agentId` |
| UI | `workspace.tsx` 一个 `useAgent()`、一个 `ChatPanel` | 加 agent 列表，聊天面板按 agent 切换 |

## Agent 的定义

每个 agent 是一份配置，加上一个按需启动的 pi 进程和它的会话历史。

```ts
interface AgentProfile {
  id: string;                 // [a-z0-9-]{1,40}；"main" 是默认 agent
  name: string;
  description?: string;
  avatar: { emoji?: string; color: string };
  instructions: {
    mode: "append" | "replace"; // 追加到系统提示词，或替换 pi 的基础系统提示词
    text: string;               // 启动 pi 前写成 instructions.md 交给 pi
  };
  model?: { provider: string; id: string };
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  tools: { preset: "full" | "terminal" | "readonly" } | { custom: string[] };
  skills: string[];           // 技能库中的技能名
  installedSkills: boolean;   // 是否也加载本机已安装的技能（~/.agents/skills 等）
  contextFiles: boolean;      // 是否读取工作目录中的 AGENTS.md / CLAUDE.md
  approvalMode: ApprovalMode;
  cwd?: string;               // 默认是 CAPYDESK_AGENT_CWD 或用户主目录
  desktop: { mode: "shared" | "dedicated" | "none"; desktopId?: string };
}
```

保存在 `.capydesk/agents/<id>/agent.json` 的 `profile` 字段里（阶段 1a 已实现，见 `lib/agent/profile-store.ts`）。`approvalMode` 和 `model` 仍在顶层，和现有 `AgentSettings` 的格式一致，所以 `agent/approval.ts` 读审批模式的方式不用改。默认 agent 继续使用 `.capydesk/agent.json`，只是多了 `profile` 字段；没有时按当前行为补默认值。指令正文也存在 `profile` 里，`instructions.md` 只是启动 pi 前生成的文件。配置的类型、校验和模板在浏览器和服务器共用的 `lib/agent/agent-config.ts` 中。

### 配置怎样变成 pi 的启动参数

pi 的参数已经覆盖了大部分需要，只需要一个纯函数 `buildPiArgs(profile, paths)` 把配置转成参数（方便写单元测试）：

| 配置项 | pi 参数 / 环境变量 | 说明 |
|---|---|---|
| 指令（追加） | `--append-system-prompt .capydesk/agents/<id>/instructions.md` | 追加在 pi 的系统提示词之后。默认方式 |
| 指令（替换） | `--system-prompt .capydesk/agents/<id>/instructions.md` | 替换 pi 的基础系统提示词，见下面的“替换系统提示词” |
| 模型、思考级别 | `--model provider/id`、`--thinking <level>` | 运行中切换模型仍用现有的 `set_model` RPC |
| 技能 | `--no-skills`，再对每个勾选的技能加 `--skill .capydesk/skills/<name>` | `--no-skills` 关掉自动发现（包括共享 agent 目录里的 `skills/`），只加载勾选的。勾选“本机已安装的技能”时不加 `--no-skills` |
| 工具 | `--tools <列表>` | 见下面的工具预设 |
| 上下文文件 | 关闭时加 `--no-context-files` | |
| 会话 | `--session-dir .capydesk/agents/<id>/sessions` + `--continue` | 默认 agent 不加 `--session-dir`，保持原位置 |
| 审批 | `CAPYDESK_AGENT_SETTINGS=.capydesk/agents/<id>/agent.json` | 扩展每次调用工具前都会重读，改了立即生效 |
| 终端 | `CAPYDESK_AGENT_ID=<id>` | 决定 tmux socket、任务目录、窗口标题 |
| 桌面 | `DISPLAY=:<n>`；无桌面时设 `CAPYDESK_AGENT_DESKTOP=none` | 无桌面时扩展不注册图形工具，也不注入桌面说明 |
| 凭据、自定义模型 | `PI_CODING_AGENT_DIR=.capydesk/pi`（不变） | `auth.json`、`models.json` 所有 agent 共用 |

### 替换系统提示词

pi 的系统提示词由几部分拼成：基础指令，加上工具说明、技能列表、上下文文件（AGENTS.md）、扩展注入的段落和追加文本。`--system-prompt` 替换的是**基础指令**这一部分（pi 的 `customPrompt`）。替换后：

- **仍然保留**：
  - 工具定义：作为工具参数单独发给模型，不在提示词正文里；
  - CapyDesk 注入的桌面说明（`capydesk_desktop` 段落）：里面有截图坐标的换算方式和“需要密码时停下来问用户”的规则，去掉后点击会点错位置，所以有桌面的 agent 始终保留；
  - 审批：在工具调用钩子里执行，和提示词无关。
- **被替换**：pi 默认的工作方式说明，比如怎样使用工具、怎样回答。

设置面板里选择“替换”时显示一条提示，说明 agent 会失去 pi 默认的工作方式说明，需要用户自己在提示词里写清楚。pi 在替换后是否还会拼上工具说明、技能列表和扩展段落，需要先验证（见“需要先验证”）。

**修改什么时候生效**：

- 审批模式：下一次工具调用就生效。
- 模型：立即生效（RPC）。
- 指令、技能、工具、上下文文件、工作目录、桌面：都是启动参数，需要重启 pi。agent 空闲时，保存后立即用 `--session <当前会话>` 重启，对话不受影响；agent 正在运行时，界面显示“待生效”，等这一轮结束后再重启。

### 工具预设

| 预设 | 工具 | 适合 |
|---|---|---|
| `full`（完整） | pi 的默认工具（`read, bash, edit, write`）+ 全部桌面工具 | 通用桌面助手。和默认 agent 现在的工具相同；默认 agent 不加 `--tools`，行为不变 |
| `terminal`（终端） | `read, bash, edit, write` | 写代码、处理文件，不操作图形界面 |
| `readonly`（只读） | `read, grep, find, ls, screenshot` | 只看不改的顾问 |
| 自定义 | 从可用工具列表中勾选（包括 pi 默认不启用的 `grep`、`find`、`ls`） | |

可用工具列表在 pi 启动后通过 RPC 获取，包括 CapyDesk 扩展注册的桌面工具和 MCP 工具。审批规则不变：`agent/approval.ts` 里的只读工具清单照旧，工具预设只决定 agent **有没有**某个工具，审批决定**能不能执行**某次调用。

### 新建时的模板

新建 agent 时可以从模板开始，模板只是预先填好的 `AgentProfile`，内置在代码里：

| 模板 | 工具 | 桌面 | 指令要点 |
|---|---|---|---|
| 通用桌面助手 | full | 共享 | 当前默认 agent 的行为 |
| 网页研究员 | full | 共享 | 用浏览器查资料，给出来源链接 |
| 开发者 | terminal | 无 | 在工作目录中写代码、跑测试 |
| 只读顾问 | readonly | 共享 | 只分析和回答，不修改任何东西 |
| 空白 | full | 共享 | — |

所有新 agent 默认使用共享桌面。机器内存允许时（见“内存与并发”），可以在设置里改成独占桌面。

## 技能库

技能遵循 pi 实现的 Agent Skills 规范：一个目录，包含 `SKILL.md`（带 `name`、`description` frontmatter），可以附带 `scripts/`、`references/`、`assets/`。pi 启动时只把技能的名称和描述放进系统提示词，需要时模型再读完整内容。

- **存放位置**：`.capydesk/skills/<name>/`。不放在共享的 `.capydesk/pi/skills/`，因为那里的技能会被每个 agent 自动加载。
- **在网页上**：
  - 列出所有技能，显示描述和哪些 agent 在用；
  - 新建、编辑：名称、描述、正文（Markdown 编辑器）；
  - 上传：一个 `.zip`（包含一个技能目录），或者单独一个 `SKILL.md`。这是唯一的导入方式，不支持从 git 仓库或网址导入；
  - 删除：如果还有 agent 在用，先提示。
- **校验**：
  - 名称只能用小写字母、数字和连字符，最多 64 个字符；描述必填，最多 1024 个字符（规范的要求）。名称同时也是目录名，这条规则也防止了路径穿越。
  - 解压 zip 时拒绝绝对路径、`..`、符号链接，并限制总大小和文件数。
- **生效**：修改技能后，使用它的空闲 agent 会自动重启以重新加载（和修改配置一样）。
- 用户也可以在聊天里输入 `/skill:<name>` 强制使用某个技能（pi 原生支持）。

### 技能和审批

技能可以让 agent 运行附带的脚本，但这些脚本只能通过 `bash` 运行，照常经过审批。规范里的 `allowed-tools`（实验性的“预先批准工具”）**不会绕过** CapyDesk 的审批：审批在 CapyDesk 扩展的工具调用钩子里进行，需要验证 pi 不会因为这个字段跳过钩子（见“需要先验证”）。

## 多实例运行

### AgentBridge 与 AgentRegistry

- `AgentBridge` 保留原名，改为每个 agent 一个实例。构造时传入 agent 的配置（`profile`），由 `agentPaths` 算出它的文件位置，用 `buildPiArgs` 生成启动参数；其余逻辑（事件、审批对话框、历史、接管）不变。（已在阶段 0 完成。）
- 新文件 `lib/agent/registry.ts` 负责：
  - 读取 `.capydesk/agents/*/agent.json`，创建、复制、删除 agent；
  - **按需启动**：沿用现有的 `ensureStarted()`，收到第一条消息时才启动 pi；
  - **空闲回收**：空闲一段时间后停止 pi 进程（会话文件保留，下次用 `--session` 恢复），因为 pi 会把整个会话保留在内存里；
  - **启动前检查内存**：同时运行的 agent 数按机器内存决定，见“内存与并发”。
- 删除 agent 时，会话历史移到 `.capydesk/trash/` 而不是直接删除。

### 桌面

agent 使用桌面有三种方式：

| 方式 | 说明 | 代价 |
|---|---|---|
| `shared`（共享） | **新 agent 的默认方式**。多个 agent 共用一个桌面，图形操作轮流进行 | 图形操作不能并行 |
| `dedicated`（独占） | agent 有自己的桌面。只在内存足够时可选 | 每个桌面一套 Xvfb、桌面会话和其中运行的应用。额外的桌面默认用 Openbox、1280×800 |
| `none`（无桌面） | 只用终端和文件 | 没有截图和点击工具；命令输出只在聊天的工具卡片里显示 |

**桌面池**（`lib/desktop/pool.ts`，阶段 3 已实现）：独占桌面的目录是 `.capydesk/desktops/<agent id>/`，display 从 `:100` 起找空闲的（跳过有 X 锁或 socket 的，以及其他独占桌面记下的），重启时优先用上次的；一次只启动一个，避免两个 agent 抢同一个 display。默认会话是 Openbox（装了的话）、1280×800，可用 `CAPYDESK_DEDICATED_SESSION`、`CAPYDESK_DEDICATED_RESOLUTION` 修改。默认桌面继续使用 `.capydesk/desktop.json` 和 `:99`。独占桌面的数量上限按机器内存决定，见“内存与并发”。

独占桌面的 agent 不参加共享桌面的租约（只有它自己在操作），接管和交还只影响它自己；窗口归属的标注目前只覆盖共享桌面。界面上，有独占桌面时桌面区域上方出现标签页（共享桌面 + 每个独占桌面），并跟随当前选中的 agent 切换。把 agent 改回共享或无桌面、或删除它时，它的独占桌面会停止并删除目录。

**共享桌面上的操作租约**：一个桌面只有一套鼠标、键盘和焦点，两个 agent 同时点击会互相干扰。

- 需要租约的工具：`click`、`type_text`、`press_keys`、`scroll`、`drag`、`move_mouse`、`open_app`，以及第一次打开 Agent 终端窗口（新窗口会抢走键盘焦点）。`screenshot` 不需要。
- 先审批，后取租约，等待用户审批时不占用桌面。
- 持有者最后一次图形操作后空闲约 5 秒自动释放；有人排队时最长持有约 60 秒（先来先得）。
- 桌面每次换手，租约代数加一。如果某个 agent 上次截图后桌面被别人用过，它的下一个坐标类操作会被拒绝，并提示“桌面已被<名称>操作过，请先截图”，避免拿旧截图点错位置。
- 租约由服务器管理（`lib/desktop/lease.ts`，阶段 1b 已实现），扩展通过现有的扩展对话框通道请求（`agent/desktop-channel.ts`，标题带 `capydesk-server:` 前缀（原为 `capydesk-desktop:`，Agent Team 改为通用的服务器请求通道），与审批的 `APPROVAL_TITLE_PREFIX` 做法相同）。这类请求不显示给用户；请求来自哪个 pi 进程就是哪个 agent，不需要额外的身份验证。
- 实现上，“租约代数”是一个动作序号：每次图形操作和每次交还桌面都加一；agent 每次截图记下当时的序号。别人在它截图之后动过桌面，它的下一个坐标或键盘操作就会被拒绝。`open_app` 和打开 Agent 终端窗口不依赖截图，不做这项检查，但仍要等轮到自己。

### 在桌面上标出谁在做什么

共享桌面上可能同时有好几个 agent：一个在点击，一个在终端里跑命令，一个在排队。画面上要能一眼看出**谁在做什么、在操作哪个窗口**。

所有标注都由浏览器画在 noVNC 画布之上，**不画进 X 桌面**。这样 agent 自己截的图里没有这些标注，不会干扰模型判断；坐标换算沿用现有 `agent-overlay.tsx` 的做法。

1. **动作标记**：每个 agent 有自己的颜色（头像颜色）。点击的波纹、拖动的连线都用这个颜色，旁边带一个小名牌，比如“🔍 研究员”。刚结束的动作照现在的做法停留约 2 秒再淡出。
2. **窗口归属**：窗口左上角显示名牌和彩色细边框，标出是哪个 agent 的窗口。
   - 每个 agent 的 Agent 终端窗口（窗口标题已知）；
   - `open_app` 打开的窗口：按窗口的 pid 对应到这次启动的进程组；有些应用会复用已有进程（比如浏览器），对不上时，把这个 agent 执行 `open_app` 后几秒内新出现的窗口算作它的；
   - agent **最近操作的窗口**：每次图形操作时记下当时的活动窗口，用更粗的边框和“正在操作”字样标出。一个窗口被几个 agent 先后用过时，显示最近的那个。
3. **桌面状态条**：代替现在底部的单条说明，桌面底部为这个桌面上的每个 agent 显示一个标签：头像、名称和状态，比如“正在操作：点击「搜索」”“在终端运行 `npm test`”“等待桌面（第 2 位）”“等待你审批”“空闲”。点击标签打开这个 agent 的聊天。
4. **桌面标签页和工具栏**：标签页上显示这个桌面上有哪些 agent 的小头像；工具栏显示当前持有租约的 agent。用户接管时，仍然是现在的琥珀色边框。

数据来源：

- 动作标记和状态条用 `agents` 摘要里的**当前步骤**（工具名、坐标、说明文字、状态、开始和结束时间）和**桌面状态**（操作中、等待桌面及排队位置、终端中、等待审批、空闲）。所以不需要订阅每个 agent 的完整消息。
- 窗口归属由服务器的 `WindowTracker`（`lib/desktop/windows.ts`）提供：用 xdotool（已安装，不需要新增软件包）一次批量取回可见窗口的 id、位置、大小、标题和 pid，再结合上面的归属记录，以 `desktop_windows` 消息发给正在查看这个桌面的浏览器。只在有浏览器查看时每秒轮询一次，另外在每次图形操作和 `open_app` 之后立即刷新；内容没变就不发送。

**接管**改为针对桌面：接管某个桌面时，停止所有使用这个桌面的 agent（阶段 1a 已实现：暂停全部共享桌面的 agent，无桌面的不受影响。只停“正在用或在排队”的会让其他 agent 在接管期间打开窗口、抢走焦点）；交还时，每个被打断的 agent 都会收到现有的交还提示（先截图，再继续）。`userControl` 从 agent 的状态移到桌面的状态。

### Agent 终端

`agent/terminal.ts` 按 `CAPYDESK_AGENT_ID` 区分：tmux socket 为 `capydesk-agent-<id>`，任务目录为 `.capydesk/agents/<id>/agent-terminal/`，窗口标题为“Agent 终端 · <名称>”，窗口位置按 agent 错开。默认 agent 保持原来的 socket 和目录。

## 协议：一条 `/agent` 连接，多路复用

不为每个 agent 单独开 WebSocket：`server.ts` 的注释提到过，一个没有应答的握手会让浏览器把同一主机的其它 WebSocket 都排在后面。

- 现有的 agent 消息（`prompt`、`abort`、`ui_response`、`snapshot`、`event`、`meta` 等）都加一个 `agentId` 字段，内部结构不变。`transcript.ts`、`message-batcher.ts` 和 `ChatPanel` 可以原样按 agent 复用。
- 新增客户端消息：
  - `subscribe { agentIds }`：只有订阅的 agent 才推送完整的 `snapshot` 和 `event`；
  - `create_agent { profile 或 templateId }`、`update_agent`、`duplicate_agent`、`delete_agent`；
  - 技能库请求 `get_skill`、`save_skill`、`delete_skill`、`upload_skill`，各带 `requestId`，服务器用同 id 的 `reply` 回答。上传也走这条 WebSocket（文件 base64 编码，不超过 10 MiB），没有用单独的 HTTP 接口：Next 的路由和 `server.ts` 里的注册表不共享模块实例，走 WebSocket 能让注册表直接更新技能列表并重启相关 agent（阶段 2 的实现决定）。
- 新增服务器消息：
  - `agents`：所有 agent 的摘要，包括名称、头像、颜色、状态、模型、桌面、当前步骤（用 `describeTool` 生成说明文字，并带上桌面标注所需的坐标）、桌面状态、是否有待生效的修改，以及**待审批请求的完整内容**；
  - `desktop_windows`：某个桌面上的窗口位置和归属，只发给正在查看这个桌面的浏览器；
  - `resources`：运行中的 agent 数、上限和可用内存；
  - `skills`：技能库列表（不含正文）；正文在打开编辑器时单独请求。
- 浏览器一般只订阅当前打开的 agent，所以现有的内存上限（约 40 条 / 1 MiB）是对每个打开的 agent 而言，不会乘以 agent 的数量。
- 所有新消息都在 `parseClientMessage` 里做结构校验。

## 审批

- 机制不变：每个 agent 的 pi 进程自己发出审批请求，由各自的 `AgentBridge` 转给浏览器。
- 审批模式按 agent 设置。
- 界面顶部加一个**全局审批收件箱**，汇总所有 agent 的待审批请求。因为 `agents` 摘要带着请求内容，没打开的 agent 发来的审批也能直接处理。

## 界面

```
┌──────────────┬──────────────────────────┬─────────────────────────────────────┐
│ Agent        │ 聊天：🔍 网页研究员  [设置] │ 桌面 [默认 🖥🔍💻]                     │
│ 🖥 默认   运行 │                          │ ┌🔍 研究员 · 正在操作─────┐            │
│ 🔍 研究员 操作中│  …                       │ │ Firefox      ◎🔍       │            │
│ 💻 开发者 终端 │                          │ └────────────────────────┘            │
│ + 新建 Agent  │                          │   ┌🖥 默认 · Agent 终端──┐              │
│ 技能库        │                          │   │ $ ls                 │              │
│ 审批 (2)      │                          │   └──────────────────────┘              │
│ 运行 3/3      │                          │ [🔍 点击「搜索」][🖥 等待桌面 #1][💻 npm test]│
└──────────────┴──────────────────────────┴─────────────────────────────────────┘
```

- **Agent 列表**：头像、名称、状态、待审批数；新建（选模板）、复制、删除。底部显示运行中的 agent 数、上限和可用内存。
- **Agent 设置**（从聊天头部打开）分几栏：基本信息、指令、模型、技能、工具、桌面、审批、高级（工作目录、上下文文件）。显示哪些修改需要重启才生效。
- **技能库**：列表、编辑器、上传。
- **聊天**：沿用现有的 `ChatPanel`，切换 agent 就是切换订阅。
- **桌面**：每个桌面一个标签页，画面上有动作标记、窗口名牌和底部状态条（见“在桌面上标出谁在做什么”）；接管和交还针对当前标签页。
- **手机端**：沿用现有的聊天 / 桌面切换，Agent 列表改成抽屉。

## 安全

- **扩展代码不能从网页上传或编辑**。扩展在 pi 启动时直接运行，不经过任何审批；而指令和技能只是文字，它们引发的操作都要经过审批。这和现有“任意桌面会话命令只能从命令行设置”的原则一致。以后如果要支持自定义扩展，只从服务器上的目录（例如 `.capydesk/extensions/`）中选择，由管理员放进去。
- 指令和技能**不能降低审批级别**，审批模式是唯一的开关。
- 技能名、agent id 都用严格的格式校验，它们同时用作目录名。
- 每个 agent 仍以启动服务的系统用户身份运行；多 agent 不改变这一点。README 中关于隔离的建议照旧适用。
- 替换系统提示词不影响审批和工具定义，只改变 agent 的工作方式说明。

## 内存与并发：以 2 GiB 为基准，按机器扩展

目标：2 GiB 内存的机器开箱可用；内存更大的机器自动允许更多 agent 和独占桌面，不需要手动配置。

**机器内存 M**：取 `os.totalmem()` 和 cgroup 限制（在容器里运行时读 `/sys/fs/cgroup/memory.max`）中较小的值。

**两层控制**：

1. **上限**，服务启动时按 M 计算：
   - 同时运行的 agent 数 = `clamp(floor((M − 基础占用 − 余量) / 每个 agent 预算), 1, 64)`
   - 独占桌面数 = `clamp(floor((M − 基础占用 − 余量 − 2 × 每个 agent 预算) / 每个桌面预算), 0, 32)`。也就是先给至少两个 agent 留出内存，再分给独占桌面。
   - 浏览器数（agent 的浏览器工具）= `clamp(floor((M − 基础占用 − 余量 − 2 × 每个 agent 预算) / 每个浏览器预算), 1, 32)`。
   - 余量是启动前检查要留出的 256 MiB。原来上限里没有扣掉它，2 GiB 的机器上 5 个 agent 就把内存全部分完了（1152 + 5 × 160 = 1952 MiB），浏览器和余量都没有着落；扣掉以后 2 GiB 是 4 个 agent、不开独占桌面，报告 1.9 GiB 的“2 GB”服务器是 3 个。
   - 天花板（64、32、32，`LIMIT_CEILINGS`）原来是 16、8、16，8 GiB 的机器就碰到了；现在只在大内存机器上起作用，内存更大的机器能真正用上它的内存。
2. **启动前检查**，每次启动 pi 进程或桌面之前：读取当前可用内存（`/proc/meminfo` 的 `MemAvailable`；在容器里用 cgroup 的 `memory.max − memory.current`）。如果小于所需预算加 256 MiB 余量：
   - 先停止空闲最久的 agent（会话保留，下次自动恢复），再检查一次；
   - 还不够就拒绝启动，提示“内存不足，请先停止某个 agent”。
   - **不会自动停止正在运行任务的 agent。**

浏览器等应用的实际占用无法事先知道，所以上限只是天花板，真正能否启动由第二层的实时检查决定。

启动以后内存还会涨（Agent 终端里的构建、打开很多页面的浏览器），所以还有两道保护：

3. **内存吃紧时立刻回收**（`relieveMemoryPressure`，Linux 上每 10 秒看一次）：可用内存不到 512 MiB（`memoryLow`，余量的两倍）时，不管空闲了多久，马上停止空闲的 agent，先停开着浏览器的（停掉能腾出最多），再按最久没动的顺序，每停一个重新看一次，够了就停手。正在工作的 agent 不动。
4. **真的耗尽时先杀 agent 的进程**：CapySpark 进程启动时把自己的 `oom_score_adj` 调到 500（`capyspark/oom.ts`），它启动的一切（Agent 终端的 tmux 和命令、浏览器、MCP 服务器、打开的桌面程序）都继承这个值。内核的 OOM killer 于是先挑这些，而不是网页服务、模型网关或桌面（它们保持 0）。被杀的 agent 在聊天里显示为出错，下一条消息照常接着对话。

初始估计值（阶段 0 实测后校准，见“需要先验证”第 8 项）：

| 项目 | 初始估计 | 包括 |
|---|---|---|
| 基础占用 | 1 GiB | 操作系统、Next 服务、默认桌面 |
| 每个 agent 预算 | 300 MiB | 一个 pi Node 进程；会话越长占用越大 |
| 每个独占桌面预算 | 512 MiB | Openbox 桌面加一个浏览器 |

按这些估计值，上限是：

| 机器内存 | 同时运行的 agent（上限） | 独占桌面（上限） |
|---|---|---|
| 2 GiB | 3 | 0（只能用共享桌面） |
| 4 GiB | 10 | 4 |
| 8 GiB | 16 | 8 |

按现在的预算（`MEMORY_BUDGET`：基础占用 1152 MiB，每个 agent 160 MiB，每个独占桌面 512 MiB，每个浏览器 384 MiB）和天花板，上限是：

| 机器内存 | 同时运行的 agent | 独占桌面 | 浏览器 |
|---|---|---|---|
| 2 GiB | 4 | 0 | 1 |
| 4 GiB | 16 | 4 | 6 |
| 8 GiB | 42 | 12 | 16 |
| 32 GiB | 64 | 32 | 32 |

其他规则：

- 内存小于 4 GiB 时，空闲 agent 10 分钟后回收；更大的机器 30 分钟后回收（阶段 3 已实现，连同它的独占桌面一起停止）。内存充裕时（`memoryPlentiful`：可用内存至少是总量的四分之一，并且还放得下一个 agent、一个独占桌面和一个浏览器）空闲 agent 继续保留，最长到回收时间的 4 倍（40 分钟或 2 小时），这样空着的内存用来让下一条消息立刻得到回答，不用重新启动进程、重新读会话；新的 agent 要启动而名额或内存不够时，照样先停最久没动的空闲 agent。量不出可用内存的系统（Linux 以外）照旧按回收时间停止。
- 每个 agent 的用量（tokens、费用、上下文占用）来自 pi 的 `get_session_stats`，每轮结束后更新，显示在 agent 设置里。
- 独占桌面的上限为 0 时，设置面板里的“独占桌面”选项显示为不可用，并说明原因。
- 2 GiB 的机器上，默认桌面建议用 Openbox（README 中已有这条建议）。
- 环境变量 `CAPYDESK_MAX_RUNNING_AGENTS`、`CAPYDESK_MAX_DESKTOPS` 可以覆盖计算出的上限，但启动前的内存检查始终有效。

## 存储布局

```
.capydesk/
  agent.json, desktop.json, agent-terminal/, pi/sessions/   # 默认 agent，保持原样
  pi/auth.json, pi/models.json                              # 所有 agent 共用
  history-images/                                           # 所有 agent 共用（按内容寻址）
  agents/<id>/agent.json, instructions.md, sessions/, agent-terminal/
  skills/<name>/SKILL.md, scripts/, references/, assets/
  desktops/<id>/desktop.json, logs/
  trash/                                                    # 已删除 agent 的会话
```

## 代码改动一览

| 文件 | 改动 |
|---|---|
| `lib/agent/bridge.ts` | 接收配置（阶段 0 已完成）；`userControl` 移到桌面；拦截租约请求 |
| `lib/agent/profile.ts`（新） | `AgentProfile` 类型、读写、默认值、模板、`buildPiArgs` |
| `lib/agent/registry.ts`（新，阶段 1a） | agent 的增删和复制、订阅、`agents` 摘要、启动前的内存检查（必要时停掉最久未活动的空闲 agent） |
| `lib/agent/agent-config.ts`、`lib/agent/profile-store.ts`（新，阶段 1a） | 配置类型、校验、模板；配置的读写和删除（移到 `trash/`） |
| `lib/agent/skills.ts`、`lib/agent/zip.ts`（新，阶段 2） | 技能库的读写、frontmatter 解析、校验、上传；不依赖第三方库的严格 zip 读取（拒绝 ZIP64、加密、符号链接、绝对路径和 `..`、超出大小和数量） |
| `lib/system/memory.ts`（新） | 计算机器内存和 cgroup 限制、上限、启动前检查 |
| `lib/desktop/windows.ts`（新） | `WindowTracker`：窗口位置和归属 |
| `lib/agent/settings.ts` | 读写路径按 agent 区分 |
| `lib/desktop/lease.ts`（新，阶段 1b） | 共享桌面的租约：排队、空闲释放、长时间持有让出、过期截图检查、用户接管 |
| `lib/desktop/pool.ts`（新，阶段 3） | 独占桌面的 display 分配、启动、停止和删除；`isKnownDesktopId` 供 VNC 代理和 `/api/desktop` 判断桌面是否存在 |
| `lib/desktop/vnc-proxy.ts`、`app/api/desktop/route.ts` | 增加 `desktop` 参数 |
| `lib/agent/protocol.ts`、`agent-ws.ts` | `agentId` 信封、订阅、agent 和技能的消息及其校验 |
| `agent/extension.ts` | 无桌面时不注册图形工具、不注入桌面说明 |
| `agent/terminal.ts` | 按 `CAPYDESK_AGENT_ID` 区分 socket、目录、窗口标题和位置 |
| `agent/tools.ts`、`agent/desktop-channel.ts`（阶段 1b） | 图形工具执行前等轮到自己、检查截图是否过期；截图后报告；报告 `open_app` 启动的进程 |
| `components/use-agents.ts`（替代 `use-agent.ts`，阶段 1a） | 一条连接：所有 agent 的摘要，加上当前选中 agent 的快照和实时事件 |
| `components/agent-overlay.tsx` | 按 agent 着色的动作标记和名牌、窗口名牌和边框 |
| `components/desktop-status.tsx`（新） | 桌面底部的 agent 状态条 |
| `components/agents/*`（新） | Agent 列表、切换菜单、设置面板和新建（阶段 1a）；技能库（阶段 2） |
| `scripts/mock-llm.mjs` | 支持多个 agent 同时使用同一个模拟模型 |

## 实施阶段

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| 0. 参数化重构（代码已完成，Ubuntu 上的 mock 演示待验证） | `AgentBridge` 接收配置；`lib/agent/profile.ts`（`agentPaths`、`buildPiArgs`）；Agent 终端按 agent 区分；VNC 代理和桌面接口加上 `desktop` 参数（目前只认 `main`）；默认 agent 走原路径 | 行为不变；现有测试和 mock 演示全部通过 |
| 1a. 多个 agent（已完成；本机用 mock 模型验证过无桌面 agent） | 注册表、多路复用协议、Agent 列表和切换菜单、新建（模板）、编辑（名称、头像、指令的追加和替换、工具预设、共享桌面或无桌面）、复制、删除、审批收件箱、共享桌面 agent 一起接管、内存上限和启动前检查 | 新建的 agent 能独立对话；从别的 agent 的收件箱批准请求；修改指令后重启，对话保留；删除后文件移到 `trash/` |
| 1b. 共享桌面（代码和单元测试已完成；需要 Ubuntu 上实测） | 操作租约和过期截图检查、桌面标注（动作标记、窗口归属、状态条） | 两个 agent 在共享桌面上同时运行 mock `PLAN`：点击不会交错，画面上能分清各自的动作和窗口 |
| 2. 技能（已完成；本机用 mock 模型验证过） | 技能库（新建、编辑、上传、删除、改名）、按 agent 勾选技能、“也加载本机已安装的技能”开关、自定义工具列表、思考级别、上下文文件开关、工作目录 | 给 agent 勾选一个技能后，`/skill:名称` 会展开成技能库里的 SKILL.md；没勾选时不会 |
| 3. 独占桌面与资源（代码和单元测试已完成；需要 Ubuntu 上实测） | 桌面池、独占桌面、桌面标签页、独占桌面数量和内存检查、按机器内存的空闲回收、按 agent 统计用量 | 4 GiB 以上的机器上，两个独占桌面的 agent 可以同时操作图形界面 |

测试沿用现有的 `node:test` 方式：`buildPiArgs`、技能校验和 zip 解压、租约（公平性、代数检查）、内存上限的计算（用假的内存数据）写单元测试；新消息的校验加进 `parseClientMessage` 的测试；多实例运行时参照 `scripts/test-history-bridge.ts` 用假的 pi 进程测试。

## 需要先验证的 pi 行为

1. `--no-skills` 加上若干个 `--skill <目录>` 时，只加载列出的技能，并且共享 agent 目录里的 `skills/` 和 `~/.agents/skills/` 都不会加载。**阶段 0 已部分验证**（pi 1.5.2，用 `get_commands` 查看）：加 `--no-skills` 时只有技能库里勾选的技能，共享 agent 目录里的技能不出现；不加时两者都有。`~/.agents/skills/` 尚未测试。**阶段 2 再次验证**：在网页上给无桌面 agent 勾选上传的技能并关闭“本机已安装的技能”后，`/skill:csv-report` 展开成 `<skill name="csv-report" location="…/skills/csv-report/SKILL.md">`；勾选前同一命令只是普通文字。
2. `--tools` 的白名单对 CapyDesk 扩展注册的工具（包括替换后的 `bash`）同样有效。
3. `--append-system-prompt <文件>` 和扩展在 `before_agent_start` 中注入的桌面说明可以同时生效。
4. `--session-dir` 和 `--continue` 组合使用时只看指定目录；`history-store.ts` 对会话目录没有其它假设。**阶段 0 已部分验证**：新会话文件直接建在 `agents/<id>/sessions/` 下（不像默认位置那样按工作目录分子目录）。**阶段 1b 已验证**：用 mock 模型对话后重启服务器，无桌面 agent 用 `--continue` 接回了该目录里的会话。
5. 技能 frontmatter 里的 `allowed-tools` 不会让工具调用跳过扩展的审批钩子。（阶段 2 的做法：保存和上传时直接去掉这个字段，并在界面上提示，所以即使 pi 会认它也不影响审批。）
6. 多个扩展对话框可以同时挂起（租约请求和审批请求同时存在时互不影响）。
7. 用 `--system-prompt` 替换后，pi 是否仍然拼上工具说明、技能列表、上下文文件和扩展注入的段落（尤其是 CapyDesk 的桌面说明）。
8. 实测基础占用、单个 pi 进程（短会话和长会话）和一个 Openbox 桌面加浏览器的内存，校准“内存与并发”中的三个估计值。
9. `xdotool` 能取到常见应用（Firefox、文件管理器、xfce4-terminal）窗口的 pid；取不到的应用按“启动后几秒内出现的新窗口”归属是否可靠。另外确认 `xdotool search --onlyvisible --name '.*'` 能列出所有应用窗口，以及 `getwindowgeometry` 给出的是窗口在屏幕上的位置（`lib/desktop/windows.ts` 依赖这两点）。

## 已确定的决定

| 问题 | 决定 |
|---|---|
| 是否允许完全替换系统提示词 | 允许。替换的是 pi 的基础指令，CapyDesk 的桌面说明、工具定义和审批不受影响 |
| 技能的导入方式 | 只支持上传（zip 或单个 `SKILL.md`），暂不支持从 git 仓库或网址导入 |
| 新 agent 默认用哪种桌面 | 共享桌面，并在画面上标出每个 agent 在做什么、在操作哪个窗口 |
| 目标机器 | 以 2 GiB 内存为基准，按机器内存自动扩展上限，启动前再检查实际可用内存 |
