# 设计说明：自研 Agent 运行时（替换 pi）

本文设计 anywhere 自己的 agent 运行时：参照 pi 的源码（`@earendil-works/pi-coding-agent` 1.5.2 和它下面的 `pi-agent-core`、`pi-ai`），自己实现 agent loop、工具、技能、会话、上下文压缩和系统提示词，替换现在作为子进程运行的 pi。尚未实现。

相关文档：现有 agent 的设计见 [agent-design.md](agent-design.md)，多 agent 见 [custom-agents-design.md](custom-agents-design.md)，群组和工作区见 [agent-team-design.md](agent-team-design.md)。下文的“现在”指 pi 1.5.2 加 `agent/extension.ts` 的实现。

## 背景：为什么自己做

### 现在怎样用 pi

每个 agent 一个 pi 子进程：`pi --mode rpc -e agent/extension.ts --no-approve …`，参数来自 `buildPiArgs`（`lib/agent/profile.ts`），服务器通过 stdin/stdout 上的 JSONL 和它通信（`lib/agent/pi-process.ts`）。anywhere 的所有能力（Agent 终端、桌面工具、审批、工作区边界、群组投递、文件变更记录）都写在扩展里，靠 pi 的扩展钩子挂进去。

anywhere 只用到 pi 的 RPC 模式。pi 的交互式终端界面（TUI）、主题、快捷键、包管理器、项目信任、codemode、MCP、虚拟模型、HTML 导出、提示模板，都不用，却都在进程里。

### 问题

| 问题 | 现在的做法 | 位置 |
|---|---|---|
| 服务器和扩展之间没有正式通道 | 审批：`ctx.ui.select` 的标题写成 `anywhere-approval:` + JSON。桌面租约、群消息、文件记录、`check_write`：`ctx.ui.input` 的标题写成 `anywhere-server:` + JSON，服务器拦下来不显示，把 JSON 答复当作输入值返回 | `bridge.ts` `onUIRequest`、`agent/server-channel.ts` |
| 群消息投递要绕一圈 | 发 RPC `prompt` `/anywhere-group-sync`，扩展的命令再向服务器要消息，用 `sendMessage` 加进会话 | `agent/group.ts`、`bridge.ts` `deliverGroup` |
| 一次运行的结果要自己拼 | 用量：前后两次 `get_session_stats` 相减；成员的回答：`get_last_assistant_text` | `bridge.ts` `reportSettled` |
| 依赖没有文档的行为 | `get_entries` 当作落盘屏障（只因为 pi 用同步 `appendFileSync`）；审批卡片的参数来自 `tool_execution_start`，依赖它早于 `tool_call` 钩子的对话框；`history-store.ts` 和 `ui-event.ts` 直接解析 pi 1.5.2 的磁盘格式和 RPC 事件 | `history-store.ts`、`bridge.ts` |
| 升级 pi 有风险 | 版本钉在 1.5.x；每次升级都要重跑 `scripts/verify-pi-team.ts` 并重新核对两处解析 | `CLAUDE.md` |
| 用户的 pi 配置会被顺带加载 | `<piAgentDir>` 里的 `settings.json`、`AGENTS.md`、`SYSTEM.md`、`skills/`、`mcp.json` 都会生效，anywhere 并不知道 | pi 的资源加载 |
| 凭据暴露给 agent | bridge 把服务器的完整环境传给 pi，Agent 终端的 tmux 会话又用 pi 的完整环境启动，所以写在环境变量里的厂商 API Key（`ANTHROPIC_API_KEY` 等）在 agent 执行的命令里都能读到；pi 进程本身也读得到 `auth.json` | `bridge.ts`、`agent/terminal.ts` |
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

pi 还会把整个会话的条目留在内存里，包括截图的 base64，所以会话越长占用越多；`lib/system/memory.ts` 按每个 pi 进程 300 MiB 估算。

两点结论：tsx 自己就占 60 MB 左右，所以生产环境要用打包好的 JS 启动运行时；pi 的模型和凭据层（`ModelRuntime`）单独就要 95 MB 以上，不能每个 agent 进程都加载一份，所以放进全机共用一个的“模型网关”（见“模型与厂商兼容”）。

## 目标

- **自己掌握核心**：agent loop、工具、技能、会话文件、上下文压缩、系统提示词都是我们自己的代码，行为可以按 anywhere 的需要改。
- **厂商兼容和 pi 完全一致**：pi 支持的每个厂商、每种接入方式（API Key、环境变量、云平台凭据、OAuth 订阅登录、`models.json` 自定义端点、本地模型），新运行时都支持，而且发给厂商的请求相同。做法是直接用 pi 的同一份代码（pi-ai 和 pi 的 `ModelRuntime`），不重写。
- **对其余部分透明**：浏览器、`transcript.ts`、`ui-event.ts`、`history-store.ts`、会话文件格式、`auth.json` / `models.json` 不变或只做小改。用 pi 时留下的会话可以直接接着用。
- **正式的双向协议**：审批、桌面租约、群消息、文件记录都是有类型的请求，不再借对话框标题传 JSON。一次运行结束时直接报告用量和最后的回答。
- **更轻**：每个 agent 的空闲进程目标是 60 MB 以内，模型网关全机一个（约 95 MB）；内存里只留当前上下文，不留整个会话。
- **凭据不进 agent 进程**：API Key、OAuth token、云平台凭据只在模型网关里，agent 进程和它执行的命令都拿不到。
- **可测试**：agent loop 用脚本化的模型做单元测试；同一组场景在 pi 和新运行时上各跑一遍，比较事件序列和会话文件（一致性测试）。
- **渐进切换**：按 agent 选择引擎（`engine: "pi" | "native"`），先给新建的 agent 和群成员用，最后切换默认 agent `main`，再删掉 pi-coding-agent 依赖。

**不做**：

