# 设计说明：CapySpark —— anywhere 自研的 agent（替换 pi）

本文设计 anywhere 自己的 agent，名字叫 **CapySpark**：参照 pi 的源码（`@earendil-works/pi-coding-agent` 1.5.2 和它下面的 `pi-agent-core`、`pi-ai`），自己实现 agent loop、工具、技能、MCP、会话、上下文压缩和系统提示词，替换现在作为子进程运行的 pi。已经实现，是默认的引擎；实现和本文原设计不同的地方见文末“实现记录”。

CapySpark 由两部分组成：每个 agent 一个的 CapySpark 进程（下文也叫“运行时”，代码在 `capyspark/`），和全机共用一个的模型网关。所有 agent 已经切换到 CapySpark，pi agent 已经删除（见“实施阶段”和文末“实现记录”）。

CapySpark 原来叫 Igor，后来改名（水豚 capybara 的沉稳，加上 spark 的活力）。只改了名字：`<stateDir>/igor/` 在第一次启动时改名为 `<stateDir>/capyspark/`（见“CapySpark 目录”），`ANYWHERE_IGOR_DIR` 仍然认。下文按现在的名字写。

相关文档：现有 agent 的设计见 [agent-design.md](agent-design.md)，多 agent 见 [custom-agents-design.md](custom-agents-design.md)，群组和工作区见 [agent-team-design.md](agent-team-design.md)。下文的“现在”指 pi 1.5.2 加 `agent/extension.ts` 的实现。

## 背景：为什么自己做

### 现在怎样用 pi

每个 agent 一个 pi 子进程：`pi --mode rpc -e agent/extension.ts --no-approve …`，参数来自 `buildPiArgs`（`lib/agent/profile.ts`），服务器通过 stdin/stdout 上的 JSONL 和它通信（`lib/agent/pi-process.ts`）。anywhere 的所有能力（Agent 终端、桌面工具、审批、工作区边界、群组投递、文件变更记录）都写在扩展里，靠 pi 的扩展钩子挂进去。

anywhere 只用到 pi 的 RPC 模式。pi 的交互式终端界面（TUI）、主题、快捷键、包管理器、项目信任、codemode、虚拟模型、HTML 导出、提示模板，都不用，却都在进程里。

### 问题

| 问题 | 现在的做法 | 位置 |
|---|---|---|
| 服务器和扩展之间没有正式通道 | 审批：`ctx.ui.select` 的标题写成 `anywhere-approval:` + JSON。桌面租约、群消息、文件记录、`check_write`：`ctx.ui.input` 的标题写成 `anywhere-server:` + JSON，服务器拦下来不显示，把 JSON 答复当作输入值返回 | `bridge.ts` `onUIRequest`、`agent/server-channel.ts` |
| 群消息投递要绕一圈 | 发 RPC `prompt` `/anywhere-group-sync`，扩展的命令再向服务器要消息，用 `sendMessage` 加进会话 | `agent/group.ts`、`bridge.ts` `deliverGroup` |
| 一次运行的结果要自己拼 | 用量：前后两次 `get_session_stats` 相减；成员的回答：`get_last_assistant_text` | `bridge.ts` `reportSettled` |
| 依赖没有文档的行为 | `get_entries` 当作落盘屏障（只因为 pi 用同步 `appendFileSync`）；审批卡片的参数来自 `tool_execution_start`，依赖它早于 `tool_call` 钩子的对话框；`history-store.ts` 和 `ui-event.ts` 直接解析 pi 1.5.2 的磁盘格式和 RPC 事件 | `history-store.ts`、`bridge.ts` |
| 升级 pi 有风险 | 版本钉在 1.5.x；每次升级都要重跑 `scripts/verify-pi-team.ts` 并重新核对两处解析 | `CLAUDE.md` |
| 用户的 pi 配置会被顺带加载 | `<piAgentDir>` 里的 `settings.json`、`AGENTS.md`、`SYSTEM.md`、`skills/`、`mcp.json` 都会生效，anywhere 并不知道 | pi 的资源加载 |
| 存储的凭据在 agent 进程里 | pi 进程自己读 `auth.json`，里面的 API Key 和 OAuth token 都在这个跑工具的进程的内存里 | pi 的 `AuthStorage` |
| 想改的行为改不了 | 截图一直留在上下文里（agent-design.md 的已知限制）；bash 工具只能换 `BashOperations` 后端，输出格式和截断由 pi 决定；`--session` 重启时 pi 用会话头里的 `cwd`，不用启动时的工作目录（未在运行中验证）；有 `--session-dir` 时 `--continue` 只找会话头 `cwd` 等于当前工作目录的会话，主工作区一变，重启服务器后就接不上原来的会话 | — |
| 内存 | 见下节 | — |

### 实测内存

在这台容器上（Node 22.23.5），进程空闲、没有会话时的 RSS：

| 进程 | RSS |
|---|---|
| 空的 Node 进程 | 36 MB |
| 只加载 pi-ai 的全部 provider（`builtinModels()`） | 53 MB |
| 同上，但用 `node --import tsx` 启动 | 117 MB |
| 只加载 pi-ai 的主入口（类型和工具函数，不含 provider） | 50 MB |
| pi-coding-agent 的 `ModelRuntime`（从包的主入口导入） | 123 MB |
| 同上，用 esbuild 打包并摇树 | 95 MB |
| pi 1.5.2 `--mode rpc` | 100 MB |
| pi 1.5.2 `--mode rpc -e agent/extension.ts` | 111 MB |
| 实现后：模型网关（`build/capyspark/gateway.mjs`，npm 包不打进去） | 125 MB |
| 实现后：CapySpark 进程（`build/capyspark/worker.mjs`，空闲） | 59–62 MB |

pi 还会把整个会话的条目留在内存里，包括截图的 base64，所以会话越长占用越多；`lib/system/memory.ts` 按每个 pi 进程 300 MiB 估算。

两点结论：tsx 自己就占 60 MB 左右，所以生产环境要用打包好的 JS 启动运行时；pi 的模型和凭据层（`ModelRuntime`）单独就要 95 MB 以上，不能每个 agent 进程都加载一份，所以放进全机共用一个的“模型网关”（见“模型与厂商兼容”）。

## 目标

- **自己掌握核心**：agent loop、工具、技能、会话文件、上下文压缩、系统提示词都是我们自己的代码，行为可以按 anywhere 的需要改。
- **厂商兼容和 pi 完全一致**：pi 支持的每个厂商、每种接入方式（API Key、环境变量、云平台凭据、OAuth 订阅登录、`models.json` 自定义端点、本地模型），CapySpark 都支持，而且发给厂商的请求相同，只有客户端标识换成 CapySpark 自己的。做法是直接用 pi 的同一份代码（pi-ai 和 pi 的 `ModelRuntime`），不重写。
- **对其余部分透明**：浏览器、`transcript.ts`、`ui-event.ts`、`history-store.ts`、会话文件格式、`auth.json` / `models.json` 不变或只做小改。用 pi 时留下的会话可以直接接着用。
- **正式的双向协议**：审批、桌面租约、群消息、文件记录都是有类型的请求，不再借对话框标题传 JSON。一次运行结束时直接报告用量和最后的回答。
- **更轻**：每个 agent 的空闲进程目标是 60 MB 以内，模型网关全机一个（原估约 95 MB，实测 125 MB，见“实现记录”）；内存里只留当前上下文需要的图片，不留整个会话的截图。
- **存储的凭据不进 agent 进程**：`auth.json` 里的 API Key、模型厂商和 MCP 的 OAuth token 只在模型网关里。进程的环境变量照旧完整地传给 agent 和它的终端（包括写在环境变量里的厂商 Key），agent 写的脚本可以照常使用。
- **可测试**：agent loop 用脚本化的模型做单元测试；同一组场景在 pi 和 CapySpark 上各跑一遍，比较事件序列和会话文件（一致性测试）。
- **开发完成后一次切换**：开发期间 pi 照常工作，CapySpark 只在设了 `ANYWHERE_ENGINE=capyspark` 的服务器上运行（开发和测试用）。全部阶段完成后，所有 agent（包括默认 agent `main`）一起切换到 CapySpark，再删除 pi agent（pi 进程的启动和 RPC 对接、`agent/` 扩展、相关测试和常量）：两步都已完成。pi 的三个库作为依赖保留：pi-ai、pi-coding-agent（只用它的 `ModelRuntime`，为了厂商兼容一致）、pi-mcp（MCP 客户端）。
- **读取原来 pi 目录里的用户文件**：`.anywhere/pi/` 改名为 `.anywhere/capyspark/`，其中的 `AGENTS.md`、`SYSTEM.md`、`APPEND_SYSTEM.md`、`skills/`、`mcp.json`、`settings.json` 等由 CapySpark 按 pi 的规则读取（见“CapySpark 目录”）。

**不做**：

- 自己实现厂商接入层。继续用 `@earendil-works/pi-ai` 和 pi 的 `ModelRuntime`，理由见下一节和“模型与厂商兼容”。
- pi 的交互模式、print / json 模式、主题、快捷键、包管理器、提示模板、codemode、HTML 导出、项目信任。
- 和厂商接入无关的 pi 模型功能：虚拟模型（由扩展注册的路由模型）、空闲时的缓存预热（pi 默认在空闲时发请求给提示词缓存保温）、分类模型和图像生成模型（pi 里只能从 codemode 调用）。
- 会话树的分支操作（`/tree`、fork、clone、branch summary）。读取时兼容这些条目，但不提供写入入口。
- codemode（在沙箱里运行模型写的 JS 来调用工具）。pi 里 MCP 工具默认只能从 codemode 调用；CapySpark 把这种情况当作“按需加载”处理（见“MCP”）。
- 让用户上传扩展代码（沿用 custom-agents-design.md 的安全决定）。所以也不需要 pi 那样能加载任意 TS 的扩展系统。

## 参照 pi 的什么

pi 分三层：

```
pi-ai            LLM 抽象：消息和内容块类型、流式事件、40 多个 provider、模型目录、凭据解析、请求级重试
pi-agent-core    agent loop：一次运行里多轮“模型 → 工具 → 模型”，插话和排队，工具钩子
pi-coding-agent  AgentSession：系统提示词、内置工具、技能、扩展、会话文件、压缩、自动重试、RPC / TUI
```

逐项决定：

| pi 的能力 | pi 的做法 | 我们 | 理由 |
|---|---|---|---|
| provider、流式、模型目录 | pi-ai | **直接用** | 40 多个 provider 各有细节（思考块签名、缓存、跨模型切换时丢弃思考块、工具调用参数的流式 JSON 修复），自己重写成本最高、收益最低 |
| 模型配置和凭据 | pi-coding-agent 的 `ModelRuntime`：`auth.json`、`models.json`、OAuth 刷新、远程目录缓存 | **直接用**，放在模型网关进程里 | 这一层决定了“支持哪些厂商、怎样接入”。照抄会和 pi 慢慢走样；用同一份代码，兼容性一致是由构造保证的 |
| agent loop | pi-agent-core `agent-loop.js`（约 700 行） | **自己写**，事件和语义对齐 | 这是要掌握的核心；对齐语义才能让浏览器和测试不变 |
| 系统提示词 | 命名的 sections，存在会话的 system 消息里，变化时追加补丁 | **自己写**，同样的机制 | anywhere 的各段提示词本来就是 sections |
| 内置工具 | read / write / edit / bash / grep / find / ls | **自己写**，参数名、截断上限、输出格式对齐 | 模型的习惯、`boundary.ts`、`tool-meta.ts`、`mock-llm.mjs` 都依赖参数名 |
| 技能 | Agent Skills 格式，提示词里只列名称和描述，模型用 read 按需加载 | **自己写**，提示词格式一致 | 浏览器识别 `/skill:name` 展开后的格式 |
| 扩展 | jiti 加载任意 TS，30 多种事件，`ctx.ui` 对话框 | **换成编译进来的模块**加少量钩子 | 不接受用户上传扩展；类型安全；只保留用到的钩子 |
| MCP | 内置扩展，建立在 pi-mcp 库上：`mcp.json`、stdio 和 HTTP 服务器、OAuth、按需加载工具、资源工具 | **用 pi-mcp 库**，上层的编排照 pi 的行为自己写 | pi-mcp 是独立的 MCP 客户端库，不依赖 pi 的其他部分；pi 的编排代码在扩展里，没有导出 |
| 会话文件 | JSONL 树，第 3 版格式 | **写同样的格式（子集）** | `history-store.ts` 和旧会话不用迁移 |
| 上下文压缩 | 按 token 阈值，结构化摘要，记录读过和改过的文件 | **自己写**，同样的算法，加上截图裁剪 | — |
| 自动重试 | 3 次，2 / 4 / 8 秒，失败的尝试从上下文里隐藏 | **自己写**，同样的参数 | — |
| RPC | JSONL 命令、响应、事件，扩展对话框 | **新协议**，记录格式尽量沿用 pi | 加上运行时向服务器发的请求 |

pi 的三个包都是 MIT 许可。工具描述、提示词片段、压缩提示词可以照搬，文件头注明出处。

## 总体架构

```
server.ts
├─ ModelGatewayProcess ⇄ node build/capyspark/gateway.mjs 全机一个，唯一持有凭据的进程
│                          └─ pi 的 ModelRuntime（pi-ai 全部 provider、auth.json、models.json、
│                             OAuth、远程目录缓存）+ llama.cpp provider + 代理和超时设置
│                                ▲ Unix socket（每个运行时一个 token）
└─ AgentRegistry                 │
   └─ AgentBridge ── AgentProcess
                     └─ CapySparkProcess   ⇄ node build/capyspark/worker.mjs
                                         └─ AgentSession
                                             ├─ loop.ts            agent loop
                                             ├─ llm.ts             模型网关的客户端
                                             ├─ prompt.ts          系统提示词 sections
                                             ├─ skills.ts
                                             ├─ tools/             read write edit bash grep find ls
                                             ├─ session-file.ts    会话 JSONL 树
                                             ├─ compaction.ts
                                             └─ modules/           permission desktop terminal workspaces group mcp
                                                                    └─ MCP 服务器（stdio 的在 agent 的沙箱里运行）
```

### 进程模型：每个 agent 一个进程，加一个共用的模型网关

考虑过在服务器进程里跑（或用 `worker_threads`），没有采用：

- 一个卡住的工具或内存泄漏不能拖垮网页服务。
- 每个 agent 的环境不同：`DISPLAY`、沙箱、工作目录。
- registry 的内存估算、空闲停止、`admit` 排队都以进程为单位，可以原样沿用。
- pi 也是一进程一 agent，bridge 的改动最小。

运行时本身是一个库（`AgentSession` 类），`worker.ts` 只是把它接到 stdin/stdout 上。单元测试在测试进程里直接创建 `AgentSession`，不起子进程。

模型调用不在 agent 进程里做，而是交给全机共用的模型网关进程，理由见“模型与厂商兼容”。

### 代码位置

