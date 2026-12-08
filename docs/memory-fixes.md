# 内存与资源占用：检查和修复记录

本文记录 2026 年 11 月对 CapyDesk 内存使用和内存泄漏的一次检查：查了什么、怎么测的、改了什么、为什么这样改，以及有意没改的地方。改动在分支 `fix/memory-leaks` 的三个提交里：

| 提交 | 范围 |
|---|---|
| `5bb1583` fix(capyspark) | 会话重载、bash 输出、图片缩放 |
| `b9034b2` fix(server) | 停止/启动竞态、死连接、删除后留下的状态 |
| `008c8d7` fix(web) | 看不见的标签页不再轮询窗口、不再接收 VNC 画面 |

进程结构见 [CLAUDE.md](../CLAUDE.md) 的“Three process tiers”；CapySpark 进程的内存预算见 [agent-runtime-design.md](agent-runtime-design.md) 的“实测内存”。

## 结论

**没有随运行时间持续增长的内存泄漏。** 压力测试中服务器堆内存一直在 13 MB 左右，CapySpark 进程的内存也没有累积。

问题出在峰值，以及“占了就不还”：

- 某些输入会让一个 CapySpark 进程的内存涨到几百 MB 甚至上 GB，例如很长的会话、大量命令输出、大照片。
- 其中图片那一项，涨上去的内存会一直留到进程退出。

另外有几处资源在对象没用以后还留着：死掉的 WebSocket 连接、已删除智能体的记录、git 队列里的结果。还有一个空闲停止和新启动之间的竞态，会让进程脱离回收。

## 怎么查的

1. **读代码**：按进程分三块逐个文件看，分别是服务器（registry、bridge、WebSocket、群组、工作区）、CapySpark worker 和网关、浏览器端。重点找三类问题：
   - 只增不删的 Map、Set 和数组；
   - 没有解除的监听器和定时器；
   - 没有上限的缓冲区。
2. **压力测试**：在进程内建一个 `AgentRegistry`，用 `npm run mock:llm` 的模拟模型跑 60 轮任务。
   - 每轮包含读文件、写文件、bash 命令；
   - 中间穿插 6 次新会话、4 次创建和删除智能体；
   - 每轮记录服务器的 `heapUsed`，以及每个 CapySpark 进程的 RSS。
3. **单项测量**：对读代码时怀疑的几处分别写脚本测峰值 RSS 和留存内存，改完再测一遍。这些脚本是临时的，没有放进仓库：
   - 重新打开一个 147 MB 的会话文件；
   - 让命令输出 1 GB；
   - 处理 12 MP 照片。
4. **回归测试**：每个能在 macOS 上复现的问题都加了测试，并确认它在旧代码上失败、在新代码上通过。

## 实测数字

在 macOS、Node 22 上测得：

| 场景 | 修复前 | 修复后 |
|---|---|---|
| 服务器堆内存，60 轮压力测试 | 稳定在约 13 MB | 不变（本来就没有泄漏） |
| 空闲的 CapySpark 进程 | 打包版约 78 MB，tsx 约 70 MB | 不变 |
| 重新打开 147 MB 的会话文件，峰值 RSS | 约 270 MB | 约 95 MB，上下文完全相同 |
| 命令输出 1 GB，worker 峰值 RSS | 约 1.2 GB | 约 220 MB，而且更快 |
| 连续处理三张 12 MP 照片后，进程 RSS | 约 430 MB，之后一直保持 | 约 195 MB，不再增长 |
| 同上，留存的 `external` 内存（Photon 的 WASM） | 约 289 MB | 约 22 MB |

## 修复：CapySpark 进程

### 会话重载时读入了所有截图

**问题。** 智能体空闲 10/30 分钟会被停掉，下一条消息再用同一个会话启动，所以重新打开会话文件是常态。`SessionFile.open` 会把整个 JSONL 文件解析进内存，包括这个会话历史上拍过的每一张截图（base64）。

这些截图大多早已不在上下文里：被压缩掉了，或被 `pruning.ts` 换成了说明文字。运行中的进程会用 `releaseImages()` 把它们放掉，但重新打开时，它们又全部回到内存里。

**修复**（`capyspark/session-file.ts`）：

- `forEachLine` 给每一行附上它在文件里的位置（字节偏移和长度）。
- `open` 解析每一条 `message` 和 `custom_message` 时，先用 `setAsideImages` 把图片数据换成说明文字，换法和 `releaseImages` 一样，并记下这一行的位置。
- 解析完以后，`readBackImages` 只取仍在上下文里的条目，按偏移排序后逐行重读，把原始内容放回去。
- 判断哪些条目在上下文里的 `visibleIds()` 是从 `releaseImages` 里抽出来的，两处用同一个判断。所以重新打开后，内存里的内容正好等于 `releaseImages()` 之后的内容。

