# Agent 能力清单与测试结果

这份文档回答两个问题：CapyDesk 的 agent 现在能做什么，以及怎么验证它真的能做到。能力部分按功能分组，每一项都注明对应的代码和验证方式；测试结果部分记录 2026-11-22 在 `feat/capyspark-rename` 分支上的一次完整测试（macOS 本机和 Linux 容器各一次）。

技术细节见 [capyspark.md](capyspark.md)（运行时参考，英文）和 [agent-runtime-design.md](agent-runtime-design.md)（设计）。

## 怎么测试一个 agent

### 在界面里

聊天顶部的烧瓶按钮（🧪「测试 Agent」），或「Agent 设置」底部的「测试」，打开测试对话框。点「开始测试」，每一项检查的结果会实时出现；测试中可以「停止」。勾选「包括模型实测」会让 agent 自己的模型做一个小任务（花少量 token）。最近一次的结果会保存下来（`agents/<id>/test-report.json`），所有打开的标签页都能看到。

### 在终端里

服务器运行时（`npm run dev` 或 `npm start`）：

```bash
npm run agent:test                     # 测试默认 agent
npm run agent:test -- 研究员 --model    # 按名称或 id 测试一个 agent，含模型实测
npm run agent:test -- --all            # 依次测试所有 agent
npm run agent:test -- --list           # 列出 agent 和它们最近一次的结果
npm run agent:test -- --json main      # 输出完整的 JSON 报告
```

有检查失败时退出码是 1，可以放进部署脚本。`--url` 指定服务器地址（默认 `http://127.0.0.1:3000`）。

### 测试做了什么

测试在 agent 的一个**临时副本**里进行（id 为 `t-<agent id>`，目录 `agents/<id>/test/`）：指令、工具、技能、MCP 服务器、边界和桌面都和 agent 一样，但有自己的会话、设置文件和临时工作区，测完整个目录删除。所以测试不会碰 agent 的对话、文件和工作区，agent 正在工作时也可以测。

| 分组 | 检查 | 怎么查 |
|---|---|---|
| 配置 | 模型 | 模型还在模型列表里，并且有 API Key 或登录 |
| | 看截图 | 有桌面的 agent：模型是否接受图片 |
| | 工作区 | 每个工作区的文件夹存在，可写的确实可写 |
| | 技能 | 选的技能都在技能库里 |
| | 知识库 | 挂载的知识库还在，能读取；列出概念数和校验出的错误、警告 |
| | 桌面 | Xvfb、x11vnc、xdotool、ImageMagick 和一个桌面会话都已安装 |
| | 浏览器 | 有浏览器工具的 agent：找到的 Chrome / Chromium（没有时为「注意」，snap 版本也提示） |
| | 浏览器网关 | 浏览器选了 browser-harness 的 agent：它的网关在运行（无法运行时给出原因），browser-harness 已安装 |
| | 沙箱 | 有边界的 agent：bubblewrap 能否运行 |
| | MCP · 名称 | 对 agent 用到的每个 MCP 服务器真连一次，列出工具数 |
| 运行环境 | 启动 Agent 进程 | CapySpark 进程（和它的桌面）真的启动 |
| | 工具清单 | 进程报告的工具列表（`get_capabilities`） |
| | 技能加载 | 选的技能都被加载，加载时没有警告 |
| | Agent 终端 | bash 需要的 tmux 已安装 |
| 工具实测 | write、read、edit、ls、find、grep、bash | 每个工具真的调用一次，并核对结果（文件内容、输出） |
| | 读取工作区 | 能列出 agent 自己的主工作区（只读） |
| | 沙箱隔离 | 有边界时：沙箱里的命令看不到 CapyDesk 的状态目录 |
| | 工作区边界 | 有边界时：往状态目录写文件会被拒绝 |
| | screenshot、move_mouse、wait | 真的截图（结果里要有图片）、把鼠标移到左上角、等待 |
| | 其他桌面操作 | 点击、输入、按键、滚动、拖动、打开应用**只列出不执行**，它们会真的操作桌面 |
| | browser_navigate、browser_snapshot、browser_click、browser_type、browser_press、browser_select、browser_scroll、browser_screenshot、browser_tabs | agent 有的每个浏览器工具都真的执行：在测试副本自己的浏览器里打开测试服务的一个本机网页（127.0.0.1），读到口令和元素编号，点按钮后文字变化，输入、按键、选择后的值正确，能滚动、截图、列出标签页。输入只送到这个网页，不碰桌面的鼠标键盘 |
| | knowledge_load、knowledge_search、knowledge_read | 在第一个挂载的知识库上真的调用：加载它、列出根目录、读第一个概念（结果里要有信任等级） |
| | knowledge_compute | 只列出不运行（会真的查询计算指向的数据库） |
| | memory_save、memory_search、session_search、session_read | 打开了记忆的 agent：在一份临时记忆里记下一个随机编号、搜到它；开一个新会话，提示词里的记忆有这个编号，`session_search` 找到、`session_read` 读到上一个会话。测试结束时临时记忆一起删除 |
| | user_profile_propose | 权限不是“不给”的 agent：提议一条资料，服务器只检查、不保存（不会出现在待确认里） |
| | user_profile_read | 只列出不运行（按需条目要你同意才能读） |
| | MCP 工具 | 列出数量，不调用（可能有副作用） |
| 模型实测（可选） | 切换到 agent 的模型 | 新会话里换成 agent 自己的模型 |
| | 模型回复 / 调用工具 / 完成任务 | 让模型在工作目录创建一个含随机口令的文件、读回并只回复口令；核对文件和回答。只读 agent 改为读一个文件、没有文件工具的只回复口令 |
| | 看懂截图 | 有桌面且模型支持图片：截图并用一句话描述 |