- `capyspark/`：新的顶层目录，在运行时进程里执行。规则和 `agent/` 一样：不引入 Next / React，用相对路径 import，服务器和运行时共用的代码放在没有依赖的 `lib/agent/*` 里。
- `lib/agent/capyspark-protocol.ts`：协议类型（命令、事件、请求），浏览器安全、没有依赖，两边共用。
- `lib/agent/agent-process.ts`：`AgentProcess` 接口；`pi-process.ts` 和新的 `capyspark-process.ts` 都实现它。
- 切换时删除 `agent/`；其中的桌面工具、终端、审批逻辑搬进 `capyspark/`，大部分代码原样保留。

### 启动和打包

- 生产：`npm run build` 增加一步，用 esbuild（已经随 tsx 安装）把 `capyspark/worker.ts` 和 `capyspark/gateway.ts` 分别打包成 `build/capyspark/worker.mjs`、`build/capyspark/gateway.mjs`，开启摇树。另有 `build/capyspark/image-worker.mjs`：worker 处理图片（用户发来的图片、`read` 读到的图片文件）时开的一次性线程，和 pi 一样，Photon 的 WASM 内存只增不减，放在线程里用完即还。服务器用 `process.execPath` 启动它们。
- 开发：`node --import tsx capyspark/worker.ts`，省掉打包步骤，内存多占约 60 MB。
- 和现在的 `ANYWHERE_PI_CLI` 一样，`ANYWHERE_CAPYSPARK_ENTRY`、`ANYWHERE_GATEWAY_ENTRY` 可以指定入口。

### CapySpark 目录（原 pi 目录）

下文的 `<capySparkDir>` 指 `<stateDir>/capyspark/`，也就是现在的 `<stateDir>/pi/`（`piAgentDir()`）改名后的位置；`ANYWHERE_CAPYSPARK_DIR` 可以指定别的位置，旧的 `ANYWHERE_IGOR_DIR` 和 `ANYWHERE_PI_AGENT_DIR` 仍然认。

- **改名的时机**：切换到 CapySpark 的那个版本第一次启动时（`server.ts` 调 `migrateCapySparkDir()`），如果 `capyspark/` 不存在而 `pi/` 存在，就把 `pi/` 整个改名为 `capyspark/`（同一文件系统内的 `rename`，一步完成），并留一个 `pi → capyspark` 的符号链接，方便回退到旧版本；之后的版本再删掉这个链接。设了 `ANYWHERE_CAPYSPARK_DIR`、`ANYWHERE_IGOR_DIR` 或 `ANYWHERE_PI_AGENT_DIR` 时不动。
- **从 Igor 改名**：运行时从 Igor 改名为 CapySpark 后，第一次启动同样处理：`capyspark/` 不存在而 `igor/` 是目录时，把 `igor/` 改名为 `capyspark/`，留下 `igor → capyspark` 的链接；原来的 `pi → igor` 链接不动，经由它照样能找到。从没跑过 Igor 的状态目录直接把 `pi/` 改名为 `capyspark/`。
- `main` 的会话在这个目录的 `sessions/` 下，随目录一起移动，切换后直接接续。

目录里的文件，CapySpark 按 pi 的规则读取：

| 文件 | 谁读 | 怎么用 |
|---|---|---|
| `auth.json`、`models.json`、`models-store.json` | 模型网关 | 见“模型与厂商兼容” |
| `settings.json` | 网关和 CapySpark 进程 | 只读和 CapySpark 有关的键，键名和含义与 pi 相同：`compaction.*`、`retry.*`（含 `retry.provider.*`）、`transport`、`httpIdleTimeoutMs`、`websocketConnectTimeoutMs`、`thinkingBudgets`、`steeringMode`、`followUpMode`、`images.autoResize`、`images.blockImages`。agent 的 profile 里有对应设置时以 profile 为准；其他键忽略 |
| `AGENTS.md`（及 `AGENTS.override.md`、`CLAUDE.md` 等同名规则） | CapySpark 进程 | `contextFiles` 打开时作为第一个上下文文件，排在工作目录各层的文件之前，和 pi 的顺序相同 |
| `SYSTEM.md` | CapySpark 进程 | 代替开场白（`preamble`），并去掉 `tools`、`rules` 段；agent 的指令是“替换”模式时以指令为准 |
| `APPEND_SYSTEM.md` | CapySpark 进程 | 追加到 `addendum` 段；agent 的指令是“追加”模式时以指令为准 |
| `skills/` | CapySpark 进程 | `installedSkills` 打开时加载，见“技能” |
| `mcp.json`、`mcp-auth.json` | 网关（把解析好的配置交给 CapySpark 进程） | 见“MCP” |
| `mcp.log` | CapySpark 进程写 | 见“MCP” |
| `extensions/`、`prompts/`、`themes/`、`keybindings.json` | — | 不读：CapySpark 不加载扩展代码，也没有提示模板和终端界面 |

这些文件在 CapySpark 进程启动时读取；改了之后，下一次运行开始时生效（重新计算提示词各段），不必重启。

## 消息和事件

### 消息类型

LLM 层直接用 pi-ai 的类型：`SystemMessage`、`UserMessage`、`AssistantMessage`、`ToolResultMessage`，内容块 `text`、`thinking`、`image`、`toolCall`，`Usage`，`StopReason`。运行时在此之上加三种消息，形状和 pi 一致（浏览器的 `message-list.tsx` 直接读这些字段）：

```ts
type AgentMessage =
  | Message                                   // pi-ai: system | user | assistant | toolResult
  | { role: "custom"; customType: string; content: string | (TextContent | ImageContent)[];
      display: boolean; details?: unknown; timestamp: number }
  | { role: "compactionSummary"; summary: string; tokensBefore: number; timestamp: number }
  | { role: "branchSummary"; summary: string; fromId: string | null; timestamp: number }; // 只读
```

发给模型前由 `convertToLlm` 转换，规则照搬 pi（`messages.js`）：

| 消息 | 模型收到的 |
|---|---|
| `custom` | 一条 user 消息，内容相同；`display` 不影响，`details` 不发送 |
| `compactionSummary` | user 消息：“The conversation history before this point was compacted into the following summary:” + `<summary>…</summary>` |
| `branchSummary` | user 消息：“The following is a summary of a branch that this conversation came back from:” + `<summary>…</summary>` |
| 其他 | 原样 |

### 事件

事件名和字段沿用 pi 的 RPC 事件，`ui-event.ts`、`transcript.ts` 和测试用例都不用改：

| 事件 | 字段 | 说明 |
|---|---|---|
| `agent_start` / `agent_end` | `agent_end.messages` | 一次 loop 的开始和结束。精简模式下 `agent_end` 不带消息（`ui-event.ts` 本来就丢掉） |
| `turn_start` / `turn_end` | `turn_end.message`、`toolResults` | 同上 |
| `message_start` / `message_end` | `message` | user、assistant、toolResult、custom、system 消息都发 |
| `message_update` | `assistantMessageEvent` | 增量（不是累计快照），不带 `partial`；`toolcall_start` 带 `id`、`toolName` |
| `tool_execution_start` / `_update` / `_end` | `toolCallId`、`toolName`、`args`、`partialResult` / `result`、`isError`、`durationMs` | `start` 在权限检查之前发出 |
| `queue_update` | `steering[]`、`followUp[]` | 排队中的消息文本 |
| `entry_appended` | `entry` | 写入会话的非消息条目（如审批记录），已落盘之后才发 |
| `auto_retry_start` / `_end` | `attempt`、`maxAttempts`、`delayMs`、`errorMessage` / `success` | |
| `compaction_start` / `_end` | `reason`、`result`、`errorMessage` | |
| `agent_settled` | `aborted`，**新增** `report` | 一次运行（含重试和压缩）完全结束，每次运行恰好一个。见“运行报告” |
| `module_error` | `mod`、`error` | 代替 pi 的 `extension_error` |

## Agent loop（`capyspark/loop.ts`）

### 概念

- **运行（run）**：从一条消息开始，到 agent 停下。一次运行包含若干**轮（turn）**。
- **轮**：一次模型回复，加上执行它请求的全部工具调用。工具结果回来后，下一轮把结果交给模型。
- **插话（steer）**：在当前这一轮的工具执行完后、下一次请求模型前加入。
- **排队（follow-up）**：agent 本来要停下时才加入，然后继续运行。
- 两个队列都默认一次取一条（`one-at-a-time`），和 pi 一致。

### 算法

和 pi-agent-core 的 `runLoop` 一致，去掉了我们用不到的 `finishTurn: continue`：

```ts
// 调用方已经发出 agent_start 和第一轮的 turn_start，并把触发这次运行的消息放进 pending
async function runLoop(ctx: LoopContext, pending: AgentMessage[], hooks: LoopHooks, signal: AbortSignal, emit: Emit) {
  const newMessages: AgentMessage[] = [];            // 这次运行新增的消息，emitMessage 时追加
  pending.push(...await hooks.pollSteering());       // 等待期间用户可能已经插话
  let first = true;
  outer: while (true) {
    let moreToolCalls = true;
    while (moreToolCalls || pending.length > 0) {
      if (!first) await emit({ type: "turn_start" });
      first = false;
      for (const m of pending) { await emitMessage(m); ctx.messages.push(m); }
      pending = [];

      await hooks.prepareRequest(ctx, signal);       // 压缩检查、系统提示词补丁、预算检查
      const reply = await streamAssistant(ctx, hooks, signal, emit);
      if (reply.stopReason === "error" || reply.stopReason === "aborted") {
        await emit({ type: "turn_end", message: reply, toolResults: [] });
        break outer;                                 // 重试和溢出恢复由会话层决定
      }

      const calls = reply.content.filter(isToolCall);
      const results =
        calls.length === 0 ? [] :
        reply.stopReason === "length" ? await failTruncated(calls, emit)   // 参数可能被截断，一个都不执行
        : await executeTools(ctx, reply, calls, hooks, signal, emit);
      ctx.messages.push(...results);
      moreToolCalls = calls.length > 0 && !results.every(r => r.terminate);

      const decision = await hooks.finishTurn({ reply, results });        // 预算用完时返回 "end"
      await emit({ type: "turn_end", message: reply, toolResults: results });
      if (decision === "end") break outer;
      pending = await hooks.pollSteering();
    }
    const followUps = await hooks.pollFollowUp();
    if (followUps.length === 0) break;
    pending = followUps;
  }
  await emit({ type: "agent_end", messages: newMessages });
}
```

`streamAssistant`：

1. `transformContext(messages)`：截图裁剪（见“上下文压缩和截图”）。
2. `convertToLlm(messages)`，再通过模型网关的 `llm.stream` 交给 pi 的 `ModelRuntime.streamSimple(model, context, options)`，`options` 和 pi 发的一样（见“请求参数”）。
3. 把流式事件转成我们的事件：`start` → `message_start`；`text_* / thinking_* / toolcall_*` → `message_update`；`done / error` → `message_end`。如果流在 `start` 之前就失败，补发 `message_start`。网关只传增量，不传 `partial`，运行时自己把增量累加成正在生成的消息；`toolcall_end` 带解析好的参数，`done / error` 带完整的最终消息，以最终消息为准。
4. pi-ai 保证不抛异常：所有失败都编码成 `stopReason: "error" | "aborted"` 加 `errorMessage`。网关断开时，运行时自己生成一条 `stopReason: "error"` 的回复（“model gateway unavailable”），按可重试错误处理。

### 工具执行

规则照搬 pi-agent-core：

1. 对每个工具调用依次**预检**：先发 `tool_execution_start`，再找工具（找不到时返回 “Tool X not found” 错误结果），用 `prepareArguments` 兼容旧参数，按 JSON Schema 校验参数，最后经过**权限管线**（见下文）。被拒绝时，拒绝理由作为错误结果交给模型。
2. 通过预检的调用**并行执行**；只要有一个工具声明 `executionMode: "sequential"`（桌面工具、bash），整批改为顺序执行。
3. 每个调用完成后立即发 `tool_execution_end`（并行时按完成顺序），但 toolResult 消息按模型给出的顺序发出和保存。
4. 执行后经过 `afterToolCall`（终端里打印 `[read]`、`[edit]` 行，报告文件变更）；它可以替换结果的 `content`、`details`、`isError`。
5. 工具抛出的异常变成错误结果，文本是异常信息。工具也可以返回 `isError: true` 而不抛异常，这样 `details` 还能保留下来。
6. 一批里所有结果都带 `terminate: true` 时，这一轮之后不再请求模型。
7. 回复因为输出上限停止（`stopReason: "length"`）时，所有工具调用都不执行，各返回一条错误：参数可能被截断，请重新发出完整的调用。

### 中止

- 每次运行一个 `AbortController`。中止时：正在流式输出的回复以 `stopReason: "aborted"` 结束并保存（带已收到的部分内容）；还没开始执行的工具调用返回 “Operation aborted”；正在执行的工具收到 `signal`，由工具自己停下（bash 向终端窗格发 Ctrl+C）。
- 运行时向服务器发出、还没得到答复的请求（审批卡片、桌面排队）一起取消（`host_cancel`）。
- `abort` 命令等运行完全停下后才回复，和 pi 一样。

### 钩子点

loop 本身不知道审批、桌面、群组，只提供这些钩子，由会话层和模块填充：

| 钩子 | 时机 | 用途 |
|---|---|---|
| `pollSteering` / `pollFollowUp` | 见上 | 队列 |
| `prepareRequest` | 每次请求模型之前，包括第一次 | 压缩检查、系统提示词补丁、预算 |
| `transformContext` / `convertToLlm` | 组装请求时 | 截图裁剪、自定义消息转换 |
| `beforeToolCall` | 参数校验之后、执行之前 | 权限管线 |
| `afterToolCall` | 执行之后、`tool_execution_end` 之前 | 终端回显、文件记录 |
| `finishTurn` | 一轮的结果都出来之后、`turn_end` 之前 | 预算、轮数上限 |

### 和 pi 的不同

- **每次运行的轮数上限**：默认不限（和 pi 一样），是 agent 的一个参数，用户在 agent 设置里填写（`profile.limits.maxTurnsPerRun`，正整数，留空表示不限）。在 `finishTurn` 里检查，到达上限就在这一轮之后结束运行，`report.stopReason = "max_turns"`，聊天里显示“已达到每次运行的轮数上限（N 轮），发送消息可以继续”。群成员用所属 agent 的设置。
- **运行预算**：`prompt` 还可以带 `budget: { maxTokens?, maxCost? }`，同样在 `finishTurn` 里检查，超出就在这一轮之后结束，`report.stopReason = "budget"`。群组的轮次预算（`limits.tokens` / `limits.cost`）现在只能在两次运行之间检查，“已经在跑的会跑完”；有了它，一次运行中途也能停下。
- **运行报告**：`agent_settled` 带上这次运行的结果，代替 `get_session_stats` 相减和 `get_last_assistant_text`。

## 会话层（`capyspark/session.ts`）

`AgentSession` 管一个 agent 的一个会话：持有 loop、队列、模型、工具、会话文件，处理协议命令。状态只有 `idle`、`running`（包括重试等待和压缩）两种对外可见。

### 一次 prompt 的完整流程

