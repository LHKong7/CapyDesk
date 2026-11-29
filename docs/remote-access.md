# 公网访问：访问码登录

本文说明怎样把 CapyDesk 部署到云端、通过公网在浏览器（包括手机）里使用，以及为此加入的访问码登录：做法、代码位置、安全上的考虑，和以后接入 Authenticator 的计划。

谁能打开 CapyDesk 的页面，谁就能操作桌面和 agent，也就等于拿到了服务器上的一个 shell。所以对公网开放时，**必须**设置访问码，并且只通过 HTTPS 访问。

## 怎么用

### 1. 生成访问码

访问码至少 8 个字符；不到 8 个字符时服务器拒绝启动。请用随机生成的，不要用生日、手机号之类：

```bash
openssl rand -base64 18
```

### 2. 只在服务器进程的环境里设置它

```bash
CAPYDESK_ACCESS_CODE='生成的访问码' CAPYDESK_AUTOSTART=1 npm start
```

用 systemd 时，把它放进只有部署用户能读的 `EnvironmentFile`（权限 600），不要写进全局的 shell 配置。服务器启动时会把它从自己的环境变量里删掉，之后启动的 agent、它们执行的命令和桌面都继承不到它。

### 3. 放在 HTTPS 反向代理后面

服务器本身只说 HTTP，并且默认只监听 `127.0.0.1`。用同一台机器上的反向代理提供 HTTPS，并转发 WebSocket（`/agent`、`/websockify`）。Caddy 会自动申请证书，也会自动带上 `X-Forwarded-For` 和 `X-Forwarded-Proto`：

```
desk.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

nginx 需要自己写这两个头和 WebSocket 升级：

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 1h;
}
```

再把域名告诉服务器（Origin/Host 检查需要）：

```bash
CAPYDESK_ALLOWED_HOSTS=desk.example.com
```

### 4. 打开页面

在浏览器或手机上打开 `https://desk.example.com`，会先看到登录页，输入访问码即可。之后：

- 登录状态在这台设备上保持 7 天（`CAPYDESK_SESSION_DAYS`），过期后要重新输入；
- 侧栏底部，或手机上点左上角 agent 名字展开的菜单里，有「退出登录」。

### 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `CAPYDESK_ACCESS_CODE` | 无（不需要登录） | 访问码，至少 8 个字符 |
| `CAPYDESK_SESSION_DAYS` | `7` | 登录状态保持的天数，最多 90；改短后，剩余时间比新长度还长的会话要重新登录 |
| `CAPYDESK_TRUST_PROXY` | 关 | 反向代理在**另一台**机器上时设为 `1`，相信任何来源的 `X-Forwarded-*`；这时服务器端口必须只有代理能访问 |
| `CAPYDESK_ALLOW_HTTP_LOGIN` | 关 | 允许其他机器用明文 HTTP 提交访问码。只用于可信的内网测试 |
| `CAPYDESK_ALLOWED_HOSTS` | 无 | 通过域名访问时填域名（已有的变量） |

服务器启动时会提示：设置了访问码时打印会话时长；没设访问码、却可能被其他机器访问（`HOST` 不是本机，或配置了 `CAPYDESK_ALLOWED_HOSTS` / `CAPYDESK_ALLOWED_ORIGINS`）时打印警告；在开发模式下对外开放时也会警告。

### 命令行

`npm run agent:test` 连接的服务器需要访问码时，把访问码放进这条命令的环境，它会先登录：

```bash
CAPYDESK_ACCESS_CODE='访问码' npm run agent:test
```

## 工作原理

### 一道关口

所有请求都先经过 `server.ts` 里的访问守卫（`AccessGuard`，`lib/auth/access.ts`），再交给截图服务、Next.js 或 WebSocket：

