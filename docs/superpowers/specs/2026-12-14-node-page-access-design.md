# 2026-12-14 已发布页面的地址与 token 显示在枢纽 — 设计

日期：2026-12-14
状态：待批准

## 想要什么

node 把本机页面发布到枢纽（`ssh -R`）后，枢纽「设置 › 设备」里这一台就能看到当下可打开的地址和 token，
复制粘贴即可。操作者只需要连枢纽，不必再跑到 node 那台机器上抄 token。

现在的不便：token 是进程级的，node 一重启就换；页面上的 token 又容易在换机器、清 cookie、手抄漏字符时丢。
唯一的来源在 node 自己的「设备连接」页，等于出事时要回到那台机器。

## 现在是什么样

| 位置 | 现状 |
| --- | --- |
| node `src/client/page-state.ts` | `accessibleAddresses()` 拼出 `http://127.0.0.1:<remotePort>/?token=<token>`，只给本机页面看 |
| node `src/index.ts` | `accessOf()` 从 `connection.authenticatedUrl()` 取 token；`Expose` 有 `idle/connecting/connected/failed` 四态 |
| node → hub 协议 | `hello` 只有 deviceId/token/version/capabilities/roots/running；`heartbeat` 只有 running |
| hub 在线表 | `Online = { id, running, lastSeenAt }`；连接断开即从内存表移除 |
| hub 设备页 | 只有名称、在线点、在跑数、项目、标签、最后在线，没有页面相关的东西 |

token 是 DSH 进程启动时随机生成的 32 字节 base64url，进程内缓存。地址里的 token 在进程存活期间可反复使用
（首次 `GET /?token=…` 换成 cookie），所以它只会在 node 重启后失效，不需要过期时间之外的机制。

## 目标

- 设备在线且隧道 `connected` 时，设备行显示 `http://127.0.0.1:<port>/?token=<token>`，一个「复制」。
- 隧道没连上 / 没开启时给一句灰字说明，不给点不开的链接。
- node 重启换 token 后 ≤20 秒面板自动更新（心跳 15s + 面板轮询 5s），不需要任何手动操作。
- 旧设备（0.7.1 及以前）在面板上完全不变：没有这一行。

## 非目标

- 枢纽不做反向代理，不改 DSH 的 cookie 或路径（用户 2026-12-14 明确：隧道在本机自己建立）。
- 不持久化 token：不写数据库、不写日志、不进事件记录。连接断了下一次心跳会重新带上来。
- 不改发布机制本身，仍由 node 用 `ssh -R` 把本机端口挂到枢纽 loopback。

## 约束（查证过的）

1. **不能新增帧类型。** `parseFrame` 对未知 type 直接抛 `FrameError`，枢纽接到就断链。加在 `hello`/`heartbeat`
   的可选字段里，旧枢纽忽略未知字段、新枢纽读取，两个方向都不炸。
2. **协议先改 node 仓库。** hub 的 `src/foreman/protocol.ts` 从 `dsh-foreman-node/protocol` re-export 类型，
   依赖按精确版本 pin（现在 0.7.1），且 `pnpm-workspace.yaml` 对这一个包名放开了 24 小时冷却。
   所以顺序只能是：node 落地 → 发 0.8.0 → hub 升 pin。
3. **token 只有一个来源**：`connection.authenticatedUrl()`。headless / CLI 宿主没有这个服务，那时 token 不存在，
   面板要能显示「地址有、token 没有」，不能编一个。
4. **hub 的 `connections` 是内存表**，`snapshot()` 是面板在线数据的唯一来源，断开即失效 —— 正好符合「要的是当下能用的地址」。
5. **面板会把地址当链接用**，而设备上报的字符串是不可信输入：必须是 `127.0.0.1`、端口 1–65535、token 是 base64url，
   否则丢弃整个字段，不显示半条。

## 方案

三个候选：

- **A（选定）字段上报 + 面板显示复制。** 改动小，不碰认证与路由；代价是隧道命令里那一个端口得操作者自己映射。
- **B 枢纽反向代理** `/…/<deviceId>/`：只需一条通道，但 DSH 前端是绝对路径 + WebSocket 的 SPA，代理到子路径要它支持
  基路径；更硬的是 cookie —— node 的 DSH 会按枢纽的 host:port 签发同名 `Path=/` cookie，会顶掉枢纽自己的登录态。
  要绕过去得重写 `Set-Cookie` 和路径，脆且改动面大。否决。
- **C 面板只给 token，地址自己拼。** 更小，但每次还得想端口，没解决「不方便」。用户已否。