1. **展开**：`/skill:name 参数` 展开成技能正文（格式见“技能”）。其他以 `/` 开头的文本当普通消息发送，不再有扩展命令。
2. **运行中**：必须带 `streamingBehavior`（`steer` 或 `followUp`），否则报错；消息进队列，发 `queue_update`，回复 `disposition: "queued"`。
3. **空闲**：检查已选模型且有凭据；回复 `disposition: "started"`，开始运行。
4. **运行前**：
   - 压缩检查（上一条回复的用量已经超过阈值时先压缩）；
   - 各模块的 `beforeRun`（例如群组更新自己的提示词段）；
   - 算出系统提示词的 sections，和会话里当前的比较，有变化时生成一条 system 补丁消息放在用户消息前面；
   - 按当前模型的 `inputLimits.images.resize` 缩放用户附带的图片（默认 2000×2000 像素、base64 后 4.5 MiB，见“兼容性对照”的“图片”一行）。
5. **loop**。
6. **运行后**，依次检查，满足任何一条就接着运行（`continue`），不结束这次运行：
   - 最后一条回复是可重试的错误 → 自动重试；
   - 上下文溢出 → 压缩后重试一次；
   - 用量超过阈值 → 压缩（不重试）；
   - 运行后期进入队列的消息 → 继续。
7. **结束**：发 `agent_settled { aborted, report }`。

### 自动重试

照搬 pi 的参数：

- 只重试 `stopReason: "error"` 且错误信息像临时故障的回复：过载、限流、429 / 500 / 502 / 503 / 504、网络错误、超时、流中断。配额和计费错误、上下文溢出不重试。判断用 pi-ai 导出的 `isRetryableAssistantError`。
- 最多 3 次，间隔 2、4、8 秒（`2000 × 2^(n-1)`，上限 60 秒），等待可以被中止。
- 重试前发 `auto_retry_start`，并写 `context_edit` 条目把失败的回复和它的工具结果从上下文里隐藏（会话文件保留原样）；下一条正常的回复后发 `auto_retry_end { success: true }`，用完次数时 `success: false`。
- provider 自己的请求级重试由 pi-ai 负责（`maxRetries`），和这里的重试分开。

### 注入消息

pi 的 `sendMessage` 有五种投递方式，anywhere 只用到两种。运行时只提供一个命令：

```ts
inject { messages: { customType, content, display, details? }[], deliver: "context" | "followUp", budget? }
```

| `deliver` | 空闲时 | 运行中 |
|---|---|---|
| `context` | 立即写入会话，不请求模型 | 作为插话进入当前运行（在这一轮的工具调用之后、下一次请求模型之前） |
| `followUp` | 以这些消息开始一次运行（带 `budget` 时按它限制） | 进 follow-up 队列 |

（原设计是 `store` / `run` / `steer` 三种；群组只用到“作为背景”和“请它回答”两种，实现时合并成这两种。）

群组投递改成：bridge 从 `GroupManager` 取出成员该收到的消息（就是现在 `group_sync` 返回的内容），直接发 `inject`。不再需要 `/anywhere-group-sync` 命令和扩展里的往返。

### 运行报告

```ts
interface RunReport {
  sessionId: string;
  turns: number;
  usage: Usage;               // 这次运行所有模型回复的用量之和，含被重试、被中止的回复
  lastAssistantText?: string; // 最后一条 assistant 回复的文本，没有文本时为空
  stopReason: "stop" | "aborted" | "error" | "max_turns" | "budget";
  errorMessage?: string;
}
```

群组用 `usage` 记账（被中止的运行也计入，和现在一致），用 `lastAssistantText` 作为成员的发言。

## 模型与厂商兼容：模型网关（`capyspark/gateway.ts`）

### 原则：用 pi 的同一份代码，不重写

pi 的厂商兼容分两层，两层都直接复用：

- **pi-ai**：每个厂商的线路协议（`anthropic-messages`、`openai-completions`、`openai-responses`、`google-generative-ai`、`google-vertex`、`bedrock-converse-stream`、`mistral-conversations`、`azure-openai-responses`、`openai-codex-responses`、`pi-messages`）、内置模型目录、各厂商自己的鉴权（环境变量、云平台凭据链、OAuth 登录和刷新）、跨厂商切换时的消息转换、可重试错误和上下文溢出的判断、用量和费用计算。
- **pi-coding-agent 的 `ModelRuntime`**（包的公开导出，`scripts/test-providers.ts` 已经在用）：在 pi-ai 之上读 `auth.json` 和 `models.json`，组合出最终的 provider 和模型列表，带锁刷新 OAuth token，缓存远程模型目录。它实现了 pi-ai 的 `Models` 接口，pi 自己的每次模型调用都经过它（`sdk.js` 里的 `modelRuntime.streamSimple`）。

模型网关就是一个跑着 `ModelRuntime` 的进程，配置目录是 `<capySparkDir>`（开发期间就是 `.anywhere/pi/`），和现在的 pi 进程读同一组文件。所以：

- 兼容性和 pi 一致是**由构造保证**的，不靠逐条对照；升级 pi 包时一起升级。
- 开发期间 pi 进程和网关可以并存：网关接管设置页面以后，`auth.json` 的所有写入都经过 pi 的 `AuthStorage`，pi 进程和网关用同一个文件锁（现在 `lib/agent/settings.ts` 是不加锁直接写的）。网关在界面上完成的 OAuth 登录，现有的 pi agent 也立即能用。

### 为什么是一个单独的网关进程

- **内存**：`ModelRuntime` 打包后单独就要约 95 MB（见“实测内存”），每个 agent 加载一份就失去了换掉 pi 的意义。网关全机一个，agent 进程只加载 pi-ai 的主入口（约 50 MB）。按这两个实测值估算，每个 agent 约 50 MB，加上网关的 95 MB；pi 是每个 agent 100–111 MB（还会随会话变大）。两个及以上 agent 时更省；只有一个 agent 时反而多用约 35 MB。
- **存储的凭据只在网关里**：只有网关读 `auth.json`、执行 `!command`、持有模型厂商和 MCP 的 OAuth token；agent 进程不读这些文件。进程的环境变量不受影响：按已确定的决定，服务器的完整环境照旧传给 CapySpark 进程和 Agent 终端，写在环境变量里的厂商 Key 和云凭据变量在 agent 里仍然可用，和现在一样。
- **OAuth 刷新只在一处**：所有 agent 共用一个 token，在一个进程里加锁刷新，不会多个进程同时刷新。
- **不影响网页服务**：网关要像 pi 一样设置进程级的 HTTP 客户端（代理、超时），放在 Next 服务器进程里会影响它自己的请求；网关崩溃也不会拖垮网页服务（服务器负责重启它）。
- **统一计量**：每个请求都经过网关，用量按 agent 和群组记账。（群组的轮次预算最后没有放在网关：`GroupManager` 在每次运行开始时把这一轮剩下的预算随 `prompt` / `inject` 交给 CapySpark，CapySpark 在达到预算的那一轮之后结束运行，见“实现记录”。）

考虑过的另外两种做法：每个运行时进程各自加载 `ModelRuntime`（内存不划算）；把 `ModelRuntime` 照搬进运行时（约 2500 行，会和 pi 走样，违背“兼容性一致”的目标）。

### 兼容性对照

| 方面 | pi 的做法 | 网关 |
|---|---|---|
| 内置厂商和模型 | pi-ai 的 `builtinProviders()` 和生成的模型目录：Anthropic、OpenAI、Google Gemini、Vertex AI、Azure OpenAI、Amazon Bedrock、Mistral、DeepSeek、xAI、Groq、Cerebras、OpenRouter、Vercel AI Gateway、Cloudflare AI Gateway / Workers AI、GitHub Copilot、OpenAI Codex、Fireworks、Together、Baseten、Hugging Face、NVIDIA NIM、智谱 ZAI、MiniMax、Moonshot、Kimi For Coding、通义千问 Token Plan、小米 MiMo、Ant Ling、Meta、OpenCode、Radius 等 | 同一份代码。pi-ai 升级加了新厂商，网关自动有，界面也自动列出（见“界面”） |
| 远程模型目录 | 在内置目录上叠加 pi.dev 的新目录；OpenRouter 按 Key 只列可用模型（`/models/user`）；Radius 用自己的网关目录；结果缓存在 `models-store.json`。RPC 模式只读缓存，不联网刷新；设了 `PI_OFFLINE` 时完全不联网 | 同一份代码、同一个缓存文件。另外在网关启动时和登录、改 Key 之后联网刷新一次（15 秒超时），所以比 pi 的 RPC 模式更及时；设了 `CAPYSPARK_OFFLINE` 时不联网（网关把它转成 `ModelRuntime` 认的 `PI_OFFLINE`） |
| API Key | `auth.json` 的 `{ type: "api_key", key, env? }`；厂商环境变量；`models.json` 里的 `apiKey`。优先级：运行时 Key、`auth.json`、`models.json`、环境变量 | 同一份代码，同样的优先级 |
| 附加配置 | 凭据里的 `env` 对象，优先于进程环境：Cloudflare 的 `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_GATEWAY_ID`，Azure 的 `AZURE_OPENAI_BASE_URL` / `AZURE_OPENAI_RESOURCE_NAME` / `AZURE_OPENAI_DEPLOYMENT_NAME_MAP` / `AZURE_OPENAI_API_VERSION` 等 | 同上；界面通过厂商自己的设置流程填写（见“界面”） |
| 云平台凭据 | Bedrock：`AWS_PROFILE`、访问密钥、`AWS_BEARER_TOKEN_BEDROCK`、ECS 任务角色、IRSA；Vertex：API Key，或 gcloud ADC 加项目和区域，或服务账号文件；Anthropic：工作负载身份联合 | 同一份代码，网关用它们调用模型；这些环境变量照旧也传给 agent 进程 |
| OAuth 订阅登录 | pi-ai 里各厂商自己的登录流程：Anthropic（Claude Pro/Max）、GitHub Copilot、OpenAI（ChatGPT 订阅）、OpenAI Codex（ChatGPT Plus/Pro）、OpenRouter、xAI、Kimi Code、Meta、Radius；token 存在 `auth.json`，过期前在文件锁下刷新 | 同一份代码；登录在网页上完成（见“界面”）。pi 在 RPC 模式下没有 `/login`，anywhere 现在只能用 API Key，这是新增的能力 |
| `!command` 凭据 | `auth.json` 的 `key` 和 `models.json` 的 `apiKey` / 请求头可以写 `!命令`，由 pi 进程执行 | 同样支持，由网关执行。网页仍然拒绝写入 `!` 开头的值（和现在一样），只有手工编辑文件才能用 |
| `models.json` | 完整的格式：自定义 provider（任一种 API）、只改 `baseUrl` 走代理、`headers`、`authHeader`、`compat` 的全部字段、`modelOverrides`、`inputLimits`、`promptCache`、`samplingParams` / `samplingParamsByThinkingLevel`、`thinkingLevelMap`、分档价格、`oauth: "radius"`；`$NAME` 插值；宽松解析 | 同一份代码（`ModelConfig`）。界面的简单表单只覆盖常见情况，另提供按 pi 的 `schemas/models.schema.json` 校验的 JSON 编辑；`ModelRuntime.getError()` 报告的组合错误显示在界面上 |
| 本地模型 | Ollama、LM Studio、vLLM、SGLang 走 `models.json`；llama.cpp 路由由 pi 的内置扩展注册 provider（`LLAMA_BASE_URL`，默认 `http://127.0.0.1:8080`） | `models.json` 部分同一份代码。llama.cpp 的 provider 在 pi 的扩展里，没有公开导出，要移植 `extensions/llama/provider.js` 和列模型的客户端（约 300 行），用 `registerNativeProvider` 注册；`/llama` 的加载、卸载、下载模型界面不做 |
| 请求参数 | 思考级别按模型截断（`clampThinkingLevel`）；`sessionId` = 会话 id（提示词缓存、会话亲和）；`transport: "auto"`；HTTP 空闲超时 300 秒；`maxRetryDelayMs` 60 秒；`thinkingBudgets` | 运行时把同样的值传给网关（见下一节） |
| 客户端标识 | User-Agent `pi/<版本> (<平台>; <运行环境>; <架构>)`；`enableInstallTelemetry` 打开时（默认）在 OpenRouter、NVIDIA NIM、OpenCode 的请求里带 pi 的署名头；OAuth 登录以 pi 的名字登记（`LoginOptions.agentName`）；MCP 的 OAuth 用 pi.dev 上的客户端文档 | **不沿用 pi 的**，用 CapySpark 自己的，见“请求参数”和“MCP”。GitHub Copilot、Anthropic OAuth 这类要求固定客户端标识的厂商，pi-ai 照样发它们要求的标识，不受影响 |
| 网络 | 进程级的 undici `EnvHttpProxyAgent`：遵守 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`，只用 HTTP/1.1，连接 IPv4 / IPv6 各试 2 秒，头和正文超时 300 秒 | pi 的 `configureHttpDispatcher` 没有导出，在网关里按同样的参数写一份（约 30 行），启动时调用 |
| 消息兼容 | 跨厂商切换时丢弃思考块、思考签名、中途的 system 消息和工具变化按模型的 `compat` 处理、工具 schema 适配、图片格式 | pi-ai，同一份代码 |
| 图片 | 新图片进入会话前按模型的 `inputLimits.images.resize` 缩放（默认 2000×2000、base64 后 4.5 MiB、JPEG 质量 80），用 photon（WASM） | 运行时按同样的参数和同一个库（`@silvia-odwyer/photon-node`，pi 的依赖）实现；模型的 `inputLimits` 从网关取 |
| 错误和重试 | pi-ai 判断可重试错误和上下文溢出；请求级重试在 pi-ai 里 | 同一份代码；会话层的自动重试见“会话层” |
| 用量和费用 | pi-ai 按目录价格计算，含分档价格 | 同一份代码 |

### 请求参数

pi 每次调用模型时传给 `streamSimple` 的参数（`sdk.js` 的 `buildRequestOptions` 和 `Agent` 的配置），除了客户端标识，运行时都原样传给网关，网关再原样交给 `ModelRuntime`。和 pi 一样，可调的几项取自 `<capySparkDir>/settings.json`（见“CapySpark 目录”），没有设置时用 pi 的默认值：

| 参数 | 值 |
|---|---|
| `reasoning` | 当前思考级别，先按模型截断；`off` 时不传 |
| `sessionId` | 会话 id。摘要和审查请求用各自的 id，不影响会话的缓存 |
| `transport` | `settings.transport`，默认 `"auto"` |
| `timeoutMs` | `retry.provider.timeoutMs`，否则 `httpIdleTimeoutMs`，默认 300000（0 表示不限） |
| `maxRetryDelayMs` | `retry.provider.maxRetryDelayMs`，默认 60000 |
| `maxRetries`、`websocketConnectTimeoutMs`、`thinkingBudgets` | 对应的设置，没有时不传（pi-ai 的默认值） |
| `cacheRetention` | 不传（pi-ai 的默认值），和 pi 相同 |
| `identity` | CapySpark 自己的：`{ userAgent: { custom: "CapySpark/<anywhere 的版本> (<平台>; <运行环境>; <架构>)" }, attribution: null }`。User-Agent 的格式照 pi-ai 的 `detailed`，只把名字和版本换成 CapySpark 的；Bedrock 上它接在 AWS SDK 的 User-Agent 后面。不带署名头：署名需要一个公开网址（OpenRouter 用它当 `HTTP-Referer`），CapySpark 没有，所以不发 |

厂商的 OAuth 登录（`ModelRuntime.login`）传 `LoginOptions.agentName: "CapySpark"`；需要安装标识的流程（`getDeviceId`，例如 OpenAI）用 CapySpark 第一次需要时生成、存在 `<capySparkDir>/device-id` 里的随机 id，以后一直用它。
| `signal` | 运行时取消时发 `llm.cancel`，网关中止对应请求 |

### 网关协议

Unix socket `<stateDir>/run/gateway.sock`，所在目录权限 700（沙箱里整个状态目录本来就看不到）。连接后第一条消息是 token：每个运行时进程启动时由服务器生成一个随机 token，放在 `init` 配置里经 stdin 传入，不进环境变量也不落盘；网关用它认出是哪个 agent。服务器自己用一个管理 token 连接。帧格式和运行时协议相同（JSONL，只按 LF 分行）。

| 请求 | 谁能发 | 说明 |
|---|---|---|
| `models.list { available? }` | 运行时、服务器 | 对话模型列表；`available` 时只列有凭据的（`getAvailable()`） |
| `models.get { provider, id }` | 运行时、服务器 | 一个模型的完整元数据：`contextWindow`、`maxTokens`、`input`、`reasoning`、`thinkingLevelMap`、`inputLimits`、`cost` |
| `llm.stream { requestId, model, context, options }` | 运行时 | 回 `llm.event`（增量事件）若干，最后 `llm.done { message }` |
| `llm.complete { … }` | 运行时 | 不流式，回最终消息（压缩摘要、审查模型） |
| `llm.cancel { requestId }` | 运行时 | 中止 |
| `providers.list` | 服务器 | 每个厂商：id、名称、支持的登录方式（`apiKey` 的名称、是否有设置流程；`oauth` 的名称）、当前状态（`getProviderAuthStatus`：已配置与否、来源是 `auth.json`、环境变量还是 OAuth） |
| `auth.login { providerId, type }` | 服务器 | 运行厂商自己的设置或登录流程（`ModelRuntime.login`），把其中的提示和通知转给界面，见下一节 |
| `auth.logout { providerId }` | 服务器 | |
| `catalog.refresh` | 服务器 | 联网刷新模型目录 |
| `mcp.config` | CapySpark 进程 | 这个 agent 要用的 MCP 服务器配置，已校验、`${VAR}` 和 `!command` 已解析 |
| `mcp.authorize { server, refresh? }` | CapySpark 进程 | 一个 HTTP MCP 服务器当前的访问 token；`refresh` 时先刷新 |
| `mcp.login` / `mcp.logout { server }` | 服务器 | MCP 服务器的 OAuth 登录（两段式，提示转给界面）和退出 |
| `mcp.save { … }` | 服务器 | 增删改 `mcp.json` 里的条目，保留无关内容 |
| `usage` 事件 | 网关 → 服务器 | 每个请求结束时报告 agent、群组、模型和用量 |

单元测试不起网关进程：运行时接受一个进程内的 `ModelGateway` 实现（用 pi-ai 的 `fauxProvider`），接口和 socket 客户端相同。

### 界面：厂商设置和登录

现在的设置界面只能填 API Key，厂商列表是从 pi-ai 抄过来的常量（`lib/agent/providers.ts` 的 `BUILTIN_PROVIDER_IDS`、`API_KEY_PROVIDERS`），pi 的 RPC 模式也没有 `/login`。改成由网关驱动：

- **厂商列表**来自 `providers.list`，pi-ai 新增厂商后不用改界面。
- **设置和登录**都用厂商自己的流程：`ModelRuntime.login(providerId, "api_key" | "oauth", interaction)`。流程通过 `interaction` 提出问题，界面按类型通用地渲染：

  | pi-ai 的交互 | 界面 |
  |---|---|
  | 提示 `text` / `secret` | 输入框（`secret` 用密码框，值只经过服务器到网关，浏览器不保存） |
  | 提示 `select` | 选项列表（例如 Bedrock 选“bearer token / AWS profile / 现有凭据链”，Vertex 选“API Key / ADC / 服务账号文件”） |
  | 提示 `manual_code` | “粘贴回调网址或授权码”输入框 |
  | 通知 `auth_url` | 一个在新标签页打开的链接 |
  | 通知 `device_code` | 显示用户码和验证网址（GitHub Copilot） |
  | 通知 `info` / `progress` | 说明文字和进度 |

  这样 Cloudflare 的账号 id、Azure 的资源名、Vertex 的项目和区域这些附加配置，也由厂商的流程自己问，界面不用逐个厂商写表单。
- **远程访问时的 OAuth**：OAuth 回调由 pi-ai 在服务器所在机器的 localhost 上接收。用户的浏览器不在这台机器上（例如经 SSH 隧道访问）时，回调到不了，就用 `manual_code` 把浏览器地址栏里的回调网址粘贴回来；pi 在无头机器上也是这样做的。
- **协议**：`/agent` 上新增 `auth_login`（开始）、`auth_prompt` / `auth_event`（服务器到浏览器）、`auth_answer`、`auth_cancel`（浏览器到服务器），同样经过 `parseClientMessage` 的形状检查和 Origin 检查。
- 现有的“自定义端点”表单保留，写入方式不变；高级用户另有 `models.json` 的 JSON 编辑。
- `lib/agent/settings.ts` 里写 `auth.json` 的代码在网关接管后删除，所有凭据写入都经过 pi 的 `AuthStorage`（带文件锁）。`scripts/test-providers.ts` 保留：它本来就是用 `ModelRuntime` 检查我们写出的配置。

## 工具（`capyspark/tools/`）

### 定义

```ts
interface ToolDef<P, D = unknown> {
  name: string;
  label: string;                    // 界面上的名称
  description: string;              // 给模型的完整说明
  parameters: JSONSchema;           // TypeBox 写，运行时用 pi-ai 的 validateToolArguments 校验
  promptSnippet?: string;           // 系统提示词 tools 段里的一行
  promptGuidelines?: string[];      // 系统提示词 rules 段里的条目
  executionMode?: "parallel" | "sequential";
  prepareArguments?(raw: unknown): P;

