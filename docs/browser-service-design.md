# 设计说明：浏览器服务（Harness as a Service）（方案）

状态：方案，还没有实现。第 1 阶段的接口写到了可以动手的程度，后面的阶段是方向和关键决定，动手前再细化。

浏览器服务是一个新的进程，和模型网关并列：它统一持有机器上所有 agent 的浏览器，所有操作浏览器的程序都成为它的客户端。CapySpark 自己的 `browser_*` 工具是客户端，browser-harness、Playwright 这类外部 harness 是客户端，最后连 CapyDesk 以外的 agent（Claude Code 等）也可以是客户端。服务在客户端和浏览器之间负责身份、隔离、审批、记录和资源。

起因是调研 [browser-harness](https://github.com/browser-use/browser-harness)（Browser Use 的开源项目，让编程 agent 写 Python 通过 CDP 操作浏览器，调研要点见文末附录）。结论是：直接把它装进 CapyDesk 能跑，但会绕过 CapyDesk 对浏览器的全部保护。该做的是把浏览器做成服务，让 browser-harness 这样的 harness 在保护之内接进来。

## 背景：现在的浏览器

浏览器工具的实现见 `docs/capyspark.md` 的 “Browser tools”。和本方案有关的几点：

- **浏览器属于 CapySpark 进程。** `capyspark/modules/browser.ts` 在 worker 里创建 `BrowserManager`（`capyspark/browser/manager.ts`），第一次使用时启动 Chrome，用 `--remote-debugging-pipe` 连接。worker 结束，管道关闭，Chrome 跟着退出。agent 重启（改设置、崩溃、空闲后再用），浏览器和它的标签页都没了。
- **每个实例一个配置目录。** 配置目录是实例目录下的 `browser/`（`path.dirname(config.paths.tmp)`，即 `instructionsFile` 所在目录）。群聊成员实例（`groups/<id>/members/<agent>/`）、定时任务实例、测试实例各有自己的目录：在私聊里登录过的网站，到群聊或定时任务里还要再登录。
- **只有 CapyDesk 自己的工具能用。** 用管道就是为了不开调试端口：沙箱和主机共用网络，一个端口会让任何 agent 的命令都能接管这个浏览器和它的 cookie。代价是外部 harness 无法接入。
- **保护是在工具这一层做的。** URL 策略（`policy.ts`）在 `browser_navigate` 里检查；点击、输入的审批依赖 ref 描述出的元素（`button "Place order"`）。页面自己的跳转、外部 harness 的坐标点击都不在保护范围内。
- **名额由 worker 申请。** 启动前 worker 用 `browser_start` 请求问服务器（`AgentRegistry.browserRequest`：最多 `maxBrowsers` 个，Linux 上需要约 384 MiB 空闲内存，必要时停掉空闲 agent），结束时报 `browser_stopped`。

## 目标

1. 浏览器的生命周期和 agent 进程分开：agent 重启后浏览器、标签页和登录状态都还在。
2. 一个 agent 一个浏览器身份：它的私聊、群聊成员实例、定时任务共用登录状态，互不干扰。
3. 外部 harness（先是 browser-harness，然后是 Playwright、Chrome DevTools MCP）不改代码就能接入 agent 的浏览器，而且接入后仍然受隔离、审批和记录的约束。
4. 保护下沉到浏览器协议这一层：不管客户端是谁、页面怎么跳转，URL 策略都生效；坐标点击也能还原成元素交给审批。
5. 用户能看到、能接管任何 agent 的浏览器，包括无头的。
6. 浏览器来源可替换：本机 Chrome、云浏览器、用户自己电脑上的 Chrome。
7. 最终能把 CapyDesk 的浏览器作为服务提供给外部 agent。

不做：自己实现浏览器自动化库（页面读取和操作继续用现有的 `page-script.ts`、`snapshot.ts`）；Chrome 以外的浏览器；在一个配置目录里同时跑多个 Chrome 进程。

## 核心决定

**服务是父进程，继续用管道。** Chrome 由服务启动，服务握着管道。没有调试端口，安全性和现在一样；浏览器的生命周期从 worker 移到服务。服务照搬模型网关的模式（`lib/agent/model-gateway.ts`、`capyspark/gateway.ts`）：一台机器一个进程，服务器通过 stdio 管理它、给每个客户端发令牌，客户端走 Unix socket，崩溃后服务器按退避重启它。

**对外的契约是标准 CDP。** 客户端连上服务后，说的就是 Chrome DevTools Protocol，服务转发给浏览器。不做 browser-harness 私有协议的兼容层：它的守护进程协议是一行一个 JSON、十几个 meta 命令、带版本号（`PROTOCOL = 2`），项目还在快速变化，兼容它要一直跟着改。标准 CDP 让 browser-harness（`BU_CDP_WS`）、Playwright（`connectOverCDP`）、Chrome DevTools MCP（`--wsEndpoint`）都能接入，CapySpark 自己的 `BrowserManager` 也只需要换一个传输层。

**服务自己做多路复用，不靠 Chrome 的多客户端端口。** Chrome 的调试端口本身支持多个客户端，用它最省事，但端口在本机谁都能连，`/json/version` 还会把 WebSocket 地址告诉任何人。所以第 2 阶段由服务把一个管道连接分给多个客户端：改写请求 id、记录每个会话属于谁、按归属分发事件。这是本方案最难的部分。

**身份是 agent，隔离单位是配置目录。** 一个 agent 一个浏览器（一个配置目录）；它的各个实例和各种客户端是这个浏览器的 owner，按标签页隔离，做法借鉴 browser-harness：每个 owner 只看得到、只能操作自己的标签页。需要不同信任级别时用不同的配置目录，不靠 owner 隔离。

**客户端分两种信任级别。** `tools` 是 CapySpark 自己的浏览器工具：每个动作在工具层已经审批过，服务不再拦。`raw` 是拿到 CDP 令牌的其他程序（harness、MCP 服务器、外部 agent）：受方法白名单、网络层 URL 策略和动作防火墙约束。

**诚实的安全边界。** `raw` 客户端可以 `Runtime.evaluate`，在页面里做任何事（读 cookie、用 JS 提交表单），动作防火墙拦不住。所以对 `raw` 客户端，真正的边界是“这个配置目录里登录了什么”：代码操作浏览器默认关闭，要在 agent 设置里明确打开；用户自己的浏览器只能显式授予。

**分阶段，第 1 阶段只换地基。** 第 1 阶段把浏览器搬进服务，一个浏览器只有一个客户端，CDP 原样转发，工具行为不变。多客户端、外部接入、审批下沉都在后面的阶段。

## 架构

```
  客户端
   CapySpark 的 browser_* 工具 (tools)   browser-harness / MCP 服务器 (raw)   外部 agent (raw)
        │ Unix socket, JSONL                │ ws://127.0.0.1:<port>/cdp/<令牌>     │ wss://<域名>/cdp/<令牌>
        │                                   │ （第 2 阶段）                         │ （第 5 阶段，经 server.ts）
  ┌─────▼───────────────────────────────────▼───────────────────────────────────▼─────┐
  │ 浏览器服务 capyspark/browser-service.ts                                              │
  │   接入   令牌 → 身份（浏览器、agent、实例、信任级别）                                   │
  │   路由   请求 id 改写、会话和标签页归属、事件分发            （第 2 阶段起）             │
  │   策略   方法白名单、网络层 URL 拦截、动作防火墙              （第 2、3 阶段）           │
  │   记录   审计、下载、截屏流                                  （第 2、3 阶段）           │
  │   资源   启动、名额、空闲停止、崩溃处理                                                │
  └─────┬──────────────────────────────┬──────────────────────────────┬───────────────┘
        │ 管道（fd 3/4）                │ CDP URL                        │ 反向连接（第 4 阶段）
     本机 Chrome（每个配置目录一个）       云浏览器                         用户电脑上的 Chrome

  服务器 ⇄ 服务：stdio JSONL（令牌、停止浏览器；服务反过来问名额、报告启动和退出）
```

进程关系：

- `server.ts` → `AgentRegistry` → `BrowserService`（`lib/agent/browser-service.ts`，服务器这一侧，相当于 `model-gateway.ts`）→ 服务进程（`capyspark/browser-service.ts`，生产环境跑 `build/capyspark/browser-service.mjs`）→ Chrome 进程。
- 服务和模型网关一样是服务器的子进程，服务器退出时它停止所有浏览器。浏览器和桌面一样，是贵而且有状态的资源，以后可以像桌面一样脱离服务器独立存活（见“待决定的问题”）。
- 服务的代码在 `capyspark/` 下，遵守同样的规则：不引入 Next 或 React，共享类型放在不依赖其他模块的 `lib/agent/browser-service-protocol.ts`。

## 概念

| 名称 | 含义 |
|---|---|
| 浏览器（browser） | 一个配置目录加上用它运行的 Chrome 进程（或一个远程浏览器）。id：第 1 阶段是实例 id，第 2 阶段起是 agent id |
| 客户端（client） | 一条连到服务的连接，带一个令牌 |
| 身份（identity） | 令牌对应的信息：浏览器、agent、实例、信任级别、显示器、下载目录 |
| owner | 浏览器里的一个使用者，标签页按 owner 归属：一个实例的工具、一个实例的 harness、用户。第 2 阶段起才有意义 |
| 信任级别 | `tools`（CapySpark 的浏览器工具）或 `raw`（其他持 CDP 令牌的程序） |

## 第 1 阶段：浏览器交给服务

目标：Chrome 的所有权从 worker 移到服务；一个浏览器同时只有一个客户端；CapySpark 的浏览器工具行为不变，`scripts/test-capyspark-browser.ts` 不改就能通过。

### 文件

| 文件 | 内容 |
|---|---|
| `capyspark/browser-service.ts` | 服务进程入口：stdio 管理通道、Unix socket、浏览器表 |
| `capyspark/browser-service/browsers.ts` | 一个浏览器的生命周期：启动（复用 `browser/launch.ts`，管道）、空闲停止、退出处理 |
| `capyspark/browser-service/clients.ts` | 客户端握手、令牌检查、CDP 转发、断开时清理会话 |
| `capyspark/browser/service-transport.ts` | 客户端这一侧：实现 `cdp.ts` 的 `Transport`，连服务的 socket |
| `lib/agent/browser-service.ts` | 服务器这一侧：启动和重启服务、发令牌、回答服务的请求 |
| `lib/agent/browser-service-protocol.ts` | 两个通道的消息类型，不依赖其他模块 |
| `lib/agent/capyspark-entry.ts` | 加 `browserServiceEntry()`，`CAPYDESK_BROWSER_SERVICE_ENTRY` 覆盖 |
| `scripts/build-capyspark.mjs` | 多打包一个入口 |

### 服务器 ⇄ 服务（stdio，JSONL）

和模型网关的管理通道同样的格式：请求带 `id`，回复是 `response`。

```ts
/** 一个浏览器是谁的、在哪里运行。服务器在发令牌时给出。 */
export interface BrowserIdentity {
  /** 第 1 阶段：实例 id（main、g-<群>-<agent>、s-<任务>、t-<agent>），和现在一个实例一个浏览器相同。 */
  browserId: string;
  /** 基础 agent：名额、窗口归属、用量都算它的。 */
  agentId: string;
  instanceId: string;
  /** 配置目录，第 1 阶段不搬家：<实例目录>/browser。 */
  profileDir: string;
  /** 可见浏览器所在的 X 显示器；null 表示无头。 */
  display: string | null;
  /** CAPYDESK_BROWSER_ARGS 解析后的参数。 */
  extraArgs: string[];
}

/** 服务器 → 服务 */
export type BrowserServiceAdmin =
  | { type: "register_token"; token: string; identity: BrowserIdentity; trust: "tools" }
  | { type: "revoke_token"; token: string }
  /** 停止一个浏览器：agent 被停掉腾内存、agent 被删除、配置变化、服务器关闭。 */
  | { type: "stop_browser"; browserId: string; reason: string }
  | { type: "list_browsers" };

/** 服务 → 服务器（服务器回答） */
export type BrowserServiceRequest =
  /** 原来 worker 的 browser_start：还有没有名额和内存。回答 { ok: true } 或 { ok: false, error }。 */
  | { op: "admit"; browserId: string; agentId: string }
  /** 原来 worker 的 opened：可见浏览器的进程号，用来把窗口归给 agent。 */
  | { op: "launched"; browserId: string; agentId: string; pid: number }
  /** 原来 worker 的 browser_stopped：名额空出来了。 */
  | { op: "closed"; browserId: string; reason: string };
```

`admit` 的处理就是现在的 `browserRequest`，只是调用方从 worker 换成了服务，拒绝时的文字不变（它会原样出现在工具结果里）。注册表里的 `browsers` 集合改由 `admit` 和 `closed` 维护。

### 客户端 ⇄ 服务（Unix socket，JSONL）

socket 在 `<stateDir>/run/browser.sock`；路径过长时和 `gateway.sock` 一样改用私有临时目录。socket 文件权限 600。

```
→ {"type":"hello","token":"…","protocol":1}
← {"type":"hello_ok","browserId":"main","running":false,"visible":true,"nextRef":1}
→ {"type":"open"}
← {"type":"opened","pid":4242,"fresh":true}
   或 {"type":"error","error":"This machine runs at most 1 agent browser at once …"}
```

`open` 之后，每一行就是一条 CDP 消息：和管道里的 JSON 完全相同，只是用换行而不是 NUL 分隔。服务原样转发，不改写。

```
→ {"id":1,"method":"Target.getTargets"}
← {"id":1,"result":{"targetInfos":[…]}}
← {"method":"Target.targetCreated","params":{…}}
```

几条规则：

- **控制消息**有 `type` 字段、没有 `id` 和 `method`，和 CDP 消息不会混淆。除了握手，还有：
  - `{"type":"state","nextRef":57}`（客户端 → 服务）：报告 ref 计数器，见下面的“ref 的延续”。
  - `{"type":"closed","reason":"…"}`（服务 → 客户端）：浏览器结束了，随后服务关闭连接。
- **一个浏览器只有一个客户端。** 第 2 阶段之前，新客户端连上同一个浏览器时，旧连接被关闭（`closed`，原因“另一个连接接管了浏览器”）。正常情况下不会发生：一个实例同一时间只有一个 worker。
- **断开就是离开。** 客户端断开时（worker 退出、重启、崩溃），服务对这个客户端附加的每个会话发 `Target.detachFromTarget`。服务从转发的 `Target.attachToTarget` 回复里记下会话 id。浏览器不停。
- **客户端不能关浏览器。** 客户端发的 `Browser.close` 由服务直接回答成功、不转发；浏览器由服务决定何时停止。
- **令牌**由服务器在启动 worker 时发（`register_token`），worker 结束时吊销，和模型网关的令牌一样随 `CapySparkConfig` 传给 worker（新字段 `browserService: { socket, token }`）。

### 生命周期

- **启动**：收到 `open` 而浏览器没在运行时，服务先问服务器 `admit`；同意后用 `launch.ts` 启动（管道，参数和现在相同），报告 `launched`。启动失败时报告 `closed`，名额还给服务器。
- **停止**，以下任一情况：
  1. 没有客户端已经超过空闲时间：和 agent 的空闲停止一样，内存 4 GiB 以下 10 分钟，以上 30 分钟；
  2. 服务器发来 `stop_browser`：注册表停掉空闲 agent 腾内存时（`stopAgent`）也停它的浏览器，这样名额和内存的计算不变；
  3. Chrome 自己退出了。

  停止的方式和现在 `BrowserManager.close()` 相同：`Browser.close`，等 1.5 秒，再杀进程组。
- **agent 重启**（改设置、`requestRestart`、崩溃）：浏览器留着，新的 worker 重新 `hello`，标签页和页面都还在。这是第 1 阶段唯一能感觉到的变化。
- **服务崩溃**：管道断了，Chrome 跟着退出；客户端收到连接关闭，`BrowserManager` 照现在的逻辑记一条“浏览器关闭了，下一个浏览器工具会重新启动它”；服务器按退避重启服务（照抄 `model-gateway.ts` 的 `RESTART_DELAY_MS`、`STABLE_MS`）。
- **服务器关闭**：`AgentRegistry.shutdown` 在停 worker 之后停服务，服务停掉所有浏览器。和现在一样，服务器重启后浏览器不会自动恢复，登录状态在配置目录里。

### CapySpark 这一侧的改动

`BrowserManager` 的页面读取和操作不动，只换“浏览器从哪来”：

- `launch()` 不再自己启动 Chrome，改为连服务：`hello`；浏览器没运行而且是可见的，先照旧问桌面使用权（`beforeFocus`），再 `open`；拿到 `CdpConnection`（用 `ServiceTransport`）。之后的初始化（`Target.setDiscoverTargets`、`Target.getTargets`、`Browser.setDownloadBehavior`）不变。
- `hello_ok.running` 为 true 时是接上一个已有的浏览器：`Target.getTargets` 拿到现有标签页，`current` 取最后一个，和现在打开浏览器时的逻辑一样。
- `close()` 改为断开连接，不再发 `Browser.close`；`process.on("exit")` 里杀浏览器的处理去掉。
- 模块里的 `beforeLaunch`（`browser_start`）、`onClosed`（`browser_stopped`）、`onLaunched`（`opened`）三个钩子去掉，改由服务向服务器报告。`ServerRequest` 里的 `BrowserRequest` 随之删除。
- 下载在第 1 阶段仍由客户端处理（客户端设置下载方式、移动文件、报告 `files_changed`）。只有一个客户端，这样做没有冲突。第 2 阶段移到服务。
- `CAPYDESK_BROWSER_TRANSPORT=port` 保留，变成服务内部的选项，只用于排查问题。

### ref 的延续

现在 ref 编号在每个 worker 里从 1 开始递增，旧 ref 会被拒绝，因为浏览器总是跟着 worker 一起重新开始。浏览器活过 worker 以后，会话里还留着旧的 ref：如果新 worker 又从 `e1` 开始编号，模型手里的 `e12` 可能指向另一个元素。所以客户端每次快照后发 `state` 报告 `nextRef`，服务按浏览器记住，下一个客户端在 `hello_ok` 里拿到它，从那里继续编号。旧 ref 在新的隔离环境里查不到，照旧被拒绝（“不在当前页面上，请重新快照”）。

### 行为变化（对用户和模型）

| 情况 | 现在 | 第 1 阶段之后 |
|---|---|---|
| 改了 agent 设置、agent 重启 | 浏览器关闭，标签页丢失 | 浏览器和标签页都在 |
| agent 空闲被停 | 浏览器跟着停 | 一样（`stop_browser`） |
| 名额不够 | 工具报错（注册表的文字） | 文字相同，经服务转达 |
| 可见浏览器的窗口归属 | worker 报 `opened` | 服务报 `launched`，效果相同 |
| 服务器重启 | 浏览器不恢复 | 一样 |

### 测试

- `scripts/test-capyspark-browser.ts`（装了 Chrome 才跑）不改，经服务运行。
- 新增 `scripts/test-capyspark-browser-service.ts`，用一个假浏览器（一个 Node 脚本，在 fd 3/4 上说 CDP，记录收到的消息）测试服务本身，不需要 Chrome：
  - 未知令牌、吊销后的令牌被拒绝；
  - `admit` 被拒时错误文字原样到达客户端，名额没有被占用；
  - 客户端断开后它附加的会话被分离，浏览器继续运行；
  - 空闲超时和 `stop_browser` 停止浏览器，并报告 `closed`；
  - 客户端发的 `Browser.close` 不会转发给浏览器；
  - 第二个客户端连同一个浏览器时，第一个被关闭；
  - `nextRef` 在客户端之间延续；
  - 服务崩溃时客户端收到关闭；
  - 服务不监听任何 TCP 端口。
- 注册表的名额测试（`scripts/test-agent-*.ts`）改为经服务的 `admit` 和 `closed`。
- agent 测试（`npm run agent:test`）的浏览器检查不改，必须通过。

## 第 2 阶段：多客户端和 CDP 网关

到这一步，一个浏览器可以同时有多个客户端，外部 harness 只靠配置就能接入。

### 一个 agent 一个浏览器

- 浏览器 id 改为 agent id，配置目录搬到 `<stateDir>/browsers/<agent id>/profile/`：沿用 agent 自己实例（私聊）的 `browser/`，用一次 rename 搬过去，在原处留一个链接（和 `migrateCapySparkDir` 的做法一样）。成员实例、任务实例的旧配置目录不合并，放进回收站，并在更新说明里讲清楚：这些地方要重新登录一次。
- 实例变成 owner：`main`、`g-<群>-<agent>`、`s-<任务>`、`t-<agent>` 各自有自己的标签页和“当前标签页”，互相看不到。
- 测试实例（`t-<agent>`）继续用独立的临时配置目录，不碰 agent 的登录状态。

### 路由

服务和浏览器之间是一个管道连接，客户端各自有一套请求 id 和会话。服务负责：

- **改写请求 id**：客户端的 id 映射到服务自己的 id，回复按映射送回。
- **会话归属**：`Target.attachToTarget`（以及自动附加产生的会话）属于发起它的客户端；带 `sessionId` 的事件只送给这个客户端。
- **标签页归属**：按 owner 记录，规则照 browser-harness 的 daemon：每个 owner 只看到自己的标签页；`Target.getTargets` 和 `Target.targetCreated` 等事件里，别人的标签页被隐藏；对别人的标签页发 `Target.attachToTarget`、`closeTarget`、`activateTarget` 一律拒绝。页面自己打开的新标签页归打开它的 owner（看 `openerId`）。
- **浏览器级的设置由服务掌握**：`Browser.setDownloadBehavior` 由服务设置，客户端发的不转发。下载事件按 `frameId` 找到标签页、再找到 owner，文件存进这个 owner 所属实例的主工作区（群聊成员就是群工作区），由服务报告 `files_changed`。
- **自动附加**：`Target.setAutoAttach` 在浏览器级是整个连接共用的设置，多个客户端会互相冲突。服务自己开启自动附加，再按每个客户端的请求模拟它应看到的 `attachedToTarget` 事件。Playwright 大量依赖这个，所以先支持 browser-harness，Playwright 放在后面。

### 方法白名单（`raw` 客户端）

按 domain 放行，例外单列。初始表：

| 放行 | 拒绝 |
|---|---|
| `Page`、`Runtime`、`DOM`、`DOMSnapshot`、`CSS`、`Input`、`Accessibility`、`Emulation`、`Log`、`Network`（不含下列例外）、`Fetch`（只在自己的会话上）、`Target`（受归属限制）、`Browser.getVersion` | `Browser.close`、`Browser.crash`、`Browser.setDownloadBehavior`、`Browser.grantPermissions`、`Target.createBrowserContext`、`Target.exposeDevToolsProtocol`、`Storage.getCookies`（不限网站的 cookie 读取）、`Network.getAllCookies`、`Network.loadNetworkResource`（按 URL 加载，可能读到本地文件）、`Page.handleFileChooser`、`SystemInfo`、`Tracing` |

被拒绝的方法回复标准的 CDP 错误（`{"error":{"code":-32601,"message":"… is not allowed for this client"}}`），客户端不会因此挂起。

放行的方法里还有几个要检查参数，因为 Chrome 在沙箱外读写文件：`DOM.setFileInputFiles` 和 `Input.dispatchDragEvent`（`data.files`）的路径只允许 owner 所属实例的 tmp（沙箱里的 `/tmp` 要换算成实例目录下的 `tmp/`）和它的工作区；`Page.navigate`、`Target.createTarget` 的 URL 先用 `checkUrl` 检查，比网络层拦截更早给出清楚的错误。做法和 `docs/browser-gate-design.md` 的网关相同。

### 网络层的 URL 策略

服务给每个标签页附加一个自己的会话，开启 `Fetch.enable`，只拦文档请求（`resourceType: "Document"`）。每个文档请求先用 `policy.ts` 检查：CapyDesk 自己的界面、`file:`、`chrome:`、带账号密码的 URL 一律拒绝（`Fetch.failRequest`）。不管导航来自 `Page.navigate`、链接、表单还是页面脚本，都生效，`tools` 客户端也不例外。现在“页面可以链接到 Chrome 允许的任何地方”这条局限从此消失。代价是每个文档请求多一次往返。

### CDP 端点和令牌

- 服务在 `127.0.0.1` 的一个随机端口上提供 WebSocket：`ws://127.0.0.1:<port>/cdp/<令牌>`，并在 `http://127.0.0.1:<port>/cdp/<令牌>/json/version` 返回这个地址，给只认 HTTP 端点的客户端用（browser-harness 的 `BU_CDP_URL`、Playwright）。
- 端口谁都连得上，但没有令牌什么也做不了；令牌在 URL 里，比较时用常量时间。
- 令牌只发给打开了“允许用代码操作浏览器”的 agent（profile 新字段 `browser.cdp: boolean`，默认关；默认 agent `main` 也关）。它是 worker 的环境变量 `CAPYSPARK_CDP_WS`、`CAPYSPARK_CDP_URL`。
- bash 命令能读到它们，是因为 Agent Terminal 每条命令都会重新导出 `DISPLAY`、`PI_*` 和 `CAPYSPARK_*` 变量（`capyspark/terminal.ts` 的 `run`）。tmux 服务器保留的是它启动时的环境，所以不能靠它继承：worker 重启、令牌换了以后，旧环境里还是旧令牌。下面接入 browser-harness 要用到的几个变量也照此按命令导出。
- MCP 服务器的配置可以写 `${CAPYSPARK_CDP_WS}`：模型网关解析 `mcp.json` 时保留 `CAPYSPARK_` 开头的占位符，由 worker 在启动 stdio 服务器时换成自己的值（现在 `${VAR}` 是在网关里按网关的环境解析的）。
- 令牌的寿命和 worker 相同：worker 启动时发，结束时吊销。

### 接入 browser-harness

agent 打开 `browser.cdp` 后，Agent Terminal 给它的每条命令导出 browser-harness 认识的变量，原版 CLI 和技能不用改：

```
BU_CDP_WS=$CAPYSPARK_CDP_WS       # 连服务，不去找本机 Chrome，也不会自己启动 Chrome
BH_HOME=/tmp/browser-harness       # 沙箱里 /tmp 是 agent 自己的 tmp；不设的话它要写 ~/.config/browser-harness
BH_OWNER=<实例 id>                  # 同一实例的命令共用标签页
ANONYMIZED_TELEMETRY=false         # 关掉它的遥测（PostHog）
BROWSER_USE_OFFLINE=1              # 关掉反馈和运行报告上传
```

它自己的守护进程在 agent 的沙箱里运行，是服务的一个 `raw` 客户端。它的 SKILL.md 要求 agent 每次任务后向 Browser Use 发反馈，导入技能时这一节删掉。MCP 方式（`browser-harness-mcp`）同理，env 里写 `"BU_CDP_WS": "${CAPYSPARK_CDP_WS}"`，并把 `browser_feedback`、`browser_report_run` 设为 `hidden`。

## 第 3 阶段：动作防火墙、审计、实时画面和接管

### 动作防火墙（`raw` 客户端）

- 拦下 `Input.dispatchMouseEvent`（`mousePressed`）、`Input.dispatchTouchEvent`、在表单里按 Enter 的 `Input.dispatchKeyEvent`、`DOM.setFileInputFiles`。
- 用 `DOM.getNodeForLocation` 加无障碍树把坐标还原成元素，写成和工具卡片一样的描述：`button "Place order"`、`link "Next" (https://…)`。
- 按 agent 的审批模式决定（服务向服务器发 `approve` 请求，带 agent、实例、元素描述、页面 URL）：
  - `auto`：放行；
  - `user`：弹审批卡片；
  - `agent`：服务器让这个 agent 的 worker 用审查模型判断（新的 worker 命令 `review`，复用 `permission` 模块的审查器）。
- 等待审批时这条 CDP 请求一直挂着，最多 30 秒；超时就回复错误“正在等待用户批准，批准后重试同一个动作”。批准结果按（owner、元素描述、页面来源）缓存 2 分钟，重试时直接放行。
- `tools` 客户端不经过防火墙，它的动作已经在工具层审批过。

### 审计

服务看得到全部 CDP 流量，记下语义化的事件：主框架的导航、点击了什么元素、在哪个输入框里输入了多少字（密码框只记“输入了密码”）、下载、上传、被拒绝的方法和 URL。写到 `<stateDir>/browsers/<agent id>/audit.jsonl`，并作为自定义条目写进对应实例的会话，运行报告里就能看到 harness 在一次运行中对浏览器做了什么，而不只是一条 bash 命令。

### 实时画面和接管

- 界面打开一个 agent 的浏览器视图时，服务对这个 owner 的当前标签页 `Page.startScreencast`（JPEG，限制帧率），帧经服务器送到订阅的浏览器标签页（新的 `ServerMessage`）。无头浏览器也能看，不依赖 VNC。
- 接管：界面发来的鼠标和键盘事件由服务以 owner “用户”转发；接管期间，agent 客户端的输入类请求返回错误“用户正在操作这个浏览器”，交还后恢复。和桌面的 `take_over`/`hand_back` 对应。

## 第 4 阶段：浏览器来源（provider）

```ts
interface BrowserProvider {
  kind: "local" | "cdp" | "connector";
  /** 得到一个 CDP 连接（管道或 WebSocket）。 */
  connect(identity: BrowserIdentity, signal: AbortSignal): Promise<CdpConnection>;
  stop(browserId: string): Promise<void>;
}
```

- `local`：现在的做法，本机 Chrome，管道。
- `cdp`：任意 CDP 端点（Browser Use Cloud、Browserless 等），配置是 URL 加可选的请求头，密钥和模型的密钥一样只在服务里。云浏览器按时长收费，空闲停止要更积极。
- `connector`：用户自己电脑上的 Chrome。电脑上运行一个小程序，在 `chrome://inspect` 打开远程调试并点 Allow 后，用本机 CDP 连上 Chrome，再主动用 WSS 连到 CapyDesk（`wss://<域名>/connector/<配对令牌>`）。VM 上不新开任何入口。因为是用户本人的身份，额外的规则：
  - 只能显式授予某个 agent；
  - 按网站授权，默认什么网站都不行；
  - 默认每个动作都要用户批准；
  - cookie 类方法一律拒绝。

## 第 5 阶段：对外服务

- 端点：`wss://<域名>/cdp/<令牌>`（CDP）和 `https://<域名>/mcp/browser/<令牌>`（MCP，提供 CapyDesk 自己那套基于 ref 的浏览器工具）。在 `server.ts` 里，排在访问码检查之后，和 `/api/hooks/` 一样有自己的权限：`isPublicPath` 放行，令牌检查，只接受 HTTPS 或本机（`AccessGuard.allowsSecret`）。
- 令牌：在界面里为某个 agent 的浏览器（或一个专用的配置目录）创建，有期限、可吊销，只保存哈希（同任务的 webhook 令牌）；信任级别是 `raw`，审批模式按令牌单独设置。
- 外部客户端是一个 owner（“外部：<名称>”），它的动作出现在审计和实时画面里，用户能随时接管或吊销。

到这一步，Claude Code、Cursor 这些 agent 就能使用 CapyDesk 上那些常驻、已登录、受审计的浏览器。

## 第 6 阶段：网站经验和 helpers

- **网站经验**做成知识库（`docs/okf-knowledge-design.md`）：一个“网站经验”库，挂给需要的 agent。可以从 browser-harness 的 `domain-skills/`（MIT，约 195 个网站）改写导入，保留出处。agent 用 `write` 挂载维护它，现有的写入守卫、版本和人工确认直接适用。
- **helpers**：browser-harness 让 agent 把缺的函数写进 `agent_helpers.py`。在 CapyDesk 里，它放在 agent 主工作区的 `browser-helpers/`（`BH_AGENT_WORKSPACE` 指向这里），有版本、能撤销。要变成所有 agent 共享，由用户在界面上确认后复制到共享位置。

## 安全

| 威胁 | 应对 | 阶段 |
|---|---|---|
| 别的 agent 的命令接管这个浏览器和它的 cookie | 不开调试端口（管道）；CDP 端点要令牌；令牌只给对应 agent，随 worker 吊销 | 1、2 |
| agent 打开 CapyDesk 界面，自己批准自己的审批卡片 | 网络层 URL 拦截，不管导航从哪来 | 2 |
| 页面里的提示注入让 agent 下单、发帖 | 动作防火墙把坐标还原成元素后交给审批 | 3 |
| `raw` 客户端用 JS 绕过防火墙 | 承认拦不住：`browser.cdp` 默认关；审计全部记录；需要时用单独的配置目录 | 2、3 |
| agent 读走全部 cookie | 拒绝 `Storage.getCookies`、`Network.getAllCookies`；页面内的 `document.cookie` 拦不住（同上） | 2 |
| 令牌泄露 | 令牌只能操作一个浏览器；内部令牌随 worker 吊销；对外令牌有期限、可吊销、只走 HTTPS | 2、5 |
| 用户自己的浏览器被滥用 | connector 只能显式授予；按网站授权；默认每个动作都问；拒绝 cookie 类方法 | 4 |
| harness 把数据发给第三方 | 默认关掉 browser-harness 的遥测和反馈；导入技能时删掉反馈要求 | 2 |

没有工作区边界的 agent 和服务器是同一个用户，能读状态目录，也能读进程的环境变量（`/proc/<pid>/environ`），所以能拿到其他 agent 的令牌。这和现在 `docs/remote-access.md` 里写的局限相同：要隔离，就给 agent 开工作区边界。

## 资源

- 名额和内存的规则不变（`maxBrowsers`，约 384 MiB 一个），只是由服务申请。2 GiB 的机器上同时只能有 1 个浏览器。第 2 阶段起，一个 agent 的各个实例共用一个浏览器，比现在每个实例一个更省。
- 多个 owner 共用一个浏览器时，空闲时间按最后一个客户端离开算。
- 实时画面限制帧率，没有人看时不推。
- 审计文件按天轮换，保留期和工作区版本一样用 `keepDays`。

## 存储

| 路径 | 内容 | 阶段 |
|---|---|---|
| `<stateDir>/run/browser.sock` | 服务的 socket | 1 |
| `<实例目录>/browser/`、`browser-downloads/` | 配置目录和下载暂存，位置不变 | 1 |
| `<stateDir>/browsers/<agent id>/profile/` | agent 的配置目录（从私聊实例的 `browser/` 搬来，原处留链接） | 2 |
| `<stateDir>/browsers/<agent id>/staging/` | 下载暂存 | 2 |
| `<stateDir>/browsers/<agent id>/browser.json` | provider、创建时间、`nextRef` | 2 |
| `<stateDir>/browsers/<agent id>/audit.jsonl` | 审计 | 3 |
| `<stateDir>/browsers/tokens.json` | 对外令牌（只存哈希），权限 600 | 5 |

## 需要先验证的事

动手第 2 阶段之前，先用真的 Chrome 和真的客户端确认：

1. browser-harness 连 `BU_CDP_WS` 时用到哪些 CDP 方法（跑它自己的 `tests/integration/`，在服务里记录），白名单和路由要覆盖它们。
2. 它在连上之后会不会调用 `Browser.*` 或浏览器级的 `Target.setAutoAttach`，被拒绝时能不能继续工作。
3. Playwright `connectOverCDP` 在“看不到别人的标签页”的情况下能不能正常工作，需要模拟哪些浏览器级的回复。
4. `Fetch` 拦截文档请求对页面加载时间的影响。
5. 同一个页面上多个客户端各自创建隔离环境（`Page.createIsolatedWorld`），互不影响。

## 局限

- `raw` 客户端在页面里能做任何事，防火墙只覆盖输入事件。
- 服务崩溃会带走所有浏览器（管道断开），登录状态在磁盘上，标签页不保留。
- 第 1 阶段里成员实例和任务实例仍然各有各的登录状态，第 2 阶段才合并，而且旧的登录状态不迁移。
- 实时画面是截屏流，延迟和清晰度不如 VNC，用于查看和简单接管。

## 待决定的问题

1. **服务是否脱离服务器独立存活。** 像桌面那样独立存活（配合 systemd 的 `KillMode=process`），服务器重启时浏览器和标签页都能保留，但服务器要能重新接上一个已在运行的服务（socket 还在、令牌要重新登记）。建议第 1 阶段先做成子进程，稳定后再改。
2. **令牌寿命。** 随 worker 轮换最安全，但 browser-harness 的守护进程启动时就记下了 `BU_CDP_WS`，worker 重启后要重启它的守护进程。另一种做法是每个实例一个稳定的令牌，agent 停止或删除时才吊销。
3. **代码模式的默认值。** `browser.cdp` 默认关；要不要对边界为 `strict` 的 agent 直接禁用。
4. **审计写进会话的粒度。** 每个动作一条会让会话文件变大，可以按一次 bash 命令汇总成一条。
5. **云浏览器的计费上限**放进 agent 的 `budget`，还是单独设置。

## 实施阶段

1. 浏览器交给服务：服务进程、管理通道、客户端协议、生命周期、ref 延续；CapySpark 浏览器工具改用服务；行为不变。
2. 多客户端和 CDP 网关：一个 agent 一个浏览器和配置目录迁移、路由、方法白名单、网络层 URL 策略、下载移到服务、CDP 端点和令牌、`browser.cdp` 设置、browser-harness 接入说明。
3. 动作防火墙、审计、实时画面和接管。
4. provider：云浏览器、connector。
5. 对外服务：CDP 和 MCP 端点、令牌管理界面。
6. 网站经验知识库和 helpers。

每个阶段单独可用：第 1 阶段之后浏览器能活过 agent 重启；第 2 阶段之后 browser-harness 能接入；第 3 阶段之后它的动作能被审批。

在这之前，可以先用 `docs/browser-gate-design.md` 的浏览器网关（已实现，`capyspark/browser-gate/`）让一个 agent 用上 browser-harness：一个独立的进程，由服务器为设置里选了 browser-harness 的 agent 运行（也可以用 systemd）。它的令牌校验、方法白名单、参数检查和登录模式以后搬进第 2 阶段。

## 附录：browser-harness 调研要点

2026-12 调研，版本 0.1.15，MIT 许可，Python 3.11 以上（依赖 `cdp-use`、`fetch-use`、`pillow`、`websockets`）。README 说明它已经成为 `browser-use` 命令行工具的内核，原来的 `browser-harness` 命令照样能用。

- **结构**：每个浏览器一个守护进程（`daemon.py`，约 70 KB）握着 CDP 连接；命令行 `browser-harness <<'PY' … PY` 把 Python 片段交给 `run.py` 执行，常用函数（`new_tab`、`click_at_xy`、`js`、`page_info`、`capture_screenshot`、`upload_file`、`cdp(...)` 等）预先导入，每次调用经 Unix socket 发一行 JSON 给守护进程（`_ipc.py`，`PROTOCOL = 2`）。
- **owner 模型**：一个连接、多个 owner（`BH_OWNER`，否则用 `CLAUDE_CODE_SESSION_ID` 或 `CODEX_THREAD_ID`），标签页按 owner 归属，别人的标签页显示为空 URL，操作会得到 `tab-taken` 错误；空闲的 owner 的标签页在 30 分钟后释放。本方案第 2 阶段的标签页归属照此设计。
- **连接**：默认找本机 Chrome 的 9222/9223 端口，Chrome 144 以上要在 `chrome://inspect` 打开远程调试并点 Allow；Chrome 没运行时它会自己启动 Chrome。`BU_CDP_URL`（HTTP 端点）或 `BU_CDP_WS`（WebSocket）指定任意 CDP 端点。状态目录默认 `~/.config/browser-harness`（`BH_HOME` 覆盖）。
- **自我扩展**：缺的函数由 agent 写进 `agent_helpers.py`；`domain-skills/` 有约 195 个网站的操作文档（默认关闭，`BH_DOMAIN_SKILLS=1` 打开）；`interaction-skills/` 是 iframe、弹窗、上传、下载等通用做法。
- **MCP**：`browser-harness-mcp` 提供 24 个 `browser_*` 工具，点击是坐标（`browser_click(x, y)`），另有 `browser_feedback`、`browser_report_run` 两个上报工具。
- **遥测**：默认开启（PostHog），`ANONYMIZED_TELEMETRY`、`BH_TELEMETRY` 或 `BROWSER_HARNESS_TELEMETRY` 设为 `false`/`0`/`no`/`off` 关闭；`BROWSER_USE_OFFLINE=1` 停止反馈上传。SKILL.md 要求 agent 每次任务结束后发送反馈和运行报告。
- **为什么不直接用它的协议**：私有、快速变化、按它自己的守护进程设计；而它本身支持连任意 CDP 端点，服务提供标准 CDP 就能让它接入，同时也让其他 harness 接入。