工具实测用的是内置的**脚本模型**（`capyspark/script-model.ts`，`capydesk-test/script`）：它照着消息里的 `PLAN: [...]` 调用工具，不联网、不花 token，但工具调用走的是真实的循环、权限模块、沙箱和 Agent 终端。只有测试副本的进程（`CapySparkConfig.selfTest`）有这个模型。测试副本的审批模式是「完全放行」，所以测试不需要你点批准；边界检查照常生效，如果仍有审批卡片出现，测试会自动拒绝并把这一项标成「注意」。

自动化测试：`scripts/test-agent-test.ts`（属于 `npm run test:agents`）覆盖脚本模型、一次完整的测试（含模型实测）、只读 agent、模型失效、重复请求和中途停止。没有 API Key 时，`npm run mock:llm` 的 mock 模型也会按真实模型的方式完成模型实测的任务。

## Agent 现在能做什么

### 1. 模型和对话

| 能力 | 说明 | 代码 |
|---|---|---|
| 多家模型 | pi 模型层支持的全部提供商（Anthropic、OpenAI、Google、Kimi、Moonshot、MiniMax、Qwen、Z.AI、NVIDIA、Together、Fireworks、Cerebras、Hugging Face 等），以及 llama.cpp | `capyspark/gateway.ts` |
| 自定义接口 | OpenAI Chat Completions / Responses、Anthropic Messages、Google Gemini 兼容接口（如 Ollama），可设为无需 Key | `lib/agent/providers.ts` |
| 订阅登录 | 支持 OAuth 的提供商可以用订阅登录；Key 只保存在服务器（`auth.json`，600 权限），浏览器只能写不能读 | `lib/agent/settings.ts` |
| 思考级别 | 关闭到最高 7 档，按模型能力自动收窄 | `capyspark/session.ts` |
| 发送图片 | 消息里可以粘贴图片（最多 8 张），按模型限制缩放 | `capyspark/tools/images.ts` |
| 插话和排队 | 运行中发的消息可以「插话」（下一步之前送到）或「排队」（这一轮结束后再处理）；可以中止 | `capyspark/loop.ts` |
| 自动重试 | 临时错误（过载、网络）在 2、4、8 秒后重试 | `capyspark/session.ts` |
| 上下文压缩 | 快满时把旧对话总结成检查点，保留最近约 2 万 token；溢出时压缩后自动重试 | `capyspark/compaction.ts` |
| 截图修剪 | 只把最近几张截图发给模型，内存不随对话变长而增长 | `capyspark/pruning.ts` |
| 每轮上限 | 可设每次运行最多多少轮，到了先停下 | `profile.limits` |
| 会话和历史 | 对话保存为 pi v3 格式；重启后接着最近的对话；可以向前翻页浏览历史，开新对话 | `capyspark/session-file.ts`、`lib/agent/history-store.ts` |