- 自己实现厂商接入层。继续用 `@earendil-works/pi-ai` 和 pi 的 `ModelRuntime`，理由见下一节和“模型与厂商兼容”。
- pi 的交互模式、print / json 模式、主题、快捷键、包管理器、提示模板、codemode、HTML 导出、项目信任。
- 和厂商接入无关的 pi 模型功能：虚拟模型（由扩展注册的路由模型）、空闲时的缓存预热（pi 默认在空闲时发请求给提示词缓存保温）、分类模型和图像生成模型（pi 里只能从 codemode 调用）。
- 会话树的分支操作（`/tree`、fork、clone、branch summary）。读取时兼容这些条目，但不提供写入入口。
- MCP。第一版不做，工具来源留了接口（见“待决定的问题”）。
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
| 会话文件 | JSONL 树，第 3 版格式 | **写同样的格式（子集）** | `history-store.ts` 和旧会话不用迁移 |
| 上下文压缩 | 按 token 阈值，结构化摘要，记录读过和改过的文件 | **自己写**，同样的算法，加上截图裁剪 | — |
| 自动重试 | 3 次，2 / 4 / 8 秒，失败的尝试从上下文里隐藏 | **自己写**，同样的参数 | — |
| RPC | JSONL 命令、响应、事件，扩展对话框 | **新协议**，记录格式尽量沿用 pi | 加上运行时向服务器发的请求 |

pi 的三个包都是 MIT 许可。工具描述、提示词片段、压缩提示词可以照搬，文件头注明出处。

## 总体架构