```
浏览器 ──HTTPS──▶ 反向代理 ──HTTP──▶ server.ts
                                      │
                                      ├─ HTTP 请求 ──▶ access.handleRequest ──▶ 截图 (/agent-images/) ──▶ Next.js（页面、/api/desktop）
                                      │                  ├─ /api/auth/*：自己回答
                                      │                  ├─ 有会话：放行
                                      │                  ├─ 无会话、公开路径：放行
                                      │                  └─ 无会话：页面 302 到 /login，其余 401
                                      │
                                      └─ WebSocket ──▶ access.checkUpgrade ──▶ /agent、/websockify
                                                         └─ 无会话：401；有会话：到期时关闭连接
```

这样做的理由：

- 截图和两个 WebSocket 都不经过 Next.js，Next 的 proxy（以前的 middleware）管不到它们；放在 `server.ts` 最前面，一处就能覆盖所有入口。
- 没设访问码时守卫什么都不做（`/api/auth/status` 除外），本机开发和 SSH 隧道的用法完全不变。

**不需要会话的路径**（`isPublicPath`），只有登录页用得到的东西：

- `/login`、`/favicon.ico`、`/brand/*`（品牌图片）；
- `/_next/static/*`（前端的 JS/CSS，本来就不含机密）；
- `/_next/image`，但只限 `url` 指向 `/brand/` 的图片；
- 开发模式下还有 `/_next/*` 和热更新。

另外两条路径不用会话，而是带着自己的凭据（见 [tasks-reports-usage-design.md](tasks-reports-usage-design.md)）：

- `/share/<id>`：分享的运行报告。id 是 144 位随机数，就是凭据；页面是生成时的静态副本，带严格的 Content-Security-Policy（不运行脚本、不加载外部资源），到期或删除后失效。
- `POST /api/hooks/<任务 id>`：定时任务的 webhook。要带任务的密钥（`Authorization: Bearer`），服务器只存它的 SHA-256；设了访问码时，和访问码一样只接受 HTTPS 或本机的请求（`AccessGuard.allowsSecret`）。

截图（`/agent-images/`）、`/api/desktop`、主页面等都需要会话。

### 登录

`POST /api/auth/login`，按下面的顺序处理：

1. 检查 `Origin`（`isAllowedOrigin`）：别的网站不能替你提交登录（登录 CSRF）。
2. 检查是否 HTTPS：明文 HTTP 只接受**本机直接发来**的请求（SSH 隧道、本机浏览器）；经过代理的请求必须带 `X-Forwarded-Proto: https`。否则返回 403，提示改用 HTTPS。
3. 次数限制（`LoginLimiter`）：
   - 每个客户端地址 15 分钟内最多 5 次；IPv6 按 /64 计算，因为一台主机通常拥有整个 /64；
   - 全部来源合计 1 小时内最多 50 次；本机直接发来的请求不计入合计，也不受合计限制，所以被锁时服务器的主人仍然能通过 SSH 隧道登录；
   - 每次尝试在**检查访问码之前**就计数，同时发出的大量请求也绕不过去；登录成功后撤销这一次，并清掉这个地址之前的失败记录；
   - 超限返回 429 和 `Retry-After`。
4. 读请求体（最多 4 KiB）：JSON `{ code, next }`，或者普通表单提交（页面的 JavaScript 还没加载完时）。
5. 比较访问码：比较两边的 SHA-256 摘要，用 `timingSafeEqual`，时间不随内容变化；两边都去掉首尾空白，手机输入法常常自动补空格。答错时等 400 ms 再回答。
6. 成功：设置会话 Cookie，返回 `next`。`next` 经过 `safeNext` 处理，只允许本站路径，`//evil.example`、`/\evil.example`、绝对 URL 都变成 `/`。

`POST /api/auth/logout` 清掉 Cookie；`GET /api/auth/status` 返回 `{ enabled, authenticated, expiresAt }`，前端用它判断是否显示「退出登录」，以及连接断开时是否该回到登录页。

### 会话

会话放在 Cookie `capydesk_session` 里，格式是 `v1.<到期时间>.<随机数>.<签名>`：