### 2. 文件和终端工具

| 工具 | 能做什么 | 限制 |
|---|---|---|
| `read` | 读文本文件（可指定起始行和行数）和图片（jpg、png、gif、webp、bmp） | 文本超过 2000 行或 50 KB 截断 |
| `write` | 创建或覆盖文件，自动建目录 | 别人在它读过之后改过的文件会被拒绝，要求先重新读 |
| `edit` | 一次做多处精确替换，Agent 终端里显示 diff | `oldText` 必须唯一匹配 |
| `ls` | 列目录，包括隐藏文件 | 默认 500 条 |
| `find` | 按 glob 找文件，遵守 `.gitignore` | 默认 1000 条 |
| `grep` | 按正则或字面量搜内容，可带上下文行，遵守 `.gitignore` | 默认 100 处 |
| `bash` | 在桌面上可见的「Agent Terminal」（tmux）里运行命令，可设超时；后台残留进程不会卡住它 | 输出保留最后 2000 行或 50 KB；需要 tmux |

Office 文档和 PDF（`capyspark/modules/documents.ts`，格式代码在 `lib/document/`，不依赖 Office、LibreOffice 或第三方库）：

| 工具 | 能做什么 | 限制 |
|---|---|---|
| `read_document` | 读 Word（.docx）、Excel（.xlsx）、PowerPoint（.pptx）和 PDF：Word 是带编号和样式名的段落和表格，Excel 是带行号列号的表格（公式和它的值），PowerPoint 是每页的文字和备注，PDF 是每页的文字；可以分段读 | 不显示字体、颜色和图片；PDF 需要 `pdftotext`（poppler-utils）；旧的 .doc/.xls/.ppt 提示先用 LibreOffice 转换 |
| `edit_document` | 改 Word 和 PowerPoint 的文字：替换（可以跨格式片段）、在某段前后插入段落（可指定「标题 2」等样式）、删除段落、Word 表格加行删行；其余格式、图片都不动 | `find` 必须在一个段落里且唯一（或 `all`）；多处修改一起保存，一处失败全部不保存 |
| `edit_spreadsheet` | 改 Excel 单元格（按 Excel 的输入规则：数字、TRUE/FALSE、`=公式`、`'文本`），在表尾追加行，保留每个单元格的格式 | 公式在下次用 Excel/WPS 打开时重算 |
| `create_document` | 从 Markdown 创建 Word 文档（标题、列表、表格、引用、代码、链接、分页），从行数据创建 Excel 工作簿 | 不能创建 PowerPoint；已有文件要 `overwrite: true` |

对这些文件用 `read` 或 `write` 会被拦下，提示改用文档工具。

工具组合：「完整」（全部）、「终端和文件」（read、bash、edit、write、文档工具和浏览器工具）、「只读」（read、grep、find、ls、screenshot、read_document，以及只看不动的浏览器工具 browser_navigate、browser_snapshot、browser_scroll、browser_screenshot、browser_tabs），或自定义勾选。

### 3. 操作图形桌面

| 工具 | 能做什么 |
|---|---|
| `screenshot` | 截取桌面，缩放到 1280×800 以内；模型给的坐标会映射回真实桌面 |
| `click` | 左/右/中键，单击、双击、三击 |
| `type_text` / `press_keys` | 键盘输入文字；按键和组合键（如 `ctrl+l`、`alt+F4`） |
| `scroll` / `drag` / `move_mouse` | 滚轮、拖动、悬停 |
| `open_app` | 用命令启动图形程序，等待后截图 |
| `wait` | 等待加载后再看 |