  // 代替现在散落在 approval.ts、boundary.ts、tool-meta.ts 里的工具名单
  access: "read" | "write" | "exec" | "gui" | "observe";
  approval: "never" | "user" | "review";   // never：只读；user：只在“我来审批”下询问；review：“智能体自审”下由模型审查
  paths?(args: P): { path: string; mode: "read" | "write" }[];  // 边界检查和文件记录

  execute(call: { id: string; args: P }, ctx: ToolContext, signal: AbortSignal,
          onUpdate: (partial: ToolResult<D>) => void): Promise<ToolResult<D>>;
}

interface ToolResult<D> { content: (TextContent | ImageContent)[]; details?: D; isError?: boolean; terminate?: boolean }

interface ToolContext {
  agent: { id: string; name: string; groupId?: string };
  cwd: string;
  workspaces: LaunchWorkspace[];
  boundary: BoundaryRules;
  session: { id: string; file?: string };
  host: HostClient;                 // 向服务器发请求，见“协议”
  terminal: TerminalBackend;
  model: Model;
}
```

现在的审批分类用 `approval` 表示：

| `approval` | 工具 | “我来审批” | “智能体自审” | “完全放行” |
|---|---|---|---|---|
| `never` | read、ls、grep、find、screenshot、wait、scroll、move_mouse | 放行 | 放行 | 放行 |
| `user` | click、press_keys、drag | 询问 | 放行（只有坐标，审查无从判断） | 放行 |
| `review` | bash、write、edit、open_app、type_text，以及未知来源的工具 | 询问 | 模型审查 | 放行 |

### 内置工具

参数名、上限和输出格式和 pi 一致（模型的习惯、`boundary.ts`、`mock-llm.mjs` 都依赖它们）。通用上限：2000 行或 50 KB，先到为准。

| 工具 | 参数 | 行为 |
|---|---|---|
| `read` | `path`、`offset?`（从 1 开始）、`limit?` | 截取开头；超出时附 “[Showing lines A-B of N. Use offset=K to continue.]”。按文件头识别图片（jpg、png、gif、webp、bmp），按当前模型的缩放参数处理（和用户附带的图片相同），返回文字说明加图片块；模型不支持图片输入时只返回说明。路径展开规则（`~`、去掉开头的 `@`）和 `lib/workspace/paths.ts` 共用一个函数 |
| `write` | `path`、`content` | 自动创建上级目录，覆盖写入 |
| `edit` | `path`、`edits: [{ oldText, newText }]` | 先统一换行符、去掉 BOM；每处都在**原文**里匹配，先精确匹配，找不到再做模糊匹配（NFKC、行尾空白、引号和破折号）；找不到、出现多次、互相重叠、没有变化时报错；写回时保留原来的换行符和 BOM。`details` 带 `diff`（终端里的彩色 diff 用它）。`prepareArguments` 兼容顶层 `oldText` / `newText` 和字符串形式的 `edits` |
| `bash` | `command`、`timeout?`（秒） | 见下节 |
| `grep` | `pattern`、`path?`、`glob?`、`ignoreCase?`、`literal?`、`context?`、`limit?`（默认 100） | 用系统的 `rg`，遵守 `.gitignore`；输出 `path:行号: 文本`，每行最多 500 字符 |
| `find` | `pattern`、`path?`、`limit?`（默认 1000） | 用系统的 `fd`（Ubuntu 上叫 `fdfind`） |
| `ls` | `path?`、`limit?`（默认 500） | 不区分大小写排序，目录加 `/`，包含点文件 |

- 写同一个文件的调用按真实路径排队（per-file mutation queue），并行执行时也不会互相覆盖。
- pi 在找不到 `rg` / `fd` 时会去下载。运行时不在运行中下载任何东西：`scripts/install-ubuntu-deps.sh` 加上 `ripgrep` 和 `fd-find`；都没有时用 Node 实现的简单版本（遍历目录加正则），输出格式相同。
- 给模型的文本去掉 ANSI 转义序列。

### bash 和 Agent 终端

现在的 `agent/terminal.ts` 已经替换了 pi bash 工具的执行后端，只是输出处理、截断、错误文本还由 pi 决定。运行时把整个工具接过来：

```ts
interface TerminalBackend {
  exec(command: string, opts: { cwd: string; env: Record<string, string>; timeout?: number;
       signal: AbortSignal; onData(chunk: Buffer): void }): Promise<{ exitCode: number | null }>;
}
```

- **tmux 后端**：就是现在的实现。任务通过文件和 FIFO 交给 tmux 窗格里的 `agent/terminal-runner.sh`（搬到 `capyspark/`），需要时包在 bwrap 里，命令结束后写出 `<job>.changed`。停止和超时向窗格发 Ctrl+C。
- **直接后端**：`spawn("/bin/bash", ["-c", command])`，自成进程组，中止时杀掉整组。只给单元测试用。
- 输出：流式 `onUpdate` 最多每 100 ms 一次；结果截取**末尾** 2000 行或 50 KB；超出时完整输出写到 agent 自己的临时目录（沙箱里就是 `/tmp`），提示里给沙箱内的路径。
- 退出码非 0 时 `isError: true`，文本末尾加 “Command exited with code N”；中止和超时分别是 “Command aborted” 和 “Command timed out after N seconds”。
- 环境变量：`DISPLAY`，以及 pi 的 `PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL` 改名后的 `CAPYSPARK_SESSION_ID`、`CAPYSPARK_SESSION_FILE`、`CAPYSPARK_PROVIDER`、`CAPYSPARK_MODEL`、`CAPYSPARK_REASONING_LEVEL`。pi 删除后不再设 `PI_*`。

### 桌面工具

`agent/tools.ts` 和 `agent/desktop.ts` 的 screenshot、click、type_text、press_keys、scroll、drag、move_mouse、open_app、wait 原样搬进 `capyspark/modules/desktop.ts`，只换注册方式（`defineTool` → `ToolDef`）。坐标换算仍用 `lib/agent/coords.ts`。每个桌面动作之前通过 `host.server({ op: "acquire", … })` 排队（`HostRequest` 的 `server` 类，和扩展的 `takeDesktopTurn` 发同样的请求）；截图后报告 `saw`。

### 选择工具集

`profile.tools` 的预设照旧（`full`、`terminal`、`readonly`、自定义列表，支持 `*`）。区别：

- 列表在运行时里解析，不再拼成 `--tools` 参数；名字对不上的条目忽略并在日志里提示。现在 `readonly` 预设会把 `screenshot` 传给没有桌面的 agent，运行时里它只是不存在。
- `full` 是所有内置工具加模块提供的工具。pi 的默认工具集只有 read、bash、edit、write，grep、find、ls 要显式打开；运行时的 `full` 包含它们，这是一处有意的变化（列进一致性测试的已知差异）。
- 运行中改工具集不用重启：下一轮请求前追加一条带 `toolsAdded` / `toolsRemoved` 的 system 消息（pi-ai 的机制，支持的模型不会破坏提示词缓存）。

## 权限管线（`capyspark/modules/permission.ts`）

代替 `agent/approval.ts` 的 `tool_call` 钩子。每个工具调用在参数校验之后依次经过：

```
1. 边界    boundary.ts（不改）：文件工具按真实路径所在的区域判断；bash 在 strict 且没有沙箱时询问；
           open_app 对 allowedApps 里的简单命令放行
           → allow / ask（“越界写入”，只有允许 / 拒绝）/ deny（理由交给模型）
2. 审批    每次都重读 settings 文件里的审批模式（界面上改了立即生效）
           approval = never → 放行；auto → 放行；agent + review → 审查模型；其余 → 询问用户