**测试**：`capyspark/session-file.test.ts` 的 “reopening reads back only the images still in the context, byte for byte”。覆盖了以下情况：

- 压缩前后的截图、自定义消息的图片；
- 多字节文字、长度等于读取块大小的行；
- 重新打开后 `releaseImages()` 为 0；
- 投影出的上下文和重启前逐字节相同。

### 命令输出过快时全部堆在内存里

**问题。** Agent Terminal 把命令输出写进 `<job>.out`，CapySpark 每 80 ms 读一次。原来的 `pump` 一次会把文件里的新内容全部读完，逐块交给 bash 工具的 `onData`。`onData` 再把它写进完整输出的临时文件（WriteStream）。

`cat` 一个大文件或 `yes` 这类命令写得比磁盘写入快。问题有两层：

- 同步读取循环把所有数据都推进 WriteStream 的内部缓冲，1 GB 输出时 worker 涨到约 1.2 GB。
- 读取期间事件循环被占住，中止和超时检查都要等它读完。

**修复**：

- `capyspark/terminal.ts`：
  - `pump` 每次最多读 `PUMP_BYTES`（4 MiB），读满了就用 `setImmediate` 让出事件循环，否则照旧等 80 ms。
  - 读取用的 64 KB 缓冲区每次运行只分配一次。
  - 命令结束时，没被中止的会把剩余输出读完，被中止的只读一次。
- `capyspark/tools/types.ts`：`TerminalBackend` 的 `onData` 可以返回一个 promise，表示“等它完成再给我下一块”（背压）。
- `capyspark/tools/bash.ts`：新增 `OutputAccumulator.drained()`，临时文件流里待写的数据超过 `MAX_PENDING_WRITE_BYTES`（8 MiB）时，返回一个在 `drain` 或 `close` 时完成的 promise。bash 工具的 `onData` 直接返回它。
- `capyspark/tools/direct-backend.ts`：没有 tmux 时的后端也遵守背压，`onData` 返回 promise 时暂停对应的 stdout 或 stderr 流。

模型看到的输出和截断方式没有变：截断仍由 `OutputAccumulator` 按 pi 的规则做。

### Photon 的 WASM 内存只增不减

**问题。** `read` 工具读到的图片会用 Photon（`@silvia-odwyer/photon-node`）缩放，用户发的图片也一样。截图走的是 ImageMagick，不受影响。

Photon 是 WASM，它的线性内存只会增长不会缩小。一张 12 MP 照片解码后是 宽 × 高 × 4 字节，约 48 MB，处理过程中还有几份拷贝。所以在 agent 进程里处理过一次大照片，这几百 MB 就会一直留到进程退出。pi 本来就把 Photon 放在 worker thread 里，CapySpark 移植时放在了主线程。

**修复**：

- `capyspark/tools/images.ts`：
  - 原来的实现改名为 `processImageHere`。
  - `processImage` 在用默认 Photon、且身处主线程时，为每张图片开一个一次性的 worker thread 去调用它，线程结束，WASM 内存也就还了。
  - 线程起不来或出错时退回在本线程处理，结果不变。
- `capyspark/tools/image-worker.ts`（新文件）：线程的程序。
- 线程跑哪个文件：
  - 打包版用 `build/capyspark/image-worker.mjs`，`scripts/build-capyspark.mjs` 加了这个入口。
  - 开发模式没有打包文件，用 eval 代码先注册 `tsx/esm/api` 再 import 源文件，因为 `node --import tsx` 的加载器到不了 worker thread。

## 修复：服务器

### 空闲停止和新启动的竞态

**问题。** `stopIfIdle` 的执行顺序是：

1. 先把 `agentProcess` 设为 null；
2. `await agent.stop()`，最多要几秒；
3. 再吊销令牌，把状态设为 `stopped`。

如果第 2 步期间来了新消息或新标签页，`ensureStarted` 会启动一个新进程，并给它发新令牌。等第 3 步执行时：

- `revokeToken()` 吊销的是 `this.gatewayToken`，也就是新进程的令牌，新进程之后的模型调用全部失败；
- 状态被设成 `stopped`，新进程从此不会再被空闲回收，内存一直占着。

`startOver`（群组的“新话题”）有同样的问题。

**修复**（`lib/agent/bridge.ts`）：

- 新增 `stopDetached(agent)`：先取下当前的令牌、把 `gatewayToken` 设为 null，停完后吊销取下的那个令牌，并把停止过程记在 `stopping` 里。
- `ensureStarted` 遇到 `stopping` 就等它结束再启动，所以新旧进程不会重叠。
- `stopIfIdle` 只在等待期间没有新启动时才设 `stopped`。
- `restartAgent`、`startOver`、`shutdown` 都先等 `stopping`。