- 签名是 HMAC-SHA256。密钥由两部分派生：状态目录里的随机密钥 `access/secret`（32 字节，第一次启动时生成，权限 600），以及访问码的摘要：
  - 改访问码，所有会话立刻失效；
  - 删除 `access/secret` 再重启，也能让所有会话失效；
  - 因为密钥里有服务器才知道的随机部分，拿到一个 Cookie 也没法离线暴力猜出访问码。
- 服务器不保存会话列表，重启后会话仍然有效。
- Cookie 属性：
  - `HttpOnly`：页面脚本读不到；
  - `SameSite=Lax`：别的网站发起的跨站请求不带它，但从别处点链接打开时仍然带着，手机上不用反复登录；
  - `Path=/`；`Max-Age` 等于会话时长；
  - 通过 HTTPS 登录时加 `Secure`。
- WebSocket 只在握手时检查会话，所以服务器会在会话到期时主动关闭这条连接（`expireWith`）。页面发现连接断了，会先查 `/api/auth/status`，确认已经退出就跳到登录页（`components/access.ts` 的 `redirectIfSignedOut`，由 `use-agents.ts` 调用）。

### 其他防护

- 开启访问码后，所有响应带 `X-Frame-Options: DENY`，防止别的网站把审批按钮嵌进框架里诱导点击（点击劫持）。
- 原有的防护保持不变：WebSocket 握手和 POST 检查 `Origin` / `Host`（防跨站 WebSocket 劫持、DNS rebinding）；x11vnc 只监听 127.0.0.1。

## 前端

### 登录页（`app/login/page.tsx`、`components/login-form.tsx`）

先按手机设计：

- 一张居中的卡片，宽度最多 `max-w-sm`，手机上左右各留 16px；
- 页面自己可以滚动（应用的 `body` 不滚动），手机键盘弹出时不会挡住按钮；
- 输入框和按钮高 48px；文字 16px，iOS 不会因为聚焦输入框而放大页面；
- 输入框是密码框，`autocomplete="current-password"`，密码管理器可以保存和填入访问码；
- 关闭自动大写、自动纠错和拼写检查；键盘的回车键显示「前往」（`enterkeyhint="go"`），按下就提交；
- 右侧的眼睛按钮可以显示或隐藏访问码，触摸区域 48px；
- 错误信息放在 `role="alert"` 区域，读屏软件会读出来。

没有 JavaScript 时也能用：表单本身是 `method="post" action="/api/auth/login"`，服务器按表单提交处理，成功时 303 跳转，失败时跳回 `/login?error=…`，页面显示对应的提示。

页面用 `useSearchParams` 读取 `next` 和 `error`，按 Next 16 的要求包在 `Suspense` 里；预渲染时显示同一张卡片，`next` 默认为 `/`。

### 应用里的改动

- 「退出登录」：宽屏在侧栏底部（`agent-rail.tsx`），窄屏在左上角 agent 菜单里（`agent-switcher.tsx`）；只在服务器要求访问码时显示（`useAccessStatus`）。
- 会话过期：`use-agents.ts` 的连接断开时检查登录状态，已退出就跳到 `/login?next=当前页面`，不再无限重连。

## 代码一览

| 文件 | 内容 |
|---|---|
| `lib/auth/access.ts` | `AccessGuard`（`handleRequest`、`checkUpgrade`、`expireWith`、登录和退出），`signSession` / `verifySession`，`LoginLimiter`，`requestSource`（客户端地址、是否 HTTPS、是否本机），`safeNext`，`isPublicPath` |
| `server.ts` | 启动时最先创建守卫（`AccessGuard.fromEnv`，顺便把访问码移出环境变量）；HTTP 请求和 WebSocket 升级都先经过它；启动时的提示和警告 |
| `app/login/page.tsx` | 登录页 |
| `components/login-form.tsx` | 登录表单 |
| `components/access.ts` | 浏览器端：`useAccessStatus`、`signOut`、`redirectIfSignedOut` |
| `components/use-agents.ts` | 连接断开时检查是否已退出 |
| `components/agents/agent-rail.tsx`、`agent-switcher.tsx`、`components/workspace.tsx` | 「退出登录」 |
| `scripts/agent-test.ts` | 命令行测试先用 `CAPYDESK_ACCESS_CODE` 登录 |
| `scripts/test-agent-access.ts` | 测试（`npm run test:agents` 会跑） |