3. 写入检查 write 之前问服务器 files.check_write：别人在你上次读取后改过这个文件时拒绝
```

- **询问用户**：`host.request({ kind: "permission", toolCallId, toolName, args, reason: "approval" | "boundary" | "app", title, choices })`，答复 `{ choice: "allow" | "allow_session" | "deny" }`。服务器按 `reason` 画审批卡片，不再解析标题里的 JSON。
- **“本次会话都允许”**：记在内存里，新会话时清空，和现在一样。
- **审查模型**：提示词和现在相同（英文），输入是工具调用和用户最近的请求，输出 `{"decision","reason"}`；审查本身失败时转为询问用户。
- **记录**：每个决定写成会话里的 `custom` 条目，`customType: "anywhere-review"`，数据 `{ toolCallId, toolName, mode, decision, reason? }`，和现在相同，所以 `history-store.ts` 和 bridge 画标签的代码不用改。写入后发 `entry_appended`。
- 被拒绝的调用返回错误结果，理由加上“换一种做法或询问用户”的提示。

## 系统提示词（`capyspark/prompt.ts`）

### 机制

和 pi 一样，系统提示词存在会话的 system 消息里，按名字分段（pi-ai 的 `sections`）。第一次请求时写入所有段；之后每次运行开始和每两轮之间重新计算，有变化的段写成一条补丁消息（`content: ""`，`sections` 只含变化的段，删掉的段为 `null`）。支持中途 system 消息的模型就地收到补丁，前面的提示词缓存不受影响；其他模型由 pi-ai 合并成开头的一条。

好处：群组上下文、工作区列表、技能列表这些会变的内容，变化时追加补丁即可，不必重启进程。

### 各段

| 顺序 | 段 | 内容 | 来源 |
|---|---|---|---|
| 1 | `preamble` | CapySpark 的开场白（英文），以 “You are CapySpark, an agent running inside anywhere …” 开头：你在一台 Ubuntu 机器上替用户完成任务，可以用终端和图形界面。`<capySparkDir>/SYSTEM.md` 存在时用它代替 | CapySpark |
| 2 | `tools` | 每个工具的 `promptSnippet` | 工具定义 |
| 3 | `rules` | 只有 bash 没有 grep / find / ls 时提示用 bash 做文件操作；各工具的 `promptGuidelines`；“Be concise”“Show file paths clearly” | 工具定义 |
| 4 | `addendum` | agent 的指令（追加模式）；没有时用 `<capySparkDir>/APPEND_SYSTEM.md` | profile、CapySpark 目录 |
| 5 | `project_context` | 上下文文件：先是 `<capySparkDir>` 里的，再从根目录到工作目录，每层取第一个存在的 `AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD`，包成 `<project_instructions path="…">` | `contextFiles` 打开时 |
| 6 | `skills` | 见“技能” | 技能 |
| 7 | `mcp_servers` | 工具需要按需加载的 MCP 服务器，各一行说明（见“MCP”） | 模块 mcp |
| 8 | `anywhere_workspaces` | 工作区和边界说明 | 模块 workspaces |
| 9 | `anywhere_desktop` | 桌面操作指南 | 模块 desktop |
| 10 | `anywhere_group` | 群组上下文（`lib/group/prompt.ts`） | 模块 group |
| 11 | `cwd` | 工作目录 | CapySpark |

- 除 `preamble` 外每段包在 `<段名>…</段名>` 里，段之间空一行。
- **替换模式**（`instructions.mode: "replace"`，或者有 `SYSTEM.md`）：指令代替 `preamble`，并去掉 `tools`、`rules` 两段；其余各段保留。这和 pi 的 `--system-prompt` / `SYSTEM.md` 一致，也和设置界面的说明一致（`agent-settings.tsx`：“替换会去掉 pi 默认的工作方式说明……桌面操作说明、工具和审批不受影响”；切换时文案里的 pi 改成 CapySpark）。agent 自己的指令优先于 `SYSTEM.md` / `APPEND_SYSTEM.md`，和 pi 的命令行参数优先于这两个文件一样。
- 不再加 pi 的 `docs` 段（pi 自己的文档路径）。

## 技能（`capyspark/skills.ts`）

### 来源

- profile 勾选的技能：`<stateDir>/skills/<name>/`。
- `installedSkills` 打开时，再加 `<capySparkDir>/skills/`（原来 pi 的技能目录）和 `~/.agents/skills/`（Agent Skills 的标准位置），和 pi 的发现顺序相同。设置界面的文案改为“CapySpark 的技能目录和 ~/.agents/skills”。
- 不读项目里的 `.agents/skills/`：现在传了 `--no-approve`，pi 也不读。
- 目录里有 `SKILL.md` 的就是一个技能，不再往下找；同名时先发现的生效，记一条警告。

### 格式

Agent Skills 格式，校验规则和 pi 相同：

- `name`：缺省时用目录名；最多 64 个字符，小写字母、数字和连字符。不合规只警告。
- `description`：必填，没有就不加载；超过 1024 个字符警告。
- `disable-model-invocation: true`：不出现在系统提示词里，只能用 `/skill:name` 调用。
- `allowed-tools` 不生效（保存时本来就会去掉）。

frontmatter 的解析现在在 `lib/agent/skills.ts`（技能库管理用），移到没有依赖的 `lib/agent/skill-format.ts`，技能库和运行时共用。

### 渐进加载

系统提示词里只列名称、描述和位置，格式和 pi 完全相同：

```
<skills>
The following skills provide specialized instructions for specific tasks.
Use the read tool to load a skill's file when the task matches its description.
Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.

<available_skills>
  <skill>
    <name>pdf-tools</name>
    <description>…</description>
    <location>/abs/path/pdf-tools/SKILL.md</location>
  </skill>
</available_skills>
</skills>
```

- 只有 bash 没有 read 时，第二行改成用 bash 读取；两个都没有时整段省略。
- 模型判断任务匹配时自己用 read 读 `SKILL.md`，再按需读技能目录里的其他文件。
- `/skill:name 参数` 展开成（浏览器的 `message-list.tsx` 用正则识别这个格式）：

```
<skill name="pdf-tools" location="/abs/path/pdf-tools/SKILL.md">
References are relative to /abs/path/pdf-tools.

<去掉 frontmatter 的正文>
</skill>

参数
```

### 修正：有边界的 agent 读不到技能库

从代码看，这个问题现在就存在（没有在运行中验证）：技能库在 `<stateDir>/skills/` 下，而边界把状态目录整个当作禁区——`checkFileTool` 对 `read` 返回 deny，bwrap 里状态目录也被隐藏。新建 agent 默认是 `confirm` 边界，所以模型按提示去读 `SKILL.md` 时会被拒绝，只有 `/skill:name` 的直接展开能用。

改法（和引擎无关，可以先在 pi 上修）：把这个 agent 加载的技能目录作为**只读区域**交给边界——`zoneOf` 增加 `{ kind: "skill" }`，比状态目录更深，所以优先；`sandboxArgs` 把这些目录只读挂载回沙箱。

### 技能变化

现在编辑、改名、删除技能会重启用到它的 agent。运行时在每次运行开始时重新扫描勾选的技能，有变化就补丁 `skills` 段，不必重启；正在运行的 agent 从下一次运行起看到新内容。

## MCP（`capyspark/modules/mcp.ts`）

### 做法

- **客户端用 pi-mcp**，就是 pi 自己用的那个库。它是独立的 MCP 客户端，不依赖 pi 的其他部分：`McpClient`、stdio / 管道 / Streamable HTTP 三种传输、`validateMcpServerConfig`（配置校验）、`createMcpToolName`、`normalizeMcpInputSchema`、`toLlmContent`、`limitMcpContent`，OAuth 在 `@earendil-works/pi-mcp/oauth`。支持的协议版本、超时和进度、取消、HTTP 会话恢复都由它负责。
- **上层的编排自己写**：pi 把配置合并、连接管理、工具的暴露方式、`tool_search`、资源工具、提示词段写在内置扩展里（`dist/extensions/mcp/`，含终端界面和命令行约 3300 行），没有导出。CapySpark 按 pi 的文档（`docs/mcp.md`）和这份代码的行为重写，不要终端界面部分。

### 配置

- **文件**：`<capySparkDir>/mcp.json`，格式和 pi、Claude Code、Cursor 相同（`mcpServers`），所以别的客户端的配置可以直接搬过来。由网关读取。
- 每项用 `validateMcpServerConfig` 校验：stdio（`command`、`args`、`env`、`cwd`）或 Streamable HTTP（`url`、`headers`、`oauth`），共有的 `enabled`、`description`、`timeout`（秒，默认 60）、`exposure`、`toolExposure`。不合法的项报告后跳过，不影响其他服务器；旧的 SSE 传输不支持。这些都和 pi 一致。
- `env` 和 `headers` 里的 `${VAR}`、`!command` 由网关解析（网关有完整的环境），解析结果只交给用到它的那个服务器连接。
- 不读项目里的 `.pi/mcp.json`：pi 只在信任项目后才读，现在传了 `--no-approve`，等于不读。
- **每个 agent 用哪些服务器**：profile 新增 `mcp?: { servers?: string[] }`。不设时用全部启用的服务器（和 pi 一样）；列出名字时只连这些；空列表表示不用 MCP。群成员用所属 agent 的设置。
- profile 的 `tools` 列表沿用 pi 的 `--tools` 规则：只有出现 `mcp__` 开头的条目时才筛 MCP 工具，例如 `mcp__github__*` 只留 github 服务器的工具。

### 连接

- **stdio 服务器在 agent 的沙箱里运行**：用 pi-mcp 的 `PipeTransport` 自己启动进程；有边界的 agent 套上和终端命令相同的 bwrap 参数（`sandboxArgs`）。工作目录默认是主工作区，相对的 `cwd` 也按主工作区解析；MCP 的 `roots` 报告 agent 的工作区。所以 filesystem 这类服务器同样受工作区边界约束。停止时关 stdin、SIGTERM、再 SIGKILL 整个进程组（pi-mcp 已实现）。
- **HTTP 服务器**：`StreamableHttpTransport`，`fetch` 用和网关相同设置的 undici 代理客户端。网络错误和 408 / 429 / 5xx 重试两次；工具调用本身不重试（服务器可能已经执行了），和 pi 一样。
- **什么时候连**：pi 在会话开始时在后台连接所有启用的服务器，第一次提问最多等 10 秒，而且只等有 `direct` 工具的服务器。CapySpark 相同，只有一处为省内存而不同：只有按需加载工具的 stdio 服务器推迟到第一次需要时（`tool_search`、资源工具、调用它的工具）才启动；stdio 服务器空闲 10 分钟没被调用就停掉，下次需要再启动。
- 服务器通知工具列表变了：新工具加入，撤回的工具不能再调用（下一次请求前追加 `toolsAdded` / `toolsRemoved`）。连接断了显示为断开，下次调用时重连。
- **日志**：服务器的 logging 通知追加到 `<capySparkDir>/mcp.log`（超过 5 MB 轮换为 `mcp.log.1`），格式和 pi 相同；stdio 服务器 stderr 的末尾留在内存里，界面上可以查看。

### 工具怎样到达模型

- **名字**：`mcp__<server>__<tool>`，非法字符换成 `_`，冲突时加哈希后缀（`createMcpToolName`，和 pi 相同）。
- **暴露方式**（服务器的 `exposure`，可以用 `toolExposure` 按工具名或 `*` 模式覆盖）：

  | `exposure` | pi | CapySpark |
  |---|---|---|
  | `direct` | 像内置工具一样声明给模型 | 相同 |
  | `deferred` | 模型先用 `tool_search` 找到，下一次请求才声明 | 相同 |
  | `codemode`（pi 的默认值） | 只能从 codemode 脚本里调用 | CapySpark 没有 codemode，**当作 `deferred`**：用 `tool_search` 找到后直接调用 |
  | `hidden` | 不可调用 | 相同 |

  所以没写 `exposure` 的服务器，在 CapySpark 里是按需加载。现在如果有人在 `mcp.json` 里配了服务器，pi 会自动打开 codemode 来用它们；切换后改为 `tool_search`，这是一处行为变化。
- **`tool_search`**：有按需加载的工具时自动加入。参数 `{ query, limit? }`（默认 8 个），按工具名、工具描述和服务器的 `description` 排序（BM25，和 pi 的工具搜索一样）；找到的工具通过 system 消息的 `toolsAdded` 声明，记录在会话里，这条分支上之后一直可用。
- **资源工具**：有服务器提供 resources 时加入 `list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`，名字和行为同 pi（也同 Codex、OpenCode）：文本给文本，图片给图片，其他二进制存到临时文件、给路径；`ui://` 的 MCP Apps 资源省略。
- **提示词**：有按需加载工具的服务器列在 `mcp_servers` 段，每个一行：怎样使用（先 `tool_search`），以及配置的 `description`，没有时连接后取服务器说明的第一行。内容变化时追加补丁，不动前面的缓存。
- **结果**：用 `toLlmContent` 转成文本和图片；文本超过 20 KB 时去掉中间部分（`limitMcpContent`），完整内容存进 agent 的临时目录，结果里给出路径；`isError` 的结果作为错误结果交给模型。

### 审批

- MCP 工具的 `approval` 是 `review`：“我来审批”下询问，“智能体自审”下由模型审查，和现在对扩展或 MCP 工具的处理一样。
- 服务器声明的 `readOnlyHint`、`destructiveHint` 等只显示在审批卡片上作为参考，不自动放行：这些声明来自服务器，不可信。用户可以在 MCP 设置里把某个服务器或某些工具（同样支持 `*` 模式）设为免审批，存在 `mcp.json` 对应条目的 `approval` / `toolApproval` 字段里（pi-mcp 校验时保留不认识的字段）。
- 边界：stdio 服务器在沙箱里运行；HTTP 服务器不接触本机文件。

### OAuth

- 需要登录的 HTTP 服务器（例如 Sentry）在界面的 MCP 设置里点“登录”。网关用 pi-mcp 的两段式登录：`startMcpSignIn` 给出授权网址，浏览器打开；回调到达本机的 loopback 地址，或者用户把回调网址粘贴回来（`responseFromRedirectUrl`）；然后 `completeMcpSignIn`。界面和厂商登录共用一套（`auth_*` 消息）。
- token 存在 `<capySparkDir>/mcp-auth.json`，格式和 pi 相同，所以在 pi 里登录过的服务器切换后不用重新登录。只有网关读写这个文件，刷新时加锁。
- CapySpark 进程连接 HTTP 服务器时，通过网关请求 `mcp.authorize` 取当前的访问 token，拿不到刷新 token；收到 401 时请网关刷新后重试一次；需要重新登录时在界面上提示。
- **客户端标识**：pi 默认用托管在 pi.dev 的 Client ID Metadata Document 表明自己是 pi（client id `https://pi.dev/oauth/client.json`）。CapySpark 不冒用 pi 的身份，新的登录默认用动态注册（`clientRegistration: "dcr"`，`clientName: "CapySpark"`）；只接受已知客户端的服务器，按 pi 文档的做法在配置里写 `clientId` / `clientName`。已有的登录继续用存着的客户端信息刷新。这是和 pi 的一处差别。

### 界面

- 设置里新增“MCP 服务器”页：列出 `mcp.json` 里的服务器（启用、暴露方式、免审批、是否需要登录）；增、删、改（写回 `mcp.json` 时保留无关内容，和 pi 的 `/mcp` 一样）；登录、退出；“测试连接”（在一个临时的沙箱进程里连一次，列出工具和错误，相当于 `pi mcp list`）。
- agent 设置里选择用哪些服务器（`profile.mcp.servers`）。
- 每个 agent 的连接状态（已连接、工具数、错误、stderr 末尾）随 `meta` 推给打开的标签页。

### 内存

每个 stdio 服务器都是一个独立进程，而且每个用到它的 agent 各有一份。缓解办法：按 agent 选择服务器、按需加载的服务器推迟启动、空闲停止；registry 估算内存时把 agent 的 MCP 子进程算进去（统计进程树的 RSS）。

## 模块（代替 pi 扩展，`capyspark/modules/`）

模块编译在运行时里，不从外部加载：