桌面有三种：**共享桌面**（多个 agent 轮流使用鼠标键盘；别人动过桌面后必须先重新截图才能操作）、**独占桌面**（agent 自己的 1280×800 桌面，可同时工作）、**无桌面**（只用终端和文件）。你可以随时**接管**桌面，交还时 agent 会先截图再继续。浏览器里会标出哪个窗口属于哪个 agent、它正在点哪里。

### 4. 浏览网页

装了 Chrome 或 Chromium（`scripts/install-ubuntu-deps.sh --chrome`，或用 `CAPYDESK_BROWSER` 指定）时，每个 agent 都有自己的浏览器，通过 Chrome DevTools Protocol 驱动（`capyspark/modules/browser.ts`、`capyspark/browser/`）：有桌面的 agent 浏览器窗口显示在它的桌面上，没有桌面的用无窗口浏览器。比截图加点击坐标快、省 token，也不需要轮到桌面使用权。

| 工具 | 能做什么 |
|---|---|
| `browser_navigate` | 打开网址（只允许 http、https 和 about:blank；不能打开本地文件、浏览器内部页面和 CapyDesk 自己的界面），或后退、前进、刷新；等网页加载完，返回网页文字 |
| `browser_snapshot` | 把当前网页读成文字：标题（`#`）、段落、列表、表格，链接写成 `[文字](e5)`，按钮、输入框等写成 `button "Search" [e9]`，带当前的值和状态；包括开放的 shadow DOM 和同源 iframe，不显示隐藏的内容；长网页分段读（`offset`），`links=true` 显示链接地址，`wait_for` 等某段文字出现 |
| `browser_click` / `browser_type` / `browser_select` / `browser_press` | 按元素编号点击、输入（默认替换原内容，`submit` 后按回车）、选下拉选项、按键；返回网页上变化的行，跳转后返回新网页；被遮挡的元素不会点，并说明被什么挡住 |
| `browser_scroll` | 按屏滚动，或把某个元素滚到可见处（加载更多内容、截图之前用） |
| `browser_screenshot` | 浏览器当前可见部分的截图（需要模型支持图片） |
| `browser_tabs` | 列出、切换、新建、关闭标签页；网页打开的新标签页会自动切过去 |

每个 agent 的浏览器有自己的配置目录（cookie 和登录状态在对话之间保留），下载的文件保存在主工作区的 `downloads/`（主工作区只读时不允许下载）。打开网页、点击、输入、选择和按键按审批模式审批，审批卡片会写出操作的是哪个元素。限制：不能上传文件；JavaScript 弹窗自动处理（提示框接受，确认框取消，结果里会说明）；跨站 iframe 的内容读不到；只能选原生的 `<select>` 下拉框，其他下拉菜单要点开再点选项。