**测试**：`scripts/test-agent-lifecycle.ts` 的 “an idle stop and a new start at the same time: the new process keeps its token and its status”。这个测试让停止故意变慢，在停止期间发起启动。旧代码上它会失败。

### 注册失败的令牌留在网关表里

`ModelGateway.issueToken` 先把令牌放进 `tokens`，再向网关注册。注册失败时令牌没人拿到，却留在表里，网关每次重启都会重新注册它。现在注册失败就删掉（`lib/agent/model-gateway.ts`）。

### 死掉的 WebSocket 连接一直不关

**问题。** `/agent` 和 `/websockify` 都没有心跳。笔记本睡眠、网络断开以后，对端已经不在，但服务器这边只要不发数据，TCP 就不会发现，连接一直开着。连接上挂着的东西也跟着留着：

- `/agent`：订阅、桌面窗口轮询（见下文“浏览器”一节）；
- `/websockify`：一个 x11vnc 客户端连接，x11vnc 会一直为它编码画面。

**修复**：

- `lib/desktop/heartbeat.ts`（新文件）的 `keepAlive(wss)` 每 30 秒 ping 一次所有客户端，到下一次 ping 还没回 pong 的直接 `terminate()`。所以一个死连接最多一分钟就关掉。
- 浏览器会自动回 pong，后台标签页也会。
- 定时器 `unref`，不会阻止进程退出。
- `agent-ws.ts` 和 `vnc-proxy.ts` 都启用它，`close()` 时停掉。

**测试**：`scripts/test-agent-heartbeat.ts`。不回 pong 的客户端被关掉，正常的客户端留着。

### 其他连接问题

- **清理执行两次**（`lib/agent/registry.ts`）：socket 出错时 `error` 和 `close` 都会触发 `addClient` 返回的清理函数。第二次会让桌面观察者计数多减一次，可能把另一个标签页的窗口轮询也停掉。现在清理函数只生效一次。
- **VNC 握手时对端断开会让服务器崩溃**（`lib/desktop/vnc-proxy.ts`）：upgrade 以后 Node 的 HTTP 服务器不再监听这个 socket 的 `error`，而 `handleUpgrade` 要 `await` 查找桌面。这段时间里对端重置连接，就会出现一个没人处理的 `error`，进程退出。现在一开始就挂上错误处理，交给 `ws` 之前再摘掉；socket 已经断了就直接返回。
- **VNC 消息上限**：`maxPayload` 设为 16 MiB，`ws` 的默认值是 100 MiB。浏览器发来的只是输入事件和剪贴板。
- **未知路径的 upgrade 永远不关**（`server.ts`）：Next 对它没有路由的 upgrade 请求不做任何处理，socket 就一直开着。现在除了 `/_next/`（开发时的 HMR）以外都直接关闭。

### 删除以后还留在内存里的记录

- **`DesktopLease`**（`lib/desktop/lease.ts`）：新增 `forget(agentId)`，在 `release` 之外还删掉 `seen`，也就是这个智能体最后看到的截图序号。删除智能体和群成员实例时，用它代替 `release`。
- **`WorkspaceActivity`**（`lib/workspace/activity.ts`）：
  - 新增 `forgetReader(reader)`，删除智能体或成员实例时，删掉它的读取记录和进行中的运行。
  - `forget(workspaceId)` 删完以后，空掉的读取表也一起删。
  - 删除群组工作区时也调用 `forget`。
  - `noteRead` 先删再插，让超过 `MAX_FILES` 时淘汰的是最久没读的文件，原来淘汰的是最早第一次读的。
- **`WorkspaceVersions`**（`lib/workspace/versions.ts`）：每个工作区的串行队列原来保存的是上一个任务的 promise。这个 promise 的结果可能是从历史里读出的整个文件，最大 10 MiB，会一直留着；工作区不用了，队列项也不删。现在队列只保存一个不带结果的尾巴，最后一个任务完成后删掉队列项。

### 群组的近期消息只限条数

`GroupManager` 为每个群在内存里保留最近 200 条消息，加载时读取上限是 8 MiB，运行中则不限大小。用户发的消息最长 32 000 字，成员的回答没有长度上限，200 条可以到十几 MB 甚至更多。

现在的做法（`lib/group/manager.ts` 的 `trimRecent`）：

- 加载和追加时，除了 200 条，还按大约 2 MiB 截断，按每个字符 2 字节、每条另加 512 字节估算。
- 最新的一条总是保留。
- 更早的消息需要时从磁盘读。

## 修复：浏览器