### node 侧（→ 0.8.0）

`src/protocol.ts`：

```ts
export const CAPABILITIES = [ 'report.detail', 'read.transcript', 'assign.criteria',
  /** The device reports where its own page is published, and the token that opens it. */
  'page.access',
] as const

/** Where this machine's page can be reached from the hub, and what opens it. */
export interface PageAccess {
  state: 'off' | 'connecting' | 'connected' | 'failed'
  /** The port bound on the hub's loopback; absent when publishing is off. */
  port?: number
  /** The launch token this process mints; absent on a host with no web UI. */
  token?: string
}
```

`HelloFrame` / `HeartbeatFrame` 各加 `page?: PageAccess`。

**为什么是 port+token 而不是整条 URL**：枢纽自己拼地址，就不必信任设备给的字符串，校验退化成「整数端口 / base64url
token」两条；node 侧的 `accessibleAddresses()` 与枢纽侧的一行模板各写一次，靠测试对齐。整条 URL 更省一次拼装，
但把不可信输入直接变成一个 `<a href>`，不值。

`src/index.ts`：新增 `page()`，把 `expose.state()`、`config.expose.remotePort`、`accessOf().token` 合成
`PageAccess`；`client.ts` 发 `hello`/`heartbeat` 时带上。`state === 'off'`（用户没开发布）也上报
`{ state: 'off' }`，面板据此能说清「为什么这里没有地址」。

### hub 侧

- `src/foreman/protocol.ts`：re-export `PageAccess`。
- `src/foreman/hub.ts`：`Connection` 加 `page?: PageAccess`；`hello`/`heartbeat` 时存入；`pageOf(deviceId)` 读取；
  `snapshot()` 返回的 `Online` 带上 `page`。
- `src/foreman/selector.ts`：`Online` 加 `page?: PageAccess`。
- `src/app/views/devices.ts`：`DeviceRow` 加 `page?: { state: PageAccess['state']; url?: string }`，在这里校验并拼地址
  （纯函数，好测；坏输入整条丢弃）。
- `src/client/devices.tsx`：设备行 meta 下加一行，带 `data-device-page`：

```
● 新加坡机  srv-01        [编辑] [吊销] [换令牌]
  在跑 1 · dsh-foreman · 3 分钟前
  页面 http://127.0.0.1:13100/?token=ab12…[复制]
```

```
  页面 本机页面未发布到枢纽          ← state 'off'
  页面 隧道未连上                    ← state 'connecting' / 'failed'
  页面 http://127.0.0.1:13100/  （这台设备没有 token）   ← connected 但 headless
```

复制复用面板里已有的 `copyText`，失败时如实提示（非安全上下文里 `navigator.clipboard` 是 undefined）。
中英文案加进 `src/client/locales.ts`。
- 依赖升 0.8.0，`pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 加 `dsh-foreman-node@0.8.0`。
- 测试：`tests/foreman-devices.spec.ts` 覆盖视图校验（坏端口、坏 token、缺 token 三种丢弃行为）；
  `tests/panel-devices.spec.tsx` 覆盖有地址时的复制按钮、未发布灰字、旧设备无线。
- node 侧测试：协议往返与旧枢纽忽略新字段；`client` 心跳内容随 expose 状态变化；`page()` 四态。

## 顺序

1. node：协议字段 + 上报 + 测试，发 0.8.0。
2. hub：升 pin（本地联调期间临时链到 node checkout，验完切回 0.8.0）。
3. hub：视图校验 + 面板显示 + 测试。
4. 两边 CHANGELOG。

## 留给实现者

- 这一行放在 meta 里还是单独一行，按现有 `.dt-row-meta` 样式决定。
- `failed` 是否带失败原因：`Expose` 内部有 failure 字符串，第一版不放进帧（帧只放能用/不能用的判断）。
- 设备同时在线多连接时取最后一条心跳的值（内存表本来就是这样）。

## 已知风险

- **上报的 token 是这个 node 的完整控制权。** 任何能看到枢纽面板的人都能拿到所有已发布 node 的钥匙。面板在枢纽
  登录之后，与 node 本机面板同级暴露；这正是不写库、不写日志的原因。
- 反过来：把枢纽面板分享给不该看的人，等于分享了所有 node。这是功能本身的取舍，不是实现的漏洞。
- 面板显示的地址是 `127.0.0.1:<port>`：操作者的浏览器不在枢纽上时，这一行只有配合隧道才有意义。地址旁边不加
  「隧道片段」，用户 2026-12-14 明确自己本机建隧道。