```ts
interface CapySparkModule {
  name: string;
  enabled(config: CapySparkConfig): boolean;
  tools?(ctx: ModuleContext): ToolDef[];
  promptSections?(ctx: ModuleContext): Promise<Record<string, string | null>>;
  beforeRun?(ctx: ModuleContext): Promise<void>;
  beforeToolCall?(call: ToolCallInfo, ctx: ModuleContext): Promise<{ block: true; reason: string } | undefined>;
  afterToolCall?(call: ToolCallInfo, result: ToolResult<unknown>, ctx: ModuleContext): Promise<Partial<ToolResult<unknown>> | undefined>;
  onSessionStart?(ctx: ModuleContext): void;      // 新会话：清空“本次会话都允许”等
  onEvent?(event: AgentEvent, ctx: ModuleContext): void;
}
```

模块按固定顺序运行，某个模块抛出异常时发 `module_error`；`beforeToolCall` 抛异常等同于拒绝这次调用（和 pi 一致，宁可拦下）。

| 现在（`agent/`） | 运行时 |
|---|---|
| `extension.ts` | `capyspark/modules/index.ts`：按配置启用模块 |
| `approval.ts` | `modules/permission.ts` |
| `terminal.ts`、`terminal-runner.sh` | `tools/bash.ts` 加 tmux 后端；`[read]` / `[write]` / `[edit]` 回显在 `modules/terminal.ts` 的 `afterToolCall` |
| `tools.ts`、`desktop.ts`、`desktop-channel.ts` | `modules/desktop.ts` |
| `workspaces.ts` | `modules/workspaces.ts`：提示词段、`file_read` / `files_changed` 报告 |
| `group.ts` | `modules/group.ts`：只剩提示词段；投递改由服务器发 `inject` |
| （pi 内置的 MCP 扩展） | `modules/mcp.ts`：见“MCP” |
| `server-channel.ts` | `HostClient`（协议里的 `host_request`） |

为什么不做通用扩展系统：不接受用户上传扩展；编译进来的模块有类型检查；我们只需要上面几个钩子。接口的形状和扩展 API 相近，以后真要开放，可以在它外面加加载器。

## 会话文件（`capyspark/session-file.ts`）

### 格式：沿用 pi 的第 3 版

运行时写的文件，`history-store.ts`、测试用例和 pi 都能读；用 pi 时留下的会话，运行时可以直接接着用。

- 第一行：`{ type: "session", version: 3, id, timestamp, cwd }`。
- 每个条目：`{ type, id, parentId, timestamp }`，`id` 是 8 位十六进制（检查不重复），`timestamp` 是 ISO 字符串；消息里的 `timestamp` 是毫秒数。
- 每个新条目都是当前末端（leaf）的子节点，并成为新的末端；父条目总是写在子条目之前。
- 会写的条目：`message`（system、user、assistant、toolResult）、`custom_message`、`custom`、`compaction`、`context_edit`、`model_change`、`thinking_level_change`。
- 只读的条目：`branch_summary`、`label`、`session_info`、`usage`（pi 写的旧会话里可能有）。第 2 版文件读入时把 `hookMessage` 角色当作 `custom`。
- 文件名 `<ISO 时间，: 和 . 换成 ->_<uuidv7>.jsonl`；第一次有 user 或 assistant 消息时才创建文件（`wx`）。
- 每个条目同步追加一行。`entry_appended` 和 `message_end` 都在写盘之后才发，所以 bridge 收到事件时文件里一定已经有这一条；`get_entries` 照常提供，但不再是靠巧合成立的屏障。

### 位置和接续

- 目录和现在相同：`main` 用 `<capySparkDir>/sessions/--<cwd>--/`（随 `pi/` 改名为 `capyspark/` 一起移动），其他 agent 用 `agents/<id>/sessions/`，群成员用 `groups/<gid>/members/<aid>/sessions/`。
- 接续：取目录里修改时间最新、文件头能解析的会话。**和 pi 不同**：有独立会话目录时不再按文件头的 `cwd` 过滤（目录本身已经只属于这个 agent），所以改了主工作区也能接上原来的会话；工具一律用这次启动的工作目录，和文件头不同时补丁 `cwd` 段。
- 新会话：`new_session` 命令，或会话目录被移到回收站后（群组的“新话题”、删除 agent）目录里找不到会话。

### 从末端重建上下文

1. 从末端沿 `parentId` 走到根，得到当前分支。
2. 分支上有 `compaction` 时：从最后一次压缩开始，先是它保存的 system 消息和摘要，然后是 `firstKeptEntryId` 到压缩之间的条目，再是压缩之后的全部条目。
3. 对每个目标只应用最新的 `context_edit`（`replacement: null` 表示从上下文里去掉）。
4. 条目变成消息：`message` 原样；`custom_message` → `custom`；`compaction` → system 消息 + `compactionSummary`；`branch_summary` → `branchSummary`；其他条目不进上下文。
5. 模型和思考级别取分支上最后的 `model_change` / `thinking_level_change` / assistant 消息。

### 内存

pi 把整个会话的条目留在内存里。原设计是只保留条目索引和当前上下文。实现时先做了占内存最多的部分：条目仍都在内存里，但模型不会再看到的图片被换成一行文字（文件里不变）——被截图裁剪掉的截图（裁剪直接改上下文里的消息，和会话文件的条目是同一个对象），压缩之前的条目和被 `context_edit` 替换的条目里的图片（打开会话时和每次压缩后，`SessionFile.releaseImages`）。文字条目通常不大，以后需要时再改成索引。

## 上下文压缩和截图（`capyspark/compaction.ts`）

### 压缩

参数和算法照搬 pi：

- **阈值**：`上下文 token > contextWindow − reserveTokens`，`reserveTokens` 默认 16384。token 数取上一条回复的用量；那条回复出错、用量为 0 或上下文被编辑过时，改用估算（字符数 / 4，一张图按 4800 个字符算）。
- **检查时机**：运行开始前、每两轮之间（`prepareRequest`）、运行结束后。
- **切分点**：从最新的消息往前累加，直到 `keepRecentTokens`（默认 20000），再找最近的合法切分点：user、assistant、custom、摘要消息都可以，**toolResult 不行**（不能把工具调用和结果分开）。切点在一轮中间时，这一轮的前半段单独摘要，两份摘要拼在一起。
- **摘要请求**：系统提示词 “You are a context summarization assistant…”；输入是序列化的对话（`[User]: …`、`[Assistant]: …`、`[Assistant tool calls]: …`、`[Tool result]: …` 截到 2000 字符，不含思考）、上一次的摘要（有的话）；输出固定结构：Goal、Constraints & Preferences、Progress（Done / In Progress / Blocked）、Key Decisions、Next Steps、Critical Context。回复被截断或包含工具调用都算失败。
- **文件清单**：收集 read、write、edit 的 `path`，只读过的和改过的分开，附在摘要后面（`<read-files>`、`<modified-files>`），也存在条目的 `details` 里，下次压缩时累加。
- **溢出恢复**：模型报上下文溢出时，隐藏这次失败的回复、压缩、重试一次；再失败就报错结束。
- **事件**：`compaction_start { reason }`、`compaction_end { reason, result?, errorMessage? }`。

### 截图裁剪（新增）

agent-design.md 列的已知限制：截图一直留在上下文里，占 token，也让会话越来越大。运行时在 `transformContext` 里裁剪（`releasePrunedScreenshots`），改的是内存里的上下文，会话文件不变：

- 保留最近 3 张工具结果里的图片，更早的换成一行文字：“[Earlier screenshot removed to save context. Take a new screenshot if you need to see the screen.]”。
- 为了不让每张新截图都改变请求的前缀、破坏提示词缓存，按批裁剪：图片数达到 6 张时一次裁到 3 张。
- 用户自己附带的图片不裁，直到被压缩进摘要。

### 以后：图片移出会话文件

截图现在以 base64 存在会话文件里。以后可以把图片写进 `history-images/<sha256>.<ext>`（`history-media.ts` 已经在用这个目录），会话里只存引用。这会改变文件格式，`history-store.ts` 要一起改，所以放在最后一个阶段，并在会话头里加标记。

## 协议（`lib/agent/capyspark-protocol.ts`）

### 分帧和记录

stdin / stdout 上的 JSONL，只按 LF 分行（JSON 字符串里可能有 U+2028 / U+2029），stdout 只写协议记录，遵守背压。记录格式尽量沿用 pi，`pi-process.ts` 的解析代码大部分可以复用：

| 方向 | 记录 | 说明 |
|---|---|---|
| 服务器 → 运行时 | `{ id, type: <命令>, … }` | 命令 |
| 运行时 → 服务器 | `{ type: "response", id, command, success, data \| error }` | 命令的答复，和 pi 相同 |
| 运行时 → 服务器 | `{ type: <事件名>, … }` | 事件，和 pi 相同 |
| 运行时 → 服务器 | `{ type: "host_request", id, request: HostRequest }` | 运行时向服务器的请求（新增） |
| 服务器 → 运行时 | `{ type: "host_response", id, ok, data \| error }` | 请求的答复（新增） |
| 双向 | `{ type: "host_cancel", id }` | 取消还没答复的请求（新增） |
| 运行时 → 服务器 | `{ type: "ready", protocol: 1, version }` | 启动完成（新增），不再用第一次 `get_state` 兼作就绪等待 |

### 命令

| 命令 | 字段 | 答复 | 说明 |
|---|---|---|---|
| `init` | `config: CapySparkConfig` | 状态 | 启动后的第一条命令，见下节 |
| `configure` | `config` 的部分字段 | 状态 | 运行中可改的配置，下一轮生效 |
| `prompt` | `message`、`images?`、`streamingBehavior?`、`budget?` | `disposition` | 同 pi，多了 `budget` |
| `inject` | `messages`、`deliver`（`context` / `followUp`）、`budget?` | — | 代替 `/anywhere-group-sync` |
| `abort` | — | — | 等完全停下才答复 |
| `clear_queue` | — | — | |
| `new_session` | — | 状态 | |
| `set_model` | `provider`、`modelId` | 模型 | 运行时向网关取模型元数据，写 `model_change` 条目；思考级别按新模型截断 |
| `set_thinking_level` | `level` | — | |
| `compact` | `instructions?` | — | 手动压缩 |
| `get_state` | — | `sessionFile`、`sessionId`、`model`、`thinkingLevel`、`status` | |
| `get_entries` | `since?` | `entries`、`leafId` | 同 pi，history 刷新用 |

不再需要：`extension_ui_response`（由 `host_response` 代替）。原计划由运行报告和网关代替的 `get_session_stats`、`get_last_assistant_text`、`get_available_models` 仍然保留：pi 还在，bridge 对两个引擎走同一条路径；CapySpark 的 `get_available_models` 问网关。

### 运行时向服务器的请求

把现在 `SERVER_TITLE_PREFIX` 和 `APPROVAL_TITLE_PREFIX` 的各种用途变成有类型的请求：

实现的形状（`lib/agent/capyspark-protocol.ts`）：

```ts
type HostRequest =
  | { kind: "permission"; toolCallId: string; toolName: string; args: unknown;
      reason: "approval" | "boundary" | "app"; title: string; choices: PermissionChoice[] }
  | { kind: "server"; request: ServerRequest }   // approval-shared.ts 的 ServerRequest：acquire、saw、opened、
                                                 // file_read、files_changed、check_write、group_sync、group_context
  | { kind: "dialog"; … };                       // 只有 PiProcess 用：pi 扩展的其他对话框
type HostReply = { choice } | { server: ServerReply } | { value?, confirmed? } | { cancelled: true };
```

- 原设计把每种服务器请求拆成单独的 `kind`（`desktop.acquire`、`files.read`……）。实现时保留了扩展已经在用的 `ServerRequest` / `ServerReply`（`approval-shared.ts`），包在一个 `server` 类里：registry 的 `serverRequest` 对两个引擎是同一段代码，CapySpark 的桌面、文件记录和群组模块发的请求和扩展完全相同。
- `group_sync` 保留：bridge 投递群消息时先用它取出等待的消息，再发 `inject`（pi 仍走 `/anywhere-group-sync`）。
- 运行被中止时，运行时对所有未答复的请求发 `host_cancel`；服务器收起对应的审批卡片、退出桌面排队。反过来，服务器在接管桌面、重启时也可以取消请求，运行时把它当作拒绝。
- `ui.notify` 之类只是显示一条提示的，作为事件发出，不需要答复。

### CapySparkConfig

现在 agent 的配置分散在 pi 的命令行参数和十几个 `ANYWHERE_*` 环境变量里。运行时改为一个对象，由纯函数 `buildCapySparkConfig(profile, paths, launch)` 生成（放在 `lib/agent/profile.ts`，和 `buildPiArgs` 并列，同样用单元测试钉住 `main` 的路径）：

```ts
interface CapySparkConfig {
  protocol: 1;
  agent: { id: string; name: string; groupId?: string };
  gateway: { socket: string; token: string };   // 模型网关；token 只经 stdin 传入
  paths: { stateDir: string; capySparkDir: string; sessionDir: string; settingsFile: string;
           terminalDir: string; tmp: string; home: string };
  session: { mode: "continue" | "open" | "new"; file?: string };
  cwd: string;
  workspaces: LaunchWorkspace[];
  boundary: { mode: BoundaryMode; allowedApps: string[]; sandbox: boolean };
  desktop: { mode: "shared" | "dedicated" | "none"; display?: string };
  model?: { provider: string; id: string };
  thinking: ThinkingLevel;
  instructions?: { mode: "append" | "replace"; text: string };   // 直接带正文，不再写 instructions.md
  tools: ToolSelection;
  skills: { dirs: string[]; installed: boolean };
  contextFiles: boolean;
  mcp: { servers?: string[] };                  // 不设：全部启用的服务器
  limits: { maxTurnsPerRun?: number };          // 不设：不限
  compaction?: { reserveTokens?: number; keepRecentTokens?: number };   // 不设：用 settings.json，再不设用 pi 的默认值
  retry?: { maxRetries?: number; baseDelayMs?: number };
}
```

- 通过 `init` 命令传入，不写临时文件，也没有环境变量长度的问题。
- `DISPLAY` 和 UTF-8 locale 仍然通过进程环境传（xdotool、ImageMagick、终端需要）；其余 `ANYWHERE_*` 变量运行时不读。
- CapySpark 进程的环境和现在给 pi 的相同：服务器的完整环境（去掉 `NODE_ENV`，加上 `DISPLAY` 和 UTF-8 locale），Agent 终端的 tmux 会话也用它启动。按已确定的决定，写在环境变量里的厂商 Key 和云凭据变量不去掉，agent 写的脚本可以照常使用；只有 `auth.json` 和 OAuth token 不进 CapySpark 进程（它们只在网关里）。
- `configure` 可以改：模型、思考级别、指令、工具、技能、上下文文件、群组上下文、MCP 服务器选择、轮数上限。只有改变进程环境或沙箱挂载的项（桌面、工作区、边界）仍要重启。`needsRestart` 相应缩小。

## 服务器端的改动