- **看不见的标签页不再要求轮询窗口**（`components/use-agents.ts`）：
  - 只要有一个标签页发了 `watch_desktop`，服务器就每秒用 xdotool 列一次窗口。每个窗口要起五六个进程，见 `lib/desktop/windows.ts` 的 `LIST_WINDOWS_SCRIPT`。
  - 现在页面隐藏时发 `desktopId: null`，重新可见时再发 `main`，在 `visibilitychange` 时触发。
- **隐藏超过一分钟断开 VNC**（`components/vnc-viewer.tsx`）：新增 `useLongHidden()`，页面隐藏满 `HIDDEN_DISCONNECT_MS`（60 秒）后，关闭 noVNC 连接，重新可见时自动重连。这样 x11vnc 不用再为没人看的标签页编码画面，浏览器也不用解码。
- **打开的群聊最多保留 500 条实时消息**（`components/use-agents.ts`）：超过以后丢掉最早的，并设置 `hasEarlier`，用户可以像翻历史一样重新加载。

## 有意没改的

| 项目 | 现状 | 为什么没改 |
|---|---|---|
| 空闲停止不关 Agent Terminal | 每个智能体的 tmux server、runner 和终端窗口在 CapySpark 进程停止后还在，每个几 MB 到几十 MB | 智能体可能在后台启动了服务（开发服务器、数据库），关掉 tmux 会把它们一起杀掉 |
| 会话文字一直在内存里 | worker 在会话期间保留所有条目的文字（图片会放掉） | `capyspark/session.ts` 和 `session-file.ts` 要和 pi 的事件、会话条目保持一致（`pi-parity.test.ts`）；改成按需读取是另一个设计 |
| 用户上传的图片不参与裁剪 | `pruning.ts` 只裁截图，用户消息里的图片一直在上下文里 | 改了会改变模型看到的内容 |
| 磁盘只增不减 | `history-images/`、各处 `trash/`、`activity.jsonl`、`logs/apps.log`、智能体沙箱的 `tmp/`（bash 的完整输出日志）都没有清理 | 是磁盘问题，不是内存问题；适合另做一次“保留期限和清理” |
| 窗口轮询的进程数 | 有人看时每秒每个窗口五六个进程 | 可以合并成一条 xdotool 命令，但需要在 Ubuntu 上验证输出格式 |
| 生产环境用 tsx 跑服务器 | `npm start` 仍通过 tsx 运行 `server.ts`，比打包多约 60 MB，外加一个 esbuild 子进程 | 改启动方式不在这次范围内（后来已改：`npm run build` 也打包 `build/server.mjs`，`npm start` 用 `scripts/start.mjs` 运行它，实测 102 MiB 对 186 MiB） |
| 停止的智能体保留聊天记录 | 每个 bridge 的 transcript 最多 1 MiB（`LIVE_MESSAGE_LIMIT`） | 有上限，切回这个智能体时可以立刻显示 |

## 测试情况

在 macOS 上跑过：

- `npm run lint`、`npm run typecheck`、`test:providers`、`test:memory`、`test:history`：全部通过。
- 新增的测试全部通过：会话重载、空闲停止竞态、工作区活动记录、心跳。
- `test:agents`、`test:capyspark` 里剩下的失败，在原来的代码（`b23277e` 的 worktree）上同样存在，分两类：
  - 需要 tmux、X11 或 Ubuntu 的路径处理：conformance 的 6 个场景、“killed during a tool call”、open_app、工作区管理器的部分测试；
  - 整套并行运行时偶发的启动超时：lifecycle、“gateway dies”，单独运行都能通过。

**没有在 Ubuntu 上端到端验证的**：

- tmux 后端下 Agent Terminal 的分块读取，在 macOS 上只用模拟的输出文件验证过；
- VNC 隐藏断开后的重连；
- 页面隐藏时窗口轮询确实停止。

上线前应在 Ubuntu 上跑一次 `npm run test:app`，并手动确认这三项。

## 以后改代码时注意

- 新的 WebSocket 端点要用 `keepAlive`，否则死连接会一直挂着它的状态。
- 新的按智能体 id 记录状态的 Map，要在 `registry.delete` 和 `dropInstance` 里清掉。
- `TerminalBackend.onData` 可以返回 promise，新的后端要遵守，等它完成再给下一块。
- 在 CapySpark 进程里用 WASM 或其他“内存只增不减”的库处理大输入，放到一次性线程里做。打包要在 `scripts/build-capyspark.mjs` 里加入口，开发模式要在线程里注册 tsx。
- 改 `SessionFile.open` 或 `releaseImages` 时，两者对“哪些条目在上下文里”的判断必须一致，都用 `visibleIds()`。