## 测试

`scripts/test-agent-access.ts` 在真实的 HTTP 服务器和 WebSocket 上，按 `server.ts` 的方式运行守卫：

- 会话：签名、伪造、过期、换密钥；
- `safeNext` 和公开路径（包括 `/_next/image` 指向截图、`..` 绕路）；
- 次数限制：单个地址、IPv6 /64、合计、本机例外、同时发出的请求；
- 没有会话时：页面跳转、API 和截图返回 401、WebSocket 握手被拒；
- 登录成功后：页面、API、WebSocket 都放行；已登录再打开登录页会被送回应用；
- 只接受 HTTPS 和本站来源；
- 不用 JavaScript 的表单提交；
- 改访问码后旧会话失效；会话到期时 WebSocket 被关闭；
- 访问码被移出环境变量；太短的访问码让服务器拒绝启动。

在浏览器里（手机尺寸 375×812）手动验证过：

- 未登录时跳到登录页；
- 输错访问码显示提示，输对后进入应用，WebSocket 正常连上；
- 手机菜单里的「退出登录」可用，退出后 API 返回 401；
- 会话到期时，已打开的页面自动回到登录页。

## 局限和注意事项

- **agent 和服务器是同一个用户。** 没有工作区边界沙箱的 agent，可以读到服务器进程的内存，或 `/proc/<pid>/environ` 里启动时的环境变量，也能读到 `access/secret`。访问码防的是网络上的其他人，防不了被提示注入控制的 agent。要进一步隔离，见 README 里「以专用用户、容器或虚拟机运行」的建议，并给 agent 开启工作区边界。
- **不要把开发模式（`npm run dev`）开放到公网。** 开发模式下热更新等路径不需要会话。请用 `npm run build` 和 `npm start`。
- **不能单独让某一个会话失效。** 会话是签名的 Cookie，服务器不保存列表。丢了一台已登录的设备时，换一个访问码并重启服务器，所有会话都会失效。
- **合计次数限制可能被人利用来锁住登录。** 大量来源同时乱猜，会让所有人一小时内无法登录（已登录的设备不受影响）。这时可以通过 SSH 隧道从本机登录，它不受合计限制。这是有意的取舍：宁可暂时登不上，也不让人猜出访问码。
- **忘记访问码：** 到服务器上查看或修改 `CAPYDESK_ACCESS_CODE`，然后重启服务器。

## 以后：接入 Authenticator（TOTP）

现在的结构已经为第二种验证方式留好了位置：守卫、会话、次数限制和前端跳转都不用改，只需要扩展登录这一步。计划如下：

1. **绑定**：在设置页生成 TOTP 密钥（RFC 6238，SHA-1，30 秒，6 位），用二维码显示 `otpauth://totp/CapyDesk:<名称>?secret=…&issuer=CapyDesk`。用户用 Authenticator 扫码，再输入一次 6 位码确认后才生效。
2. **存储**：密钥存在状态目录的 `access/totp.json`，权限 600；同时生成一组一次性恢复码，只保存它们的哈希。
3. **登录**：访问码通过后，如果已经绑定 TOTP，登录页进入第二步，要求输入 6 位码：
   - 允许前后各一个时间窗口的误差；
   - 同一个码只能用一次，记下最近用过的时间窗口；
   - 次数限制沿用 `LoginLimiter`。
   - 第一步通过后先发一个几分钟内有效的「半登录」凭证，第二步通过才发正式会话。
4. **以后可能**：把访问码换成真正的用户账号，或者支持 Passkey（WebAuthn），在手机上可以直接用指纹或面容登录。