- **`ModelGatewayProcess`**（`lib/agent/model-gateway.ts`）：服务器第一次需要模型时启动网关，等它就绪，崩溃后重启（运行中的模型请求以可重试错误结束，由运行时的自动重试接上）；给每个运行时生成 token；接收 `usage` 事件。服务器关闭时一起停止。
- **模型列表和设置页面**：`get_available_models` 和厂商设置、登录都改由服务器问网关（见“界面：厂商设置和登录”），开发期间 pi agent 和 CapySpark 共用。
- **`AgentProcess` 接口**：`start()`、`request(command)`、`onEvent`、`onHostRequest`、`stop()`。
- **`PiProcess` 先适配到这个接口**（只在开发期间存在）：在它内部把 `extension_ui_request` 的标题前缀解析成 `HostRequest`，把 `get_session_stats` 相减和 `get_last_assistant_text` 拼成 `RunReport`。这样 bridge 只认一套接口，开发期间两个引擎走同一条代码路径，切换时删掉 `PiProcess` 就行，bridge 不用再改。
- **`CapySparkProcess`**：启动 `build/capyspark/worker.mjs`，等 `ready`，发 `init`。停止方式和现在一样：关 stdin，SIGTERM，3 秒后 SIGKILL。
- **`AgentBridge`**：按服务器的 `ANYWHERE_ENGINE` 选择进程（`agentEngine()`：默认 CapySpark，`pi` 切回 pi），所有 agent 用同一个引擎；删除 pi 时这个变量一起删除。群组投递改为 `inject`；审批卡片由 `HostRequest` 生成。transcript、history 刷新、图片投影不变。
- **`AgentProfile`** 增加 `limits?: { maxTurnsPerRun?: number }` 和 `mcp?: { servers?: string[] }`，`normalizeProfile` 校验（轮数是 1 到 10000 的整数）；agent 设置界面加“每次运行最多轮数（留空不限）”和 MCP 服务器选择。不加引擎字段：引擎是全局的，切换时一起换。
- **状态目录**：`piAgentDir()` 改名为 `capySparkDir()`，读 `ANYWHERE_CAPYSPARK_DIR`（兼容 `ANYWHERE_PI_AGENT_DIR`）；切换版本第一次启动时把 `pi/` 改名为 `capyspark/`（见“CapySpark 目录”）。
- **内存估算**：`memoryBudget()` 按引擎给出：CapySpark 每个 agent 160 MiB（空闲实测约 60 MB，加上上下文、工具输出和图片），`base` 加 128 MiB 给网关；pi 仍是 300 MiB。MCP 子进程没有单独估算，由启动前对可用内存的检查（`hasRoomFor`）覆盖。
- **界面文案**：设置页里提到 pi 的说明（“pi 默认的工作方式说明”“pi 的技能目录”）在切换时改成 CapySpark。README、`CLAUDE.md`、`AGENTS.md` 和 `docs/` 里关于 pi 的说明同时更新。

## 测试

新增 `npm run test:capyspark`，匹配 `scripts/test-capyspark-*.ts` 和 `capyspark/*.test.ts`；README 部署前的检查列表加上它。

| 测试 | 内容 |
|---|---|
| loop | 用 pi-ai 的 `fauxProvider` 脚本化回复：事件顺序；插话和排队（一次一条）；并行和顺序工具；`tool_execution_end` 按完成顺序、toolResult 按调用顺序；`length` 停止；流式中途和工具执行中途中止；`terminate`；轮数上限（不设时不限，设了在第 N 轮后停下）；预算 |
| 会话层 | 自动重试（次数、间隔、失败回复被隐藏）；溢出后压缩重试一次；`inject` 三种投递在空闲和运行中的行为；运行报告的用量含被中止的回复 |
| 工具 | edit 的精确 / 模糊 / 多处 / 重叠 / 无变化；read 的分页和图片；bash 直接后端的截断、退出码、超时、中止；grep / find 的 Node 后备实现和 `rg` / `fd` 输出一致 |
| 会话文件 | 运行时写的文件用 `history-store.ts` 读出预期内容；pi 写的会话（fixtures）能接续；`context_edit` 和压缩后的上下文重建；父条目先于子条目 |
| 提示词和技能 | 各段顺序；替换模式保留 anywhere 段；技能段格式和 `/skill:` 展开与 pi 逐字相同 |
| 配置 | `buildCapySparkConfig` 对 `main` 的路径和默认值（对应 `test-agent-profile.ts` 对 `buildPiArgs` 的要求） |
| 一致性 | `scripts/conformance-capyspark.ts`：同一组 `PLAN:` 场景（`mock-llm.mjs`）分别用 pi 和 CapySpark 跑，把 `toUiEvent` 之后的事件和会话条目去掉 id、时间、耗时后比较；已知差异列在白名单里。pi 的结果在 R0 录下来存为测试数据，删除 pi 之后仍然拿它比较 |
| 厂商请求一致 | `scripts/capture-llm.mjs` 记录收到的 HTTP 请求，并按 `openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai` 四种 API 各回一个最小的合法流。`models.json` 里给每种 API 配一个指向它的 provider，同一段带工具调用、图片、思考级别的对话分别经 pi 和“运行时 + 网关”发送，比较请求体和请求头（去掉 id、时间，以及 User-Agent 和署名头）。这一项确认思考参数、缓存和会话亲和字段、工具声明、system 消息的合并方式、图片缩放都和 pi 一样；另外检查 User-Agent 是 CapySpark 的、没有署名头 |
| 网关 | `providers.list` / `models.list` 和直接创建的 `ModelRuntime` 结果相同；`auth.json` 和 OAuth token 不进入 CapySpark 进程，而 CapySpark 进程和 Agent 终端的环境变量和现在给 pi 的相同；用 `registerNativeProvider` 注册一个假的 OAuth provider，走一遍提示和通知的转发、取消；网关重启时进行中的请求以可重试错误结束 |
| CapySpark 目录 | `pi/` 改名为 `capyspark/` 并留下符号链接；`settings.json` 里各键的读取和 profile 优先；`AGENTS.md`、`SYSTEM.md`、`APPEND_SYSTEM.md` 进入提示词的位置和优先级；`skills/` 在 `installedSkills` 下加载 |
| MCP | 用 pi-mcp 的内存传输（`@earendil-works/pi-mcp/testing`）测：配置校验和跳过坏条目；工具命名和冲突；四种 `exposure`（`codemode` 当 `deferred`）和 `toolExposure`；`tool_search` 加入声明后在分支上保留；资源工具；20 KB 截断和完整内容的文件；免审批设置；profile 的服务器选择和 `mcp__` 筛选规则。再用一个小的 stdio 服务器脚本测：在 bwrap 里启动、`roots`、延迟启动、空闲停止、进程组被杀干净。OAuth 用一个假的授权服务器测两段式登录和粘贴回调网址，以及 `mcp-auth.json` 和 pi 的格式兼容 |

`mock-llm.mjs` 不用改：网关同样通过 pi-ai 的 `openai-completions` 请求它。

## 实施阶段

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| R0 准备 | `capyspark-protocol.ts`；`AgentProcess` 接口，`PiProcess` 适配成 `HostRequest` 和 `RunReport`；一致性测试框架，先录下 pi 的结果；技能目录的边界修正 | 现有测试全过；bridge 不再解析标题前缀 |
| R1 网关 | `gateway.ts`（`ModelRuntime`、HTTP 代理和超时设置、llama.cpp provider）、`ModelGatewayProcess`、网关协议；设置页面改为网关驱动：厂商列表、API Key 和附加配置、OAuth 登录；`get_available_models` 改问网关 | 网页上能完成一个 OAuth 登录（例如 GitHub Copilot 的设备码）和一个带附加配置的 Key（例如 Cloudflare）；现有的 pi agent 直接用上这些凭据；网关列出的可用模型和 pi 的 `get_available_models` 相同 |
| R2 内核 | loop、会话层、`llm.ts`、会话文件、系统提示词（含 CapySpark 目录里的 `AGENTS.md` / `SYSTEM.md` / `APPEND_SYSTEM.md`）、技能、read / write / edit / ls / grep / find、bash 直接后端、轮数上限；用进程内的网关实现（`fauxProvider`）在测试进程里跑 | `test:capyspark` 覆盖“测试”表的前五行 |
| R3 进程 | `worker.ts`、打包、`CapySparkProcess`、`ANYWHERE_ENGINE` 开关；运行时连接网关；tmux 终端后端；权限管线（边界、审批、审查模型）；自动重试；压缩；图片缩放；`settings.json` 的读取；实测内存 | 厂商请求一致性测试通过；在 `ANYWHERE_ENGINE=capyspark` 的服务器上，一个没有桌面的 agent 能完成 mock 场景和真实模型的任务 |
| R4 模块 | 桌面工具和租约、工作区文件记录和 `check_write`、群组 `inject`、运行预算（含网关里的群组预算）、截图裁剪、`configure`；agent 设置里的轮数上限 | 一致性测试除白名单外全部一致；在 `ANYWHERE_ENGINE=capyspark` 下，桌面、群组、工作区、审批的完整流程都能走通 |
| R5 MCP | `modules/mcp.ts`（配置、连接、沙箱里的 stdio 服务器、四种暴露方式、`tool_search`、资源工具、截断、审批）；网关的 `mcp.*` 请求和 OAuth 登录；“MCP 服务器”设置页和 agent 的服务器选择 | 用 `mcp.json` 配一个 stdio 服务器（在沙箱里运行）和一个要 OAuth 的 HTTP 服务器，`direct`、`deferred`（含 `codemode`）、`hidden` 和资源工具都能用；在 pi 里登录过的服务器不用重新登录 |
| R6 切换，删除 pi agent | 一个版本里同时完成：所有 agent（包括 `main` 和群成员）改用 CapySpark；`pi/` 改名为 `capyspark/`；删除 `agent/`、`PiProcess` 和 `pi-process.ts`、`buildPiArgs`、`ANYWHERE_PI_CLI`、`ANYWHERE_ENGINE`、标题前缀常量、`verify-pi-team.ts`，`test-agent-profile.ts` 里钉 pi 参数的部分换成钉 `CapySparkConfig`；界面文案和文档里的 pi 改成 CapySpark；`typebox` 加为直接依赖（现在是被 pi 间接带进来的） | 全部测试通过；已有的会话（`main`、其他 agent、群成员）切换后直接接续；代码里不再有启动 pi 进程的路径。pi-ai、pi-coding-agent（`ModelRuntime`）、pi-mcp 作为库保留 |
| R7 改进 | 图片移出会话文件；按需再考虑其他 | — |

R1 不依赖 CapySpark 本身，先做的好处是：OAuth 订阅登录、完整的厂商设置马上对现有的 pi agent 生效，网关也在真实使用中先跑稳。R2 到 R5 期间 pi 照常给用户用，CapySpark 只在开发和测试的服务器上运行。

粗略规模：loop 约 400 行，会话层约 600 行，工具约 1000 行（不含搬过来的桌面和终端代码），会话文件和压缩约 800 行，协议、进程和配置约 500 行，网关约 700 行（含 llama.cpp provider 的移植），MCP 约 1500 行，合计约 5500 行 TypeScript，另加测试和设置页面的改动。

## 风险

- **模型表现变化**：模型的表现很大程度取决于提示词和工具描述。第一版的工具描述、提示词片段、压缩提示词照搬 pi（MIT），只换掉开场白，再按一致性测试和实际使用逐步调整。
- **模糊匹配的边界情况**：pi 的 edit 模糊匹配有不少细节（匹配到时整行替换、保留原换行符）。只有编译后的代码可参考，需要自己补足测试用例。
- **继续依赖 pi-ai 和 pi 的 `ModelRuntime`**：这是为了厂商兼容和 pi 一致而有意保留的。`ModelRuntime` 虽然是公开导出，但 pi 的主要产品是命令行工具，这个接口可能随版本变化。对策：pi-ai 和 pi-coding-agent 一起钉版本、一起升级；只有 `gateway.ts` 用到它；每次升级跑厂商请求一致性测试和 `test-providers.ts`。万一以后不能用了，只需在网关里换实现，运行时和网关之间的协议不变。
- **网关是单点**：网关崩溃时所有 agent 的模型请求都会失败。服务器负责重启它，进行中的请求按可重试错误由运行时自动重试；网关进程只做模型调用，不跑工具，出问题的面比 pi 进程小。
- **pi 没有导出的部分要移植**：HTTP 代理和超时设置（约 30 行）、llama.cpp provider（约 300 行）。升级 pi 时对照它们的源码检查一遍，这两处写进升级清单。
- **会话格式由我们维护**：以后 pi 改格式不再影响我们，但我们的改动要同时改 `history-store.ts`。格式的子集在本文“会话文件”一节写明，测试里交叉验证读写两边。
- **开发期间两套引擎并存**：bridge 先统一到 `AgentProcess` 接口（R0），把差异关在两个进程类里；切换时只删 `PiProcess`。
- **一次切换没有灰度**：所有 agent 在同一个版本里换引擎。对策：R3 起在 `ANYWHERE_ENGINE=capyspark` 的服务器上长期试用；切换前一致性测试和厂商请求一致性测试必须全部通过；改名时留一个 `pi → capyspark` 的符号链接，需要回退到旧版本时，旧版本仍能找到配置和会话（会话格式本来就相同），之后的版本再删掉这个链接。
- **MCP 的编排是重写的**：协议层由 pi-mcp 负责，但配置合并、暴露方式、`tool_search`、资源工具这一层是照 pi 的行为重写的，可能有细节不同。对策：按 pi 的 `docs/mcp.md` 逐条写测试；有差别的地方（`codemode` 当 `deferred`、OAuth 客户端标识、延迟启动和空闲停止）在本文写明。
- **订阅服务可能只认已知的客户端**：客户端标识换成了 CapySpark 的（见“请求参数”），有的 OAuth 订阅服务也许会拒绝不认识的客户端名。对策：R1 里对每个 OAuth 厂商（Claude Pro/Max、ChatGPT、Codex、Copilot、OpenRouter、xAI、Kimi Code、Meta、Radius）用 CapySpark 的标识各走一遍登录和一次请求，结果记在本文；被拒绝的厂商再单独讨论。GitHub Copilot 和 Anthropic OAuth 由 pi-ai 发它们要求的固定标识，不受影响。
- **MCP 服务器的内存**：stdio 服务器每个 agent 各起一份，agent 多时可能比 CapySpark 进程本身还占内存。缓解办法见“MCP”的“内存”一节；registry 把它们算进 agent 的内存估算，机器满时照样排队或停掉空闲 agent。

## 已确定的决定