有工作区边界的 agent（默认 agent 除外）也可以在设置的「浏览器」里改用 [browser-harness](https://github.com/browser-use/browser-harness)：它没有上面这些 `browser_*` 工具，改为在终端用 `bh` 命令写 Python 脚本操作自己的无窗口 Chrome，并自动加载 browser-harness 技能。这个 Chrome 由 CapyDesk 运行的浏览器网关管着（`docs/browser-gate-design.md`）：只有这个 agent 的沙箱命令连得上，打开本地文件、从工作区和 `/tmp` 以外上传文件、改下载位置、读出全部 cookie 等操作被拒绝。需要登录的网站由用户在设置里点「登录网站」登录。群聊和定时任务里，这个 agent 仍然用 `browser_*` 工具。需要先在服务器上运行 `sudo ./scripts/install-browser-gate.sh` 安装 browser-harness。

### 5. 安全

| 能力 | 说明 |
|---|---|
| 审批模式 | 「我来审批」：有风险的操作等你批准（允许一次 / 本次会话都允许 / 拒绝）；「智能体自审」：由模型对照你的请求审核；「完全放行」。改了立刻对下一个工具调用生效，每个决定在工具卡片上有标记 |
| sudo 授权 | 默认关闭。开启终端工具后，可在 Agent 设置中单独启用，并由管理员[登记审批浏览器](../README.md#optional-sudo-approvals-on-linux)。仅限私聊，所有审批模式都要逐条签名，两分钟内有效。批准的 Bash 命令以 root 身份从服务器的 `/` 运行，不受工作区限制，输出会交给模型。签名只覆盖命令文本，引用的文件可能变化 |
| 工作区边界 | 「越界写需确认」（新 agent 默认）：写到工作区外要你批准，读不到 CapyDesk 的状态目录；「严格」：工作区外一律拒绝；「不限制」 |
| 命令沙箱 | 有边界时终端命令在 bubblewrap 里运行：系统只读、只有工作区可写、状态目录隐藏（严格模式还隐藏主目录） |
| 打开应用 | 有边界时打开应用要确认（可以本次会话都允许），设置里列出的应用除外 |
| 写冲突保护 | 两个 agent 改同一个文件时，后写的那个必须先重新读 |
| 访问控制 | WebSocket 和 API 检查 Origin 与 Host（防跨站劫持和 DNS 重绑定）；技能不能预先批准工具 |

### 6. 工作区、文件和版本

- **工作区**：每个新 agent 有自己的工作区（`.capydesk/workspaces/<id>/files/`）；也可以关联已有文件夹，给 agent 额外的只读或可写工作区，多个 agent 共用一个。
- **文件面板**：浏览、预览文本 / Markdown / 图片 / Word / Excel / PowerPoint（文字和表格）/ PDF，拖入上传，下载，新建文件夹、重命名、删除到回收站；显示每个文件最后是谁改的。
- **语音消息**：聊天用的模型能听语音时（Gemini、通义千问 Omni、GPT 音频版、Voxtral 等，模型列表里标着「能听语音」；自定义接口可以自己勾选），麦克风录下的话作为语音直接发给模型，同时附上转写的文字，气泡里可以播放。每条消息最多 3 段、共 2 分钟。服务商不接受时自动改发文字。
- **语音输入**：模型听不了语音时，以及在群聊里，麦克风按钮先把话转成文字。默认用浏览器自带的语音识别（Chrome、Edge、Safari，边说边出字；Chrome 要连 Google）；也可以在「模型服务 → 语音输入」里改用多模态大模型听录音（GPT-4o 音频版、Gemini、通义千问 Omni，或任何 OpenAI 兼容接口），或 Whisper、SenseVoice 这类转写模型，用已经配置的密钥；需要 HTTPS 或 localhost。
- **聊天附件**：在聊天或群聊的输入框里添加文件（按钮、粘贴或拖进来）：图片直接给模型看（太大的和 HEIC 等格式先在浏览器里转换；模型看不了图片时存进工作目录并提示），其他文件上传到工作目录的 `uploads/`（同名文件不覆盖），消息里写明路径，显示为可以点开的文件。
- **版本**：每一轮运行改的文件成为一个版本（独立的 git 历史，不碰你的 `.git`）；聊天里可以「撤销这一轮的修改」，撤销前列出之后谁还改过这些文件；单个文件可以回到旧版本；默认保留 30 天。

### 7. 技能、提示模板、上下文和 MCP

- **技能库**：在编辑器里写或上传 `.zip`，在 agent 设置里勾选；模型按需读取，或用 `/skill:名称` 直接调用。
- **提示模板**：CapySpark 目录 `prompts/*.md`，用 `/名称 参数` 展开（支持 `$1`、`$@` 等）。
- **上下文文件**：工作目录的 `AGENTS.md` / `CLAUDE.md`，以及 CapySpark 目录的 `AGENTS.md`、`SYSTEM.md`、`APPEND_SYSTEM.md`。
- **MCP**：`mcp.json` 里的 stdio 和 HTTP 服务器，支持 OAuth 登录；工具可以直接提供、通过 `tool_search` 延迟加载或隐藏；可以按 agent 选用哪些服务器；stdio 服务器在沙箱里运行。

- **知识库**（OKF 格式，`docs/okf-knowledge-design.md`）：在知识库页面新建、上传（Word、PowerPoint、Excel、PDF 转成参考资料）、编辑、校验；在 agent 或群组设置里挂载：一般只读，打开了工作区边界的 agent 可以“可维护”，用写文件和编辑工具改它（不能确认内容、改复核日期或计算证明，改动记在它名下、留版本；命令里仍然只读）。系统提示词只列出名称和说明，agent 用 `knowledge_load` 加载，`knowledge_search` 查找，`knowledge_read` 阅读；信任等级、状态、是否过期由服务器算好。`knowledge_compute` 运行计算证明（sqlite），服务器校验结果，工具卡片显示数值和“已证明/未证明”。知识库页面的“维护”可以让可维护的 agent 整理上传的资料，或建一个每周复核的定时任务；“关系图”画出概念之间的链接。

- **记忆**（在 agent 设置里打开，默认关闭；`docs/multi-session-memory-design.md`）：agent 用 `memory_save` 记下以后用得着的东西（你的偏好、项目里的事实、经验、答应过的待办），新对话开始时带上其中最重要的一部分（有预算），其余用 `memory_search` 找；`session_search`、`session_read` 查找和阅读以前的对话，新对话的提示词里列出最近几次对话做了什么（每轮结束时由服务器记下，不调用模型）。不记密码和密钥；每次修改都有版本，工具卡片上可以「撤销」；聊天顶部的「记忆」里可以查看、新建、修改、置顶、归档、看历史版本、导出和清空。一个 agent 的所有标签页共用一份记忆；群组和定时任务里只读。可以把记忆里关于你本人的条目「移到用户资料」。
- **梦境**（记忆一节里另外打开，默认关闭）：到了设定的时间（默认凌晨 3 点左右）、agent 空闲时，用模型回顾最近有新内容的对话（可选包括它在群组里和定时任务的对话），写成摘要，再在一个只有记忆工具的「梦境实例」里整理记忆：记下新的、合并重复的、纠正或归档过时的，关于你本人的向用户资料提议，发现规律时建议建一个定时任务或技能（`dream_suggest`，不会自己建）。私聊得出的改动直接生效，群组、定时任务和读过网页的对话得出的等你确认，你自己写的条目不会改。醒来后聊天顶部有一行提示，记忆面板的「梦境」页里有每次的报告，可以撤销一处或整次；也可以「现在整理」。花费计入这个 agent 的用量（来源「梦境」），可以给梦境单独选模型、设每次上限；机器忙时梦境让路，下次接着做。

- **用户资料**（左侧栏的「用户资料」）：关于你本人、所有 agent 共用的一小份信息：称呼、回复语言、时区、地区习惯、背景、回复风格，以及偏好和事实条目（常驻，或「按需」：手机号、地址这类，agent 用 `user_profile_read` 读取时每次都要你同意，可选「本次会话都允许」）。只有你能改；agent 发现新的偏好时用 `user_profile_propose` 提议，提议带着用户原话和来源（群组、定时任务、含网页内容的会话会标出来），你在「待确认」里修改后接受、合并到已有条目或拒绝，拒绝过的同类提议不会再来。每次修改都有版本，可以恢复、导出。每个 agent 可以设成完整、只给基本信息或不给；资料会随提示词发给 agent 用的模型服务商。

### 8. 多个 agent 一起工作

- **自定义 agent**：从模板创建（桌面助手、网页研究员、开发者、只读顾问、空白），各有自己的对话、模型、审批模式、指令、工具、桌面、技能和工作区；可以复制、删除。
- **并行和资源**：同时运行的 agent 数量按内存决定（2 GiB 机器 4 个），满了会先停最久没动的空闲 agent；空闲 10 或 30 分钟自动停止（内存充裕时最多保留到 40 分钟或 2 小时；可用内存不到 512 MiB 时立刻停止空闲的 agent），下次发消息接着之前的对话。
- **并行会话**：一个 agent 可以同时开几个标签页，每个是一个独立的对话、同时工作（默认最多 4 个）；有其他标签页时，agent 能看到它们在做什么、改了哪些文件，并用 `session_send` 给另一个标签页留言。
- **子会话**（agent 设置里打开“允许开子会话”）：对话时 agent 能用 `session_spawn` 把一个独立的任务交给自己的另一个会话同时去做（每次运行最多 3 个，默认不用桌面，花费算在这次运行的预算里），再用 `session_wait` 取回它的回答、改过的文件和用量。子会话显示在对话标签页后面，可以单独查看、停止和关闭；机器没有空闲的运行名额时开不了，不排队。agent 测试只列出这两个工具，不运行。
- **群组**：用户和几个 agent 在一个群里聊天；`@名称` 指定谁回答，否则主持人回答，或者每个成员轮流回答；成员之间可以互相 `@` 交接（每轮最多 6 次回答，`@` 链最多 4 层，可设每轮 token 或金额预算）；成员共享群工作区和 `NOTES.md`；「新话题」让每个成员重新开始；模板有「调研写作」「开发小组」「方案评审」。

## 测试结果（2026-11-22）

测的是 agent 的运行时（CapySpark、模型网关、工具、权限和边界、技能、MCP），在 macOS 本机上跑。图形桌面（Xvfb、xdotool、ImageMagick）、Agent 终端用的 tmux 和沙箱用的 bubblewrap 属于 Linux 环境，这台 Mac 上没有，所以下面依赖它们的几项按预期失败或跳过，不是 agent 本身的问题。模型用的是 `npm run mock:llm` 的 mock 模型（没有用真实 API Key，也没有花钱）。

### 用新功能测试 7 个不同配置的 agent

一个临时状态目录里的开发服务器，配了一个 MCP 服务器（仓库里的测试夹具 `scripts/fixtures/mcp-stdio-server.mjs`，4 个工具）和一个技能库技能，然后 `npm run agent:test -- --all --model`：

| Agent | 配置 | 通过 | 注意 | 失败 | 跳过 | 用时 |
|---|---|---|---|---|---|---|
| 默认 | 完整工具，共享桌面，不限制边界 | 18 | 0 | 3 | 3 | 3.9 s |
| 开发者 | 终端和文件，无桌面 | 14 | 1 | 2 | 2 | 2.5 s |
| 顾问 | 只读工具，无桌面 | 15 | 1 | 0 | 2 | 2.2 s |
| 严格边界 | 完整工具，无桌面，严格边界 | 18 | 2 | 1 | 2 | 3.2 s |
| 写报告 | 完整工具，无桌面，选了技能 `report-writer` | 20 | 1 | 2 | 1 | 3.1 s |
| MCP 助手 | 完整工具，无桌面，只用 MCP 服务器 `fixture` | 18 | 1 | 2 | 2 | 3.1 s |
| 桌面助手 | 完整工具，共享桌面 | 19 | 1 | 3 | 2 | 3.1 s |

每个 agent 都通过的：模型可用、工作区可读写、MCP 服务器能连上（4 个工具）、进程能启动、工具清单正确（完整 7 个、终端和文件 4 个、只读 4 个）、它有的每个文件工具（write、read、edit、ls、find、grep）都真的调用成功并核对了结果、能读到自己的主工作区、MCP 工具在第一次运行后出现（4 个）；模型实测里模型按任务调用了工具（write + read，只读 agent 是 read），文件内容和回答都对。另外：

- **工作区边界**：6 个有边界的 agent 往 CapyDesk 状态目录写文件全部被拒绝。
- **技能**：「写报告」加载了选的 `report-writer`（还有这台机器上 `~/.agents/skills` 里装的 `find-skills`）。
- **只读 agent**：没有 write、edit、bash，测试不会去调用它们；模型实测改为读文件后回答，也通过了。

所有「失败」和「注意」都来自这台 Mac 缺少的 Linux 组件：

| 次数 | 结果 | 原因 |
|---|---|---|
| 6 | ✗ Agent 终端 | 没有安装 tmux |
| 5 | ✗ bash | 同上：bash 工具在 tmux 里运行 |
| 2 | ✗ 桌面 | 没有 Xvfb、x11vnc、xdotool、ImageMagick；这两个 agent 的桌面工具跳过 |
| 6 | ! 沙箱 | 没有 bubblewrap，有边界的 agent 的命令不在沙箱里 |
| 1 | ! bash（严格边界） | 没有沙箱时严格模式的每条命令都要你批准，测试自动拒绝了：符合设计 |

在装了 `scripts/install-ubuntu-deps.sh` 的 Ubuntu 上，这些项应当通过，截图、移动鼠标、等待和沙箱隔离也会真的执行。这次没有在 Linux 上跑。

### 现有的自动化测试

| 命令 | 结果 |
|---|---|
| `npm run typecheck`、`npm run lint` | 通过 |
| `npm run test:providers` | 12/12 通过 |
| `npm run test:memory` | 14/14 通过 |
| `npm run test:history` | 37/37 通过 |
| `npm run test:agents` | 119 项，113 通过，4 失败，2 跳过（Linux 专用）；新增的 `test-agent-test.ts` 7 项全部通过 |
| `npm run test:capyspark` | 149 项，129 通过，7 失败，13 跳过（Linux 专用） |
| `npm run test:app` | 需要 Linux 桌面组件，没有跑 |

失败的 11 项在**改动之前的代码**上跑也一样失败，和这次的功能无关，都是 macOS 环境造成的：

- `test-agent-workspaces.ts` 1 项：看报错，macOS 的临时目录在 `/private/var/...` 下（符号链接），和工作区根目录的比较对不上。
- `test-capyspark-conformance.ts` 6 项：和 pi 录下来的结果比较时，系统提示多了一个 `skills` 段，多半是这台机器的 `~/.agents/skills` 里装了技能。
- `test-capyspark-process.ts` 1 项（进程在工具调用中被杀后恢复）：会话里多了一条工具结果；原因没有深究。
- `test-agent-boundary.ts`、`test-agent-lifecycle.ts`、`test-agent-groups.ts` 各 1 项：整套并行跑时失败（超时等），单独跑都通过。

### 测试中发现的问题

- **机器忙时启动会卡很久。** 第一次批量测试时，「顾问」的进程 60 秒内没有就绪（`CapySpark did not start in time`），整个启动步骤用了 936 秒才结束；当时这台 Mac 的交换区用了 10.8 GB（共 16 GB 内存），重跑一次 2.2 秒就通过了。启动超时之后还拖了十几分钟，可能是因为 `JsonlProcess.stop()`（`lib/agent/agent-process.ts`）发出 SIGKILL 之后，会一直等到子进程的管道关闭才返回，没有时间上限；这一点没有确认。测试功能现在给启动设了 150 秒、给停止设了 15 秒的上限，不会再被卡住；运行时本身没有改。
- **MCP 工具在第一次运行前不出现。** stdio 服务器在第一次运行时才连接，所以进程刚启动时报告的工具清单里没有 MCP 工具。测试已经改为在工具实测之后重新读取清单；聊天里看到的行为没有变化。

### 浏览器工具（2026-11-26，macOS 本机，Chrome 158）

- `scripts/test-capyspark-browser.ts`（属于 `npm run test:capyspark`）39 项全部通过，其中浏览器部分真的启动了无窗口的 Google Chrome，对一个本机测试网站完成了打开、读取（shadow DOM、iframe、隐藏内容）、点击、被遮挡元素的拒绝、样式化单选框、确认框、表单输入和提交、过期编号的拒绝、新标签页、滚动、截图、长网页分段、下载、浏览器被杀后重启、WebSocket 连接方式，以及审批前对网址和元素的检查。
- `scripts/test-agent-test.ts`：完整 agent 的测试里 9 个浏览器工具全部「通过」，只读 agent 的 5 个只看不动的浏览器工具「通过」，点击、输入等没有出现。
- 没有在 Linux 上跑：浏览器窗口显示在 Xvfb 桌面上、窗口归属标记、共享桌面上启动前等桌面使用权，这些只在 Ubuntu 上才会发生，这次没有验证。

### 没有覆盖到的

- 真实模型：只用了 mock 模型。要测你配置的真实模型，在你自己的服务器上运行 `npm run agent:test -- --all --model`（每个 agent 大约花几百到几千 token）。
- 会操作桌面的工具（点击、输入、按键、滚动、拖动、打开应用）、审批卡片的交互、群组协作、版本撤销：测试功能有意不执行这些，它们由 `npm run test:app`（Linux）和 `test:agents` 里的群组、版本测试覆盖。