```
server.ts
├─ ModelGatewayProcess ⇄ node build/runtime/gateway.mjs      全机一个，唯一持有凭据的进程
│                          └─ pi 的 ModelRuntime（pi-ai 全部 provider、auth.json、models.json、
│                             OAuth、远程目录缓存）+ llama.cpp provider + 代理和超时设置
│                                ▲ Unix socket（每个运行时一个 token）
└─ AgentRegistry                 │
   └─ AgentBridge ── AgentProcess（按 profile.engine 选择）
                     ├─ PiProcess        ⇄ pi --mode rpc + agent/extension.ts      迁移期保留
                     └─ RuntimeProcess   ⇄ node build/runtime/worker.mjs           新
                                            └─ AgentSession
                                                ├─ loop.ts            agent loop
                                                ├─ llm.ts             模型网关的客户端
                                                ├─ prompt.ts          系统提示词 sections
                                                ├─ skills.ts
                                                ├─ tools/             read write edit bash grep find ls
                                                ├─ session-file.ts    会话 JSONL 树
                                                ├─ compaction.ts
                                                └─ modules/           permission desktop terminal workspaces group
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

- `runtime/`：新的顶层目录，在运行时进程里执行。规则和 `agent/` 一样：不引入 Next / React，用相对路径 import，服务器和运行时共用的代码放在没有依赖的 `lib/agent/*` 里。
- `lib/agent/runtime-protocol.ts`：协议类型（命令、事件、请求），浏览器安全、没有依赖，两边共用。
- `lib/agent/agent-process.ts`：`AgentProcess` 接口；`pi-process.ts` 和新的 `runtime-process.ts` 都实现它。
- 迁移完成后删除 `agent/`；其中的桌面工具、终端、审批逻辑搬进 `runtime/`，大部分代码原样保留。

### 启动和打包

- 生产：`npm run build` 增加一步，用 esbuild（已经随 tsx 安装）把 `runtime/worker.ts` 和 `runtime/gateway.ts` 分别打包成 `build/runtime/worker.mjs`、`build/runtime/gateway.mjs`，开启摇树。服务器用 `process.execPath` 启动它们。
- 开发：`node --import tsx runtime/worker.ts`，省掉打包步骤，内存多占约 60 MB。
- 和现在的 `ANYWHERE_PI_CLI` 一样，`ANYWHERE_RUNTIME_ENTRY`、`ANYWHERE_GATEWAY_ENTRY` 可以指定入口。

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
| `module_error` | `module`、`error` | 代替 pi 的 `extension_error` |

## Agent loop（`runtime/loop.ts`）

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

- **运行预算**：`prompt` 可以带 `budget: { maxTurns?, maxTokens?, maxCost? }`，在 `finishTurn` 里检查，超出就在这一轮之后结束，`report.stoppedBy = "budget"`。群组的轮次预算（`limits.tokens` / `limits.cost`）现在只能在两次运行之间检查，“已经在跑的会跑完”；有了它，一次运行中途也能停下。
- **运行报告**：`agent_settled` 带上这次运行的结果，代替 `get_session_stats` 相减和 `get_last_assistant_text`。

## 会话层（`runtime/session.ts`）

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
inject { messages: { customType, content, display, details? }[], deliver: "store" | "run" | "steer" }
```

| `deliver` | 空闲时 | 运行中 |
|---|---|---|
| `store` | 立即写入会话，不请求模型 | 推迟到当前这一轮结束（不会插在工具调用和它的结果之间） |
| `run` | 以这些消息开始一次运行 | 进 follow-up 队列 |
| `steer` | 同 `run` | 进 steering 队列 |

群组投递改成：bridge 从 `GroupManager` 取出成员该收到的消息（就是现在 `group_sync` 返回的内容），直接发 `inject`。不再需要 `/anywhere-group-sync` 命令和扩展里的往返。

### 运行报告

```ts
interface RunReport {
  sessionId: string;
  turns: number;
  usage: Usage;               // 这次运行所有模型回复的用量之和，含被重试、被中止的回复
  lastAssistantText?: string; // 最后一条 assistant 回复的文本，没有文本时为空
  stopReason: "stop" | "aborted" | "error" | "budget";
  errorMessage?: string;
}
```

群组用 `usage` 记账（被中止的运行也计入，和现在一致），用 `lastAssistantText` 作为成员的发言。

## 模型与厂商兼容：模型网关（`runtime/gateway.ts`）

### 原则：用 pi 的同一份代码，不重写

pi 的厂商兼容分两层，两层都直接复用：

- **pi-ai**：每个厂商的线路协议（`anthropic-messages`、`openai-completions`、`openai-responses`、`google-generative-ai`、`google-vertex`、`bedrock-converse-stream`、`mistral-conversations`、`azure-openai-responses`、`openai-codex-responses`、`pi-messages`）、内置模型目录、各厂商自己的鉴权（环境变量、云平台凭据链、OAuth 登录和刷新）、跨厂商切换时的消息转换、可重试错误和上下文溢出的判断、用量和费用计算。
- **pi-coding-agent 的 `ModelRuntime`**（包的公开导出，`scripts/test-providers.ts` 已经在用）：在 pi-ai 之上读 `auth.json` 和 `models.json`，组合出最终的 provider 和模型列表，带锁刷新 OAuth token，缓存远程模型目录。它实现了 pi-ai 的 `Models` 接口，pi 自己的每次模型调用都经过它（`sdk.js` 里的 `modelRuntime.streamSimple`）。

模型网关就是一个跑着 `ModelRuntime` 的进程，配置目录仍然是 `<piAgentDir>`（`.anywhere/pi/`），和现在的 pi 进程读同一组文件。所以：

- 兼容性和 pi 一致是**由构造保证**的，不靠逐条对照；升级 pi 包时一起升级。
- 迁移期间 pi 进程和网关可以并存：网关接管设置页面以后，`auth.json` 的所有写入都经过 pi 的 `AuthStorage`，pi 进程和网关用同一个文件锁（现在 `lib/agent/settings.ts` 是不加锁直接写的）。网关在界面上完成的 OAuth 登录，现有的 pi agent 也立即能用。

### 为什么是一个单独的网关进程

- **内存**：`ModelRuntime` 打包后单独就要约 95 MB（见“实测内存”），每个 agent 加载一份就失去了换掉 pi 的意义。网关全机一个，agent 进程只加载 pi-ai 的主入口（约 50 MB）。按这两个实测值估算，每个 agent 约 50 MB，加上网关的 95 MB；pi 是每个 agent 100–111 MB（还会随会话变大）。两个及以上 agent 时更省；只有一个 agent 时反而多用约 35 MB。
- **凭据隔离**：只有网关读 `auth.json`、执行 `!command`、拿云平台凭据和厂商环境变量。agent 进程的环境里去掉这些变量（名单由网关按各 provider 用到的环境变量名给出，再加上 `AWS_*`、`GOOGLE_APPLICATION_CREDENTIALS` 等云凭据变量），所以 agent 执行的命令也读不到。现在写在环境变量里的 Key 对 Agent 终端是可见的（见“问题”）。
- **OAuth 刷新只在一处**：所有 agent 共用一个 token，在一个进程里加锁刷新，不会多个进程同时刷新。
- **不影响网页服务**：网关要像 pi 一样设置进程级的 HTTP 客户端（代理、超时），放在 Next 服务器进程里会影响它自己的请求；网关崩溃也不会拖垮网页服务（服务器负责重启它）。
- **统一计量**：每个请求都经过网关，用量按 agent 和群组记账；群组的轮次预算可以在网关直接拦下新请求，运行中途也能生效。

考虑过的另外两种做法：每个运行时进程各自加载 `ModelRuntime`（内存不划算）；把 `ModelRuntime` 照搬进运行时（约 2500 行，会和 pi 走样，违背“兼容性一致”的目标）。

### 兼容性对照

| 方面 | pi 的做法 | 网关 |
|---|---|---|
| 内置厂商和模型 | pi-ai 的 `builtinProviders()` 和生成的模型目录：Anthropic、OpenAI、Google Gemini、Vertex AI、Azure OpenAI、Amazon Bedrock、Mistral、DeepSeek、xAI、Groq、Cerebras、OpenRouter、Vercel AI Gateway、Cloudflare AI Gateway / Workers AI、GitHub Copilot、OpenAI Codex、Fireworks、Together、Baseten、Hugging Face、NVIDIA NIM、智谱 ZAI、MiniMax、Moonshot、Kimi For Coding、通义千问 Token Plan、小米 MiMo、Ant Ling、Meta、OpenCode、Radius 等 | 同一份代码。pi-ai 升级加了新厂商，网关自动有，界面也自动列出（见“界面”） |
| 远程模型目录 | 在内置目录上叠加 pi.dev 的新目录；OpenRouter 按 Key 只列可用模型（`/models/user`）；Radius 用自己的网关目录；结果缓存在 `<piAgentDir>/models-store.json`。RPC 模式只读缓存，不联网刷新 | 同一份代码、同一个缓存文件。另外在网关启动时和登录、改 Key 之后联网刷新一次（15 秒超时），所以比 pi 的 RPC 模式更及时；设了 `PI_OFFLINE` 时不联网，和 pi 一致 |
| API Key | `auth.json` 的 `{ type: "api_key", key, env? }`；厂商环境变量；`models.json` 里的 `apiKey`。优先级：运行时 Key、`auth.json`、`models.json`、环境变量 | 同一份代码，同样的优先级 |
| 附加配置 | 凭据里的 `env` 对象，优先于进程环境：Cloudflare 的 `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_GATEWAY_ID`，Azure 的 `AZURE_OPENAI_BASE_URL` / `AZURE_OPENAI_RESOURCE_NAME` / `AZURE_OPENAI_DEPLOYMENT_NAME_MAP` / `AZURE_OPENAI_API_VERSION` 等 | 同上；界面通过厂商自己的设置流程填写（见“界面”） |
| 云平台凭据 | Bedrock：`AWS_PROFILE`、访问密钥、`AWS_BEARER_TOKEN_BEDROCK`、ECS 任务角色、IRSA；Vertex：API Key，或 gcloud ADC 加项目和区域，或服务账号文件；Anthropic：工作负载身份联合 | 同一份代码；这些环境变量和凭据文件只给网关进程 |
| OAuth 订阅登录 | pi-ai 里各厂商自己的登录流程：Anthropic（Claude Pro/Max）、GitHub Copilot、OpenAI（ChatGPT 订阅）、OpenAI Codex（ChatGPT Plus/Pro）、OpenRouter、xAI、Kimi Code、Meta、Radius；token 存在 `auth.json`，过期前在文件锁下刷新 | 同一份代码；登录在网页上完成（见“界面”）。pi 在 RPC 模式下没有 `/login`，anywhere 现在只能用 API Key，这是新增的能力 |
| `!command` 凭据 | `auth.json` 的 `key` 和 `models.json` 的 `apiKey` / 请求头可以写 `!命令`，由 pi 进程执行 | 同样支持，由网关执行。网页仍然拒绝写入 `!` 开头的值（和现在一样），只有手工编辑文件才能用 |
| `models.json` | 完整的格式：自定义 provider（任一种 API）、只改 `baseUrl` 走代理、`headers`、`authHeader`、`compat` 的全部字段、`modelOverrides`、`inputLimits`、`promptCache`、`samplingParams` / `samplingParamsByThinkingLevel`、`thinkingLevelMap`、分档价格、`oauth: "radius"`；`$NAME` 插值；宽松解析 | 同一份代码（`ModelConfig`）。界面的简单表单只覆盖常见情况，另提供按 pi 的 `schemas/models.schema.json` 校验的 JSON 编辑；`ModelRuntime.getError()` 报告的组合错误显示在界面上 |
| 本地模型 | Ollama、LM Studio、vLLM、SGLang 走 `models.json`；llama.cpp 路由由 pi 的内置扩展注册 provider（`LLAMA_BASE_URL`，默认 `http://127.0.0.1:8080`） | `models.json` 部分同一份代码。llama.cpp 的 provider 在 pi 的扩展里，没有公开导出，要移植 `extensions/llama/provider.js` 和列模型的客户端（约 300 行），用 `registerNativeProvider` 注册；`/llama` 的加载、卸载、下载模型界面不做 |
| 请求参数 | 思考级别按模型截断（`clampThinkingLevel`）；`sessionId` = 会话 id（提示词缓存、会话亲和）；`transport: "auto"`；HTTP 空闲超时 300 秒；`maxRetryDelayMs` 60 秒；`thinkingBudgets`；请求标识 `identity` | 运行时把同样的值传给网关（见下一节） |
| 网络 | 进程级的 undici `EnvHttpProxyAgent`：遵守 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`，只用 HTTP/1.1，连接 IPv4 / IPv6 各试 2 秒，头和正文超时 300 秒 | pi 的 `configureHttpDispatcher` 没有导出，在网关里按同样的参数写一份（约 30 行），启动时调用 |
| 消息兼容 | 跨厂商切换时丢弃思考块、思考签名、中途的 system 消息和工具变化按模型的 `compat` 处理、工具 schema 适配、图片格式 | pi-ai，同一份代码 |
| 图片 | 新图片进入会话前按模型的 `inputLimits.images.resize` 缩放（默认 2000×2000、base64 后 4.5 MiB、JPEG 质量 80），用 photon（WASM） | 运行时按同样的参数和同一个库（`@silvia-odwyer/photon-node`，pi 的依赖）实现；模型的 `inputLimits` 从网关取 |
| 错误和重试 | pi-ai 判断可重试错误和上下文溢出；请求级重试在 pi-ai 里 | 同一份代码；会话层的自动重试见“会话层” |
| 用量和费用 | pi-ai 按目录价格计算，含分档价格 | 同一份代码 |

### 请求参数

pi 每次调用模型时传给 `streamSimple` 的参数（`sdk.js` 的 `buildRequestOptions` 和 `Agent` 的配置），运行时原样传给网关，网关再原样交给 `ModelRuntime`：

| 参数 | 值 |
|---|---|
| `reasoning` | 当前思考级别，先按模型截断；`off` 时不传 |
| `sessionId` | 会话 id。摘要和审查请求用各自的 id，不影响会话的缓存 |
| `transport` | `"auto"` |
| `timeoutMs` | 300000（HTTP 空闲超时） |
| `maxRetryDelayMs` | 60000 |
| `thinkingBudgets`、`maxRetries`、`websocketConnectTimeoutMs`、`cacheRetention` | 不设，用 pi-ai 的默认值（和 pi 的默认设置相同） |
| `identity` | 建议和 pi 相同：`{ userAgent: "detailed", version: <pi-coding-agent 的版本>, attribution: PI_ATTRIBUTION }`，`PI_TELEMETRY` 关闭时不带署名（见“待决定的问题”） |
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
| `usage` 事件 | 网关 → 服务器 | 每个请求结束时报告 agent、群组、模型和用量 |
| `budget.set { scope, limits }` | 服务器 | 群组轮次预算；超出后该范围内的新请求直接返回错误 |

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

## 工具（`runtime/tools/`）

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

- **tmux 后端**：就是现在的实现。任务通过文件和 FIFO 交给 tmux 窗格里的 `agent/terminal-runner.sh`（搬到 `runtime/`），需要时包在 bwrap 里，命令结束后写出 `<job>.changed`。停止和超时向窗格发 Ctrl+C。
- **直接后端**：`spawn("/bin/bash", ["-c", command])`，自成进程组，中止时杀掉整组。只给单元测试用。
- 输出：流式 `onUpdate` 最多每 100 ms 一次；结果截取**末尾** 2000 行或 50 KB；超出时完整输出写到 agent 自己的临时目录（沙箱里就是 `/tmp`），提示里给沙箱内的路径。
- 退出码非 0 时 `isError: true`，文本末尾加 “Command exited with code N”；中止和超时分别是 “Command aborted” 和 “Command timed out after N seconds”。
- 环境变量：`DISPLAY`、`ANYWHERE_SESSION_ID`、`ANYWHERE_SESSION_FILE`，迁移期同时保留 `PI_SESSION_ID` 等旧名字，以免用户的脚本失效。

### 桌面工具

`agent/tools.ts` 和 `agent/desktop.ts` 的 screenshot、click、type_text、press_keys、scroll、drag、move_mouse、open_app、wait 原样搬进 `runtime/modules/desktop.ts`，只换注册方式（`defineTool` → `ToolDef`）。坐标换算仍用 `lib/agent/coords.ts`。每个桌面动作之前通过 `host.request({ kind: "desktop.acquire" })` 排队（现在的 `takeDesktopTurn`）；截图后报告 `desktop.saw`。

### 选择工具集

`profile.tools` 的预设照旧（`full`、`terminal`、`readonly`、自定义列表，支持 `*`）。区别：

- 列表在运行时里解析，不再拼成 `--tools` 参数；名字对不上的条目忽略并在日志里提示。现在 `readonly` 预设会把 `screenshot` 传给没有桌面的 agent，运行时里它只是不存在。
- `full` 是所有内置工具加模块提供的工具。pi 的默认工具集只有 read、bash、edit、write，grep、find、ls 要显式打开；运行时的 `full` 包含它们，这是一处有意的变化（列进一致性测试的已知差异）。
- 运行中改工具集不用重启：下一轮请求前追加一条带 `toolsAdded` / `toolsRemoved` 的 system 消息（pi-ai 的机制，支持的模型不会破坏提示词缓存）。

## 权限管线（`runtime/modules/permission.ts`）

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

## 系统提示词（`runtime/prompt.ts`）

### 机制

和 pi 一样，系统提示词存在会话的 system 消息里，按名字分段（pi-ai 的 `sections`）。第一次请求时写入所有段；之后每次运行开始和每两轮之间重新计算，有变化的段写成一条补丁消息（`content: ""`，`sections` 只含变化的段，删掉的段为 `null`）。支持中途 system 消息的模型就地收到补丁，前面的提示词缓存不受影响；其他模型由 pi-ai 合并成开头的一条。

好处：群组上下文、工作区列表、技能列表这些会变的内容，变化时追加补丁即可，不必重启进程。

### 各段

| 顺序 | 段 | 内容 | 来源 |
|---|---|---|---|
| 1 | `preamble` | anywhere 自己的开场白（英文）：你在一台 Ubuntu 机器上替用户完成任务，可以用终端和图形界面 | 运行时 |
| 2 | `tools` | 每个工具的 `promptSnippet` | 工具定义 |
| 3 | `rules` | 只有 bash 没有 grep / find / ls 时提示用 bash 做文件操作；各工具的 `promptGuidelines`；“Be concise”“Show file paths clearly” | 工具定义 |
| 4 | `addendum` | agent 的指令（追加模式） | profile |
| 5 | `project_context` | 上下文文件：从根目录到工作目录，每层取第一个存在的 `AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD`，包成 `<project_instructions path="…">` | `contextFiles` 打开时 |
| 6 | `skills` | 见“技能” | 技能 |
| 7 | `anywhere_workspaces` | 工作区和边界说明 | 模块 workspaces |
| 8 | `anywhere_desktop` | 桌面操作指南 | 模块 desktop |
| 9 | `anywhere_group` | 群组上下文（`lib/group/prompt.ts`） | 模块 group |
| 10 | `cwd` | 工作目录 | 运行时 |

- 除 `preamble` 外每段包在 `<段名>…</段名>` 里，段之间空一行。
- **替换模式**（`instructions.mode: "replace"`）：指令代替 `preamble`，并去掉 `tools`、`rules` 两段；其余各段保留。这和 pi 的 `--system-prompt` 一致，也和设置界面的说明一致（`agent-settings.tsx`：“替换会去掉 pi 默认的工作方式说明……桌面操作说明、工具和审批不受影响”）。
- 不再加 pi 的 `docs` 段（pi 自己的文档路径），不读 `<piAgentDir>` 里的 `AGENTS.md`、`SYSTEM.md`、`APPEND_SYSTEM.md`。

## 技能（`runtime/skills.ts`）

### 来源

- profile 勾选的技能：`<stateDir>/skills/<name>/`。
- `installedSkills` 打开时，再加 `~/.agents/skills/`（Agent Skills 的标准位置）。是否继续读 `<piAgentDir>/skills/` 见“待决定的问题”。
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

## 模块（代替 pi 扩展，`runtime/modules/`）

模块编译在运行时里，不从外部加载：

```ts
interface RuntimeModule {
  name: string;
  enabled(config: RuntimeConfig): boolean;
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
| `extension.ts` | `runtime/modules/index.ts`：按配置启用模块 |
| `approval.ts` | `modules/permission.ts` |
| `terminal.ts`、`terminal-runner.sh` | `tools/bash.ts` 加 tmux 后端；`[read]` / `[write]` / `[edit]` 回显在 `modules/terminal.ts` 的 `afterToolCall` |
| `tools.ts`、`desktop.ts`、`desktop-channel.ts` | `modules/desktop.ts` |
| `workspaces.ts` | `modules/workspaces.ts`：提示词段、`file_read` / `files_changed` 报告 |
| `group.ts` | `modules/group.ts`：只剩提示词段；投递改由服务器发 `inject` |
| `server-channel.ts` | `HostClient`（协议里的 `host_request`） |

为什么不做通用扩展系统：不接受用户上传扩展；编译进来的模块有类型检查；我们只需要上面几个钩子。接口的形状和扩展 API 相近，以后真要开放，可以在它外面加加载器。

## 会话文件（`runtime/session-file.ts`）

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

- 目录和现在相同：`main` 用 `<piAgentDir>/sessions/--<cwd>--/`，其他 agent 用 `agents/<id>/sessions/`，群成员用 `groups/<gid>/members/<aid>/sessions/`。
- 接续：取目录里修改时间最新、文件头能解析的会话。**和 pi 不同**：有独立会话目录时不再按文件头的 `cwd` 过滤（目录本身已经只属于这个 agent），所以改了主工作区也能接上原来的会话；工具一律用这次启动的工作目录，和文件头不同时补丁 `cwd` 段。
- 新会话：`new_session` 命令，或会话目录被移到回收站后（群组的“新话题”、删除 agent）目录里找不到会话。

### 从末端重建上下文

1. 从末端沿 `parentId` 走到根，得到当前分支。
2. 分支上有 `compaction` 时：从最后一次压缩开始，先是它保存的 system 消息和摘要，然后是 `firstKeptEntryId` 到压缩之间的条目，再是压缩之后的全部条目。
3. 对每个目标只应用最新的 `context_edit`（`replacement: null` 表示从上下文里去掉）。
4. 条目变成消息：`message` 原样；`custom_message` → `custom`；`compaction` → system 消息 + `compactionSummary`；`branch_summary` → `branchSummary`；其他条目不进上下文。
5. 模型和思考级别取分支上最后的 `model_change` / `thinking_level_change` / assistant 消息。

### 内存

pi 把整个会话的条目留在内存里。运行时启动时流式扫描一遍文件，只在内存里保留：每个条目的 `{ id, parentId, type, 文件偏移 }` 索引，和当前上下文需要的消息（最后一次压缩之后的部分）。截图裁剪后，旧截图的 base64 不再留在内存里。

## 上下文压缩和截图（`runtime/compaction.ts`）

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

agent-design.md 列的已知限制：截图一直留在上下文里，占 token，也让会话越来越大。运行时在 `transformContext` 里裁剪，只影响发给模型的请求，会话文件不变：

- 保留最近 3 张工具结果里的图片，更早的换成一行文字：“[Earlier screenshot removed to save context. Take a new screenshot if you need to see the screen.]”。
- 为了不让每张新截图都改变请求的前缀、破坏提示词缓存，按批裁剪：图片数达到 6 张时一次裁到 3 张。
- 用户自己附带的图片不裁，直到被压缩进摘要。

### 以后：图片移出会话文件

截图现在以 base64 存在会话文件里。以后可以把图片写进 `history-images/<sha256>.<ext>`（`history-media.ts` 已经在用这个目录），会话里只存引用。这会改变文件格式，`history-store.ts` 要一起改，所以放在最后一个阶段，并在会话头里加标记。

## 协议（`lib/agent/runtime-protocol.ts`）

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
| `init` | `config: RuntimeConfig` | 状态 | 启动后的第一条命令，见下节 |
| `configure` | `config` 的部分字段 | 状态 | 运行中可改的配置，下一轮生效 |
| `prompt` | `message`、`images?`、`streamingBehavior?`、`budget?` | `disposition` | 同 pi，多了 `budget` |
| `inject` | `messages`、`deliver` | — | 代替 `/anywhere-group-sync` |
| `abort` | — | — | 等完全停下才答复 |
| `clear_queue` | — | — | |
| `new_session` | — | 状态 | |
| `set_model` | `provider`、`modelId` | 模型 | 运行时向网关取模型元数据，写 `model_change` 条目；思考级别按新模型截断 |
| `set_thinking_level` | `level` | — | |
| `compact` | `instructions?` | — | 手动压缩 |
| `get_state` | — | `sessionFile`、`sessionId`、`model`、`thinkingLevel`、`status` | |
| `get_entries` | `since?` | `entries`、`leafId` | 同 pi，history 刷新用 |

不再需要：`get_session_stats`、`get_last_assistant_text`（由运行报告代替）、`extension_ui_response`（由 `host_response` 代替）、`get_available_models`（服务器直接问网关，不必经过某个 agent 进程）。

### 运行时向服务器的请求

把现在 `SERVER_TITLE_PREFIX` 和 `APPROVAL_TITLE_PREFIX` 的各种用途变成有类型的请求：

```ts
type HostRequest =
  | { kind: "permission"; toolCallId: string; toolName: string; args: unknown;
      reason: "approval" | "boundary" | "app"; title: string; choices: ("allow" | "allow_session" | "deny")[] }
  | { kind: "desktop.acquire"; tool: string; force?: boolean }  // 现在的 op "acquire"
  | { kind: "desktop.saw" }                                     // "saw"
  | { kind: "desktop.opened"; pid: number }                     // "opened"
  | { kind: "files.read"; path: string }                        // "file_read"，绝对路径
  | { kind: "files.changed"; paths: string[]; tool: string }    // "files_changed"
  | { kind: "files.check_write"; path: string }                 // "check_write"
  | { kind: "group.context" };                                  // "group_context"
```

- 答复的形状沿用 `approval-shared.ts` 里的 `DesktopReply`、`ActivityReply`、`GroupReply`（例如 `{ ok: true, stale: true, by }`），这些类型连同请求一起移进 `runtime-protocol.ts`。
- `group_sync` 不再需要（服务器直接 `inject`）。
- 运行被中止时，运行时对所有未答复的请求发 `host_cancel`；服务器收起对应的审批卡片、退出桌面排队。反过来，服务器在接管桌面、重启时也可以取消请求，运行时把它当作拒绝。
- `ui.notify` 之类只是显示一条提示的，作为事件发出，不需要答复。

### RuntimeConfig

现在 agent 的配置分散在 pi 的命令行参数和十几个 `ANYWHERE_*` 环境变量里。运行时改为一个对象，由纯函数 `buildRuntimeConfig(profile, paths, launch)` 生成（放在 `lib/agent/profile.ts`，和 `buildPiArgs` 并列，同样用单元测试钉住 `main` 的路径）：

```ts
interface RuntimeConfig {
  protocol: 1;
  agent: { id: string; name: string; groupId?: string };
  gateway: { socket: string; token: string };   // 模型网关；token 只经 stdin 传入
  paths: { stateDir: string; sessionDir: string; settingsFile: string;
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
  compaction?: { reserveTokens?: number; keepRecentTokens?: number };
  retry?: { maxRetries?: number; baseDelayMs?: number };
}
```

- 通过 `init` 命令传入，不写临时文件，也没有环境变量长度的问题。
- `DISPLAY` 和 UTF-8 locale 仍然通过进程环境传（xdotool、ImageMagick、终端需要）；其余 `ANYWHERE_*` 变量运行时不读。
- 运行时进程的环境去掉凭据变量（名单来自网关，见“为什么是一个单独的网关进程”），Agent 终端的 tmux 会话用运行时的环境启动，所以也没有。用户的命令确实需要某个变量时，在 profile 里显式列出放行（以后再做）。
- `configure` 可以改：模型、思考级别、指令、工具、技能、上下文文件、群组上下文。只有改变进程环境或沙箱挂载的项（桌面、工作区、边界）仍要重启。`needsRestart` 相应缩小。

## 服务器端的改动

- **`ModelGatewayProcess`**（`lib/agent/model-gateway.ts`）：服务器第一次需要模型时启动网关，等它就绪，崩溃后重启（运行中的模型请求以可重试错误结束，由运行时的自动重试接上）；给每个运行时生成 token；接收 `usage` 事件。服务器关闭时一起停止。
- **模型列表和设置页面**：`get_available_models` 和厂商设置、登录都改由服务器问网关（见“界面：厂商设置和登录”），pi agent 和 native agent 共用。
- **`AgentProcess` 接口**：`start()`、`request(command)`、`onEvent`、`onHostRequest`、`stop()`。
- **`PiProcess` 先适配到这个接口**：在它内部把 `extension_ui_request` 的标题前缀解析成 `HostRequest`，把 `get_session_stats` 相减和 `get_last_assistant_text` 拼成 `RunReport`。这样 bridge 先变成只认一套接口，再接入运行时，两个引擎走同一条代码路径。
- **`RuntimeProcess`**：启动 `build/runtime/worker.mjs`，等 `ready`，发 `init`。停止方式和现在一样：关 stdin，SIGTERM，3 秒后 SIGKILL。
- **`AgentBridge`**：按 `profile.engine` 选择进程；群组投递改为 `inject`；审批卡片由 `HostRequest` 生成。transcript、history 刷新、图片投影不变。
- **`AgentProfile`** 增加 `engine?: "pi" | "native"`，`normalizeProfile` 校验；新建 agent 的默认值由 `ANYWHERE_DEFAULT_ENGINE` 决定，阶段推进时改默认值。界面先不露出，只在高级设置里显示。
- **内存估算**：`MEMORY_BUDGET.agent` 按引擎区分，native 的值在阶段 R3 实测后确定；`base` 加上网关的约 100 MiB。
- **界面文案**：设置页里提到 pi 的说明（“pi 默认的工作方式说明”“pi 的技能目录”）在 R5 改掉。

## 测试

新增 `npm run test:runtime`，匹配 `scripts/test-runtime-*.ts` 和 `runtime/*.test.ts`；README 部署前的检查列表加上它。

| 测试 | 内容 |
|---|---|
| loop | 用 pi-ai 的 `fauxProvider` 脚本化回复：事件顺序；插话和排队（一次一条）；并行和顺序工具；`tool_execution_end` 按完成顺序、toolResult 按调用顺序；`length` 停止；流式中途和工具执行中途中止；`terminate`；预算 |
| 会话层 | 自动重试（次数、间隔、失败回复被隐藏）；溢出后压缩重试一次；`inject` 三种投递在空闲和运行中的行为；运行报告的用量含被中止的回复 |
| 工具 | edit 的精确 / 模糊 / 多处 / 重叠 / 无变化；read 的分页和图片；bash 直接后端的截断、退出码、超时、中止；grep / find 的 Node 后备实现和 `rg` / `fd` 输出一致 |
| 会话文件 | 运行时写的文件用 `history-store.ts` 读出预期内容；pi 写的会话（fixtures）能接续；`context_edit` 和压缩后的上下文重建；父条目先于子条目 |
| 提示词和技能 | 各段顺序；替换模式保留 anywhere 段；技能段格式和 `/skill:` 展开与 pi 逐字相同 |
| 配置 | `buildRuntimeConfig` 对 `main` 的路径和默认值（对应 `test-agent-profile.ts` 对 `buildPiArgs` 的要求） |
| 一致性 | `scripts/conformance-runtime.ts`：同一组 `PLAN:` 场景（`mock-llm.mjs`）分别用 pi 和运行时跑，把 `toUiEvent` 之后的事件和会话条目去掉 id、时间、耗时后比较；已知差异列在白名单里 |
| 厂商请求一致 | `scripts/capture-llm.mjs` 记录收到的 HTTP 请求，并按 `openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai` 四种 API 各回一个最小的合法流。`models.json` 里给每种 API 配一个指向它的 provider，同一段带工具调用、图片、思考级别的对话分别经 pi 和“运行时 + 网关”发送，比较请求体和请求头（去掉 id、时间）。这一项确认思考参数、缓存和会话亲和字段、工具声明、system 消息的合并方式、图片缩放都和 pi 一样 |
| 网关 | `providers.list` / `models.list` 和直接创建的 `ModelRuntime` 结果相同；只给网关的凭据变量不出现在运行时进程和 Agent 终端的环境里；用 `registerNativeProvider` 注册一个假的 OAuth provider，走一遍提示和通知的转发、取消；网关重启时进行中的请求以可重试错误结束 |

`mock-llm.mjs` 不用改：网关同样通过 pi-ai 的 `openai-completions` 请求它。

## 实施阶段

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| R0 准备 | `runtime-protocol.ts`；`AgentProcess` 接口，`PiProcess` 适配成 `HostRequest` 和 `RunReport`；一致性测试框架，先录下 pi 的结果；技能目录的边界修正 | 现有测试全过；bridge 不再解析标题前缀 |
| R1 网关 | `gateway.ts`（`ModelRuntime`、HTTP 代理和超时设置、llama.cpp provider）、`ModelGatewayProcess`、网关协议；设置页面改为网关驱动：厂商列表、API Key 和附加配置、OAuth 登录；`get_available_models` 改问网关 | 网页上能完成一个 OAuth 登录（例如 GitHub Copilot 的设备码）和一个带附加配置的 Key（例如 Cloudflare）；现有的 pi agent 直接用上这些凭据；网关列出的可用模型和 pi 的 `get_available_models` 相同 |
| R2 内核 | loop、会话层、`llm.ts`、会话文件、系统提示词、技能、read / write / edit / ls / grep / find、bash 直接后端；用进程内的网关实现（`fauxProvider`）在测试进程里跑 | `test:runtime` 覆盖“测试”表的前五行 |
| R3 进程 | `worker.ts`、打包、`RuntimeProcess`、`engine` 字段；运行时连接网关，环境去掉凭据变量；tmux 终端后端；权限管线（边界、审批、审查模型）；自动重试；压缩；图片缩放；实测内存 | 厂商请求一致性测试通过；用 `ANYWHERE_DEFAULT_ENGINE=native` 新建一个没有桌面的 agent，能完成 mock 场景和真实模型的任务 |
| R4 模块 | 桌面工具和租约、工作区文件记录和 `check_write`、群组 `inject`、运行预算（含网关里的群组预算）、截图裁剪、`configure` | 一致性测试除白名单外全部一致；新建 agent 和群成员默认用 native |
| R5 切换 | `main` 改用 native（会话目录和格式不变，直接接续）；观察一段时间 | 之后删除 `agent/`、`PiProcess`、`verify-pi-team.ts` 和标题前缀常量，不再启动 pi 进程；pi-coding-agent 只作为网关的库保留；`typebox` 加为直接依赖（现在是被 pi 间接带进来的） |
| R6 改进 | 图片移出会话文件；MCP（如果需要）；按需再考虑其他 | — |

R1 不依赖运行时本身，先做的好处是：OAuth 订阅登录、完整的厂商设置马上对现有的 pi agent 生效，网关也在真实使用中先跑稳。

粗略规模：loop 约 400 行，会话层约 600 行，工具约 1000 行（不含搬过来的桌面和终端代码），会话文件和压缩约 800 行，协议、进程和配置约 500 行，网关约 700 行（含 llama.cpp provider 的移植），合计约 4000 行 TypeScript，另加测试和设置页面的改动。

## 风险

- **模型表现变化**：模型的表现很大程度取决于提示词和工具描述。第一版的工具描述、提示词片段、压缩提示词照搬 pi（MIT），只换掉开场白，再按一致性测试和实际使用逐步调整。
- **模糊匹配的边界情况**：pi 的 edit 模糊匹配有不少细节（匹配到时整行替换、保留原换行符）。只有编译后的代码可参考，需要自己补足测试用例。
- **继续依赖 pi-ai 和 pi 的 `ModelRuntime`**：这是为了厂商兼容和 pi 一致而有意保留的。`ModelRuntime` 虽然是公开导出，但 pi 的主要产品是命令行工具，这个接口可能随版本变化。对策：pi-ai 和 pi-coding-agent 一起钉版本、一起升级；只有 `gateway.ts` 用到它；每次升级跑厂商请求一致性测试和 `test-providers.ts`。万一以后不能用了，只需在网关里换实现，运行时和网关之间的协议不变。
- **网关是单点**：网关崩溃时所有 agent 的模型请求都会失败。服务器负责重启它，进行中的请求按可重试错误由运行时自动重试；网关进程只做模型调用，不跑工具，出问题的面比 pi 进程小。
- **pi 没有导出的部分要移植**：HTTP 代理和超时设置（约 30 行）、llama.cpp provider（约 300 行）。升级 pi 时对照它们的源码检查一遍，这两处写进升级清单。
- **会话格式由我们维护**：以后 pi 改格式不再影响我们，但我们的改动要同时改 `history-store.ts`。格式的子集在本文“会话文件”一节写明，测试里交叉验证读写两边。
- **过渡期两套引擎并存**：bridge 先统一到 `AgentProcess` 接口（R0），把差异关在两个进程类里；R5 之后尽快删掉 pi 那一套。

## 待决定的问题

1. **名字**：目录叫 `runtime/`，引擎值叫 `native`，是否要起一个正式名字。
2. **`<piAgentDir>` 里的用户文件**：pi 会读 `settings.json`、`AGENTS.md`、`SYSTEM.md`、`skills/`、`mcp.json`，运行时都不读（`auth.json`、`models.json`、`models-store.json` 由网关照旧读）。`settings.json` 里和请求有关的项（`transport`、`httpIdleTimeoutMs`、`retry.provider`、`thinkingBudgets`）网关也不读，用的是 pi 的默认值；如果有人手工改过，是否要让网关读这几项。是否保留 `skills/`（界面文案现在写的是“pi 的技能目录和 ~/.agents/skills”）；切换 `main` 时是否检查这些文件并提示用户。
3. **MCP**：profile 现在接受 `mcp__*` 工具模式，pi 也会加载 `<piAgentDir>/mcp.json`，但 anywhere 没有界面配置它。是否在 R6 做，还是明确不支持。
4. **默认引擎的切换时间**：R4 之后新 agent 默认 native，还是等 R5 一起切。
5. **提示词里是否加日期**：pi 不加。桌面任务（日程、文件按日期整理）可能需要；加了会让每天第一次请求的提示词缓存失效，但用补丁消息的话影响很小。
6. **运行轮数上限**：pi 没有。是否给所有 agent 一个默认上限（例如每次运行 200 轮）防止失控，还是只在群组里用预算。
7. **请求标识**：pi 默认发 `pi/<版本>` 的 User-Agent，并在 OpenRouter、NVIDIA NIM、OpenCode 的请求里带 pi 的署名头（`enableInstallTelemetry` 默认打开）；部分 OAuth 登录流程也默认以 pi 的名字登记（`LoginOptions.agentName`）。网关是沿用 pi 的标识（和现在的实际请求完全一样），还是换成 anywhere 自己的署名或不带署名。功能上没有区别，建议先沿用，保证请求一致。
8. **从 agent 环境里去掉凭据变量**：这是行为变化。agent 写的脚本如果依赖 `OPENAI_API_KEY` 之类的变量，会读不到。是默认去掉、提供放行名单，还是默认保留、可以选择去掉。