1. **名字**：新的 agent 叫 CapySpark。代码目录 `capyspark/`，状态目录 `<stateDir>/capyspark/`，开场白以 “You are CapySpark” 开头，界面文案里的 pi 改成 CapySpark。
2. **原 pi 目录里的用户文件照样读**：`.anywhere/pi/` 改名为 `.anywhere/capyspark/`，`AGENTS.md`、`SYSTEM.md`、`APPEND_SYSTEM.md`、`skills/`、`mcp.json`、`settings.json` 按 pi 的规则读取（见“CapySpark 目录”）；扩展、提示模板、主题不读。
3. **做 MCP**：放在 R5，见“MCP”。
4. **开发完成后一次切换**：开发期间 pi 照常工作；全部阶段完成后所有 agent 一起切到 CapySpark（R6）。pi agent 在应用层对照全部一致之后删除。pi-ai、pi-coding-agent 的 `ModelRuntime` 和 pi-mcp 作为库保留，为了厂商兼容一致。
5. **每次运行的轮数上限**：默认不限，是 agent 的参数，用户在 agent 设置里自己填（`profile.limits.maxTurnsPerRun`）。
6. **客户端标识不沿用 pi 的**：User-Agent 是 `CapySpark/<版本> (…)`，不带署名头，厂商 OAuth 登录以 CapySpark 的名字登记，MCP 的 OAuth 用 CapySpark 的名字动态注册（见“请求参数”和“MCP”）。
7. **不从 agent 的环境里去掉凭据变量**：服务器的完整环境照旧传给 CapySpark 进程和 Agent 终端，和现在一样；存储的凭据（`auth.json`、OAuth token）只在网关里。

## 待决定的问题

1. **提示词里是否加日期**：pi 不加。桌面任务（日程、文件按日期整理）可能需要；加了会让每天第一次请求的提示词缓存失效，但用补丁消息的话影响很小。

## 实现记录

### 进度

| 阶段 | 状态 |
|---|---|
| R0 准备 | 完成（`AgentProcess`、`PiProcess` 适配、技能目录的边界修正） |
| R1 网关 | 完成（网关进程、设置页的厂商列表、Key 和订阅登录） |
| R2 内核 | 完成 |
| R3 进程 | 完成（`worker.ts`、esbuild 打包到 `build/capyspark/`、权限管线、终端后端、重试、压缩、图片缩放） |
| R4 模块 | 完成（桌面、工作区、群组 `inject`、运行预算、截图裁剪） |
| R5 MCP | 完成 |
| R6 切换，删除 pi agent | 完成：CapySpark 是唯一的引擎，`pi/` 改名为 `capyspark/`；`agent/` 扩展、`PiProcess`、`buildPiArgs`、`ANYWHERE_ENGINE`、`ANYWHERE_PI_CLI`、标题前缀常量、`verify-pi-team.ts` 已删除，CapySpark 还在用的 `agent/` 代码移到了 `capyspark/`（`x11.ts`、`terminal.ts`、`terminal-runner.sh`、`workspace-guide.ts`）。`typebox` 不需要直接依赖（CapySpark 不直接用它） |
| R7 改进 | 未开始 |

### 和原设计不同的地方

- **主机请求**：服务器请求没有拆成 `desktop.*`、`files.*`、`group.*`，而是把扩展已有的 `ServerRequest` 包进 `HostRequest` 的 `server` 类（见“运行时向服务器的请求”）。
- **注入消息**：`deliver` 只有 `context` 和 `followUp` 两种（见“注入消息”）。
- **群组预算**：不在网关拦截，而是每次运行带上这一轮剩下的预算（`GroupManager.remainingBudget`），CapySpark 在达到预算的那一轮之后结束运行（`stopReason: "budget"`）；pi 没有这个参数，仍然只在两次运行之间检查。
- **保留的命令**：`get_session_stats`、`get_last_assistant_text`、`get_available_models` 仍在，两个引擎共用 bridge 的同一条路径。
- **内存**：网关打包时 npm 包不打进去。把 pi-coding-agent 一起打包并摇树并没有去掉 pi-tui、pi-mcp 等（包的入口有副作用），反而让它自己的嵌套依赖（如 minimatch）解析到错误的版本，所以网关实测 125 MB，而不是估计的 95 MB。CapySpark 进程空闲 59–62 MB。会话条目仍都在内存里，但模型不会再看到的图片会被释放（见“会话文件”的“内存”）。
- **凭据变化**：在聊天里保存 API Key 或自定义模型、在设置页登录厂商之后，网关重读 `auth.json` / `models.json`，所有 CapySpark agent 刷新模型列表，不再重启（pi 仍然重启保存的那个 agent）。
- **`configure`**：命令已有，但 bridge 还没有用它：改了需要重启的 profile 字段（`needsRestart`）时，CapySpark 和 pi 一样带着同一个会话重启（空闲时立即，否则等这一轮结束）。改用 `configure`、缩小 `needsRestart` 留到以后。
- **MCP**：
  - CapySpark 进程能拿到的 MCP 配置和 token 限于它的 agent 选的服务器：选择随网关 token 登记（`issueToken` 的 `mcpServers`），网关重启后随 token 重新登记。
  - “测试连接”在有 bubblewrap 时在一个临时沙箱里启动 stdio 服务器（相当于 `confirm` 边界、没有工作区：主目录只读、状态目录隐藏、私有 `/tmp`），没有时直接在网关里启动，结果和界面会说明。
  - 不用 pi 的 pi.dev 客户端元数据文档登录（客户端标识是 CapySpark 的）：在 pi 里用那种方式登录过的服务器，access token 过期后要在 CapySpark 里重新登录一次；动态注册或配置了客户端的照常刷新。
  - `!command` 的值异步执行（pi 是阻塞的），一个慢命令不会卡住所有 agent 的模型流。网页上不能写入新的 `!command` 值，和 API Key 的规则一样；字面的密钥类值回到浏览器时显示为 `••••••`，保存时保留原值。
  - 工具全部隐藏的服务器不连接；资源工具取它能到达的服务器里最宽的暴露方式（pi 的规则），除非这些服务器都免审批，否则要审批；`tool_search` 不需要审批。用 `tool_search` 声明过的工具在重启后仍然声明（pi 不会）。
  - 还没做：每个 agent 的连接状态和 stderr 末尾随 `meta` 推给界面；registry 的内存估算单独计入 MCP 子进程；审批卡片显示服务器的 `readOnlyHint` / `destructiveHint`。

### 一致性测试

“测试”表里的两项一致性测试已经实现，pi 的结果录成测试数据，删除 pi 之后照样能比较（录制时用 `--record`，需要 pi）：

- **厂商请求**（`scripts/test-capyspark-requests.ts`、`scripts/capture-llm.mjs`，数据在 `scripts/fixtures/capyspark-requests/`）：Chat Completions、Responses、Anthropic Messages、Gemini 和一个类似 OpenRouter 的目标，请求体和请求头与 pi 相同；只遮掉系统提示词和工具说明的文字（工具名、顺序、schema 结构、`strict` 照样比较）。另外确认 User-Agent 是 CapySpark 的、没有署名头。没有白名单。
- **事件和会话**（`scripts/test-capyspark-conformance.ts`，数据在 `scripts/fixtures/capyspark-conformance/`）：七个 `PLAN:` 场景（文字回答、写后读、编辑、bash、出错的工具、并行调用、用户审批），比较 `toUiEvent` 之后的事件、原始事件、会话条目、history 页、最后的回答和留下的文件。白名单：grep / find / ls 只在 CapySpark 的完整工具集里；pi 的系统提示词有介绍 pi 文档的一段；bash 结果的 `details` 形状不同（界面和模型都不读）；`agent_settled` 只有 CapySpark 有。

它们找出并修好的差异：User-Agent 的格式（`node/v22.x`）；用户附带图片的说明文字（原始尺寸、格式转换）和放不下的图片；回复上记录请求的思考级别；read、bash、edit、write 声明 `constrainedSampling`。

还没覆盖的小差异：关掉图片自动缩放时，pi 仍会把 BMP 等格式转成 PNG，CapySpark 不处理；排队中的消息里的图片，pi 在送出时缩放，CapySpark 在排队时缩放。

### 和 pi 的现场对照（agent loop、队列、中断、会话层）

`capyspark/pi-parity.test.ts` 在同一个进程里同时跑 pi 自己的 `AgentSession`（用 pi-coding-agent 的 SDK 建，内存里的会话和设置）和 CapySpark 的 `AgentSession`，两边接同一个脚本化模型（pi-ai 的 faux provider），比较事件序列和会话条目。动作在固定的时点发生（工具里、模型请求里、事件回调里），两边看到的时机相同。33 个场景：

- **双层循环**：工具调用接着请求、并行调用按完成顺序结束而结果按调用顺序、`sequential` 工具、`terminate`、`length` 截断的调用、未知工具和参数错误、工具抛错。
- **双队列**：插话（steering）在工具执行中、在请求中、在压缩中到达；排队（follow-up）等到 agent 要停时才进入；两种队列都试了 `one-at-a-time` 和 `all`；插话先于排队；运行快结束时才到的消息。
- **中断**：模型输出中、工具执行中（含并行批次、顺序批次、带着插话）、重试等待中、重试的请求中、两轮之间的压缩中中止；中止后排队的消息留着。
- **会话层**：可重试的错误重试并隐藏失败的回复、重试用完、重试后换成不可重试的错误、不可重试的错误后接着处理排队消息、上下文溢出压缩后重试一次、第二次溢出放弃、输出被截断的回复压缩后重试、两轮之间按阈值压缩。

对照找出并修好的差异（都改成和 pi 一致）：

1. 工具执行中被中止时，pi 不在这一轮结束：它照常取一次插话，再发下一次请求，由已中止的信号得到一条 `aborted` 回复后结束。CapySpark 原来在 `turn_end` 后立即结束。已中止的请求现在两边都记作 “This operation was aborted”（pi 的 ModelRuntime 的说法）。
2. 第二轮起，压缩和系统消息补丁在 `turn_start` 之前做（pi 的 `prepareNextTurn`），补丁排在插话之前；压缩期间到达的插话在压缩后立即补取（只在这一轮还没取到插话时）。CapySpark 原来先发插话、再在请求前压缩。循环的钩子从 `beforeRequest` 改为 `prepareNextTurn`。
3. 队列列表（`queue_update`）在排队的消息真正开始（`message_start`）时才去掉它，按文字匹配，先查插话再查排队；原来是在被循环取走时。
4. `auto_retry_end { success: true }` 在重试后第一条不是错误的回复结束时发出（pi 的行为），而不是整个运行结束时；重试后遇到不可重试的错误，发 `auto_retry_end { success: false }`；中止时还在重试则发 “Retry cancelled”。
5. 运行结束时队列里还有消息：像 pi 的 `agent.continue()`，先按插话的模式取插话（这一次不再在开头取插话），没有插话才取排队，排队的消息留给循环在要停时取。原来是一次把插话和排队都取出。
6. 上下文溢出的“压缩后重试一次”按用户消息计（pi 的 `_overflowRecoveryAttempted`），不再按整个运行计；补上了 pi 的“输出被上下文截断（`isRecoverableLength`）”的同样处理，以及成功回复本身已超出窗口时只压缩不重试；失败时的提示文字和 pi 相同。
7. 自动压缩失败时的提示用 pi 的说法（“Auto-compaction failed: …” / “Context overflow recovery failed: …”），被中止的压缩不带错误。
8. 工具结果带上工具自己的 `usage`（pi 的结果消息有这个字段）。

### 中断和重连（真实进程）

`scripts/test-capyspark-process.ts` 用真实的网关、CapySpark 进程和 mock 模型测：

- **网关在请求中途死掉**：请求以“temporarily unavailable”的可重试错误结束，按 1、2、4 秒重试；服务器 1 秒后重启网关并重新登记 token，重试接上，运行正常结束。修正：网关重启期间的连接失败（socket 还没有、token 还没重新登记）原来报成不可重试的错误，运行会直接失败；现在都算暂时不可用，交给重试。
- **CapySpark 进程重启**：新进程接着同一个会话文件，上下文完整。
- **工具执行中 CapySpark 进程被杀**：重启后会话照常继续；没有结果的工具调用留在文件里，pi-ai 发给厂商时补一条 “No result provided”，对话仍然合法（pi 相同）。
- **审批卡片开着时中止**：请求被撤回（`host_cancel`），运行以 aborted 结束。修正：CapySpark 进程在中止、新会话、退出时撤回所有未答复的请求，并告诉服务器（原来只在本地结束，服务器那边靠 bridge 自己清理）。
- **模型回复途中中止**（经过网关的 `llm.cancel`）：回复记作 aborted，下一个请求照常。

### 应用层对照和删除 pi（R6）

删除 pi 之前，`scripts/e2e-app.ts`（当时叫 `e2e-engines.ts`）把应用的 18 个场景经过真实的服务器路径——`AgentRegistry`、`AgentBridge`、引擎进程和模型网关、桌面（Xvfb + Openbox）、bubblewrap 沙箱——分别在 pi 和 CapySpark 上跑一遍，用 mock 模型，比较浏览器看到的东西：聊天记录、审批卡片、审查徽标、群消息、文件。场景包括：沙箱里的文件工具和命令、用户审批（允许、拒绝）、自审、工作区边界、技能库、模板、工作区自带的资源、插话和排队再中止、新会话和历史、群组（指名、全员回答、新话题）、图片、改设置后重启、空闲停止后接续、分页的历史、专用桌面、接管再交还桌面、共享桌面的截图和操作。最后 18 个场景全部一致，pi 的结果存为 `scripts/fixtures/capyspark-app/pi.json`，现在 `npm run test:app` 拿 CapySpark 和它比较。

对照找出并修好的问题：

1. **启动时已有的 agent 拿不到模型网关**：registry 先给已有的 agent 建 bridge，后建网关，所以服务器重启后已有的 agent（包括 `main`）在 CapySpark 上都报“模型网关不可用”，只有之后新建的能用。现在先建网关。
2. **接管桌面时正在跑命令，agent 卡到交还为止**：Agent Terminal 打开窗口前要排队等桌面，这个等待没有接上命令的中止；同一个 socket 上留着另一个状态目录的 tmux 会话时，runner 读不到这边的任务，3 秒后重建会话又去排队，中止就一直等不到。现在等待跟着命令的中止撤回、另一个任务目录的会话直接换掉、在终端里打印的提示行最多等 3 秒（这是 pi 时期就有的潜在问题）。
3. **提示模板**：pi 会展开 `<agentDir>/prompts/*.md`（`/名字 参数`），CapySpark 补上了（`capyspark/prompt-templates.ts`，参数规则和 pi 一致，用 pi 的编译文件对照测试）。
4. **关掉图片缩放时**，pi 仍把 BMP 等格式转成 PNG，CapySpark 补上了（`read` 工具也按这个设置）。

另外确认了一点：anywhere 一直用 `--no-approve` 启动 pi，所以 pi 从来不读工作区自己的 `.pi/`（设置、技能、模板、`SYSTEM.md`）和 `.agents/skills`，也不会问是否信任这个文件夹。CapySpark 和它一样不读；对照测试里 pi 的会话也按这个方式建。

删除 pi 时，`agent/` 里 CapySpark 还在用的代码移到 `capyspark/`；扩展本身（`extension.ts`、`approval.ts`、`group.ts`、`tools.ts`、两个服务器通道）、`PiProcess`、`buildPiArgs`、`agentEnv`、`loadedSkillDirs`、`ANYWHERE_ENGINE`、对话框标题前缀、`dialog` 类主机请求、pi 的内存预算都删除；原来测试扩展的用例（从环境变量读边界、`open_app` 的会话允许）改成测 CapySpark 的 `capyspark/sandbox.ts` 和 `permission` 模块。录制的对照数据（厂商请求、事件和会话、应用场景）不能再重新录制，以后改动时手工核对后更新。

