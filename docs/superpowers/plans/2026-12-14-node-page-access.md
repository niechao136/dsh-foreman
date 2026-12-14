# 2026-12-14 已发布页面的地址与 token 显示在枢纽 — 实施计划

> **给执行者：** 按任务顺序做，一个任务一次提交；测试红了就停下来修，不要带着红往下走。
> 改动分布在两个仓库：先 node，再 hub。

## 目标

node 把本机页面发布到枢纽后，枢纽「设置 › 设备」的这一行显示当下可打开的地址（含 token）和一个复制按钮。
操作者只连枢纽就能打开任一台 node 的页面，不必到 node 机器上抄 token。

设计文档：[2026-12-14-node-page-access-design.md](../specs/2026-12-14-node-page-access-design.md)

## 架构

```
node: pageAccess()                     ← expose 状态 + remotePort + connection.authenticatedUrl() 的 token
  → hello.page / heartbeat.page        ← 新增可选字段，旧枢纽忽略
  → hub: readPageAccess() 校验后存进 Connection.page（只在内存）
  → snapshot()                         ← Online 多一个 page 字段
  → devicesView()                      ← 拼成 http://127.0.0.1:<port>/?token=<token>
  → 面板一行「页面 … [复制地址]」
```

## 技术栈

- node 仓库 `/home/niechao/dsh-foreman-node`：TypeScript、cordis 插件、vitest、tsdown（`lib/` 是 hub 消费的产物）
- hub 仓库 `/home/niechao/dsh-foreman`：TypeScript、DSH web 插件（React 面板 + http 路由）、vitest

## 全局约束

- 两个仓库都在 `master`；分仓库提交，不要把两边的改动塞进一个提交。
- 测试里不许出现真 token，一律用 `tok`、`'ab_-12'` 这类假值；token 也不进日志。
- 依赖还没装，两个仓库都先 `pnpm install`。
- node 的 `pnpm test` 会先跑 `tsdown` 重建 `lib/`（`pretest`），所以协议改完必须跑一次 test 或 build，hub 才看得到新类型。
- 发布 npm 由人来做（本机 `npm whoami` 未登录）。计划里的版本号改动只是把号备好。

---

### 任务 0：装依赖、确认基线

- [ ] `cd /home/niechao/dsh-foreman-node && pnpm install && pnpm test`
- [ ] `cd /home/niechao/dsh-foreman && pnpm install && pnpm test`

预期：两边全绿（这是基线，后面任何红都是自己弄的）。记录两边的测试数量。

---

### 任务 1：node — 线上的字段

**文件：** `src/protocol.ts:49`（`CAPABILITIES`）、`src/protocol.ts:61` 附近（`HelloFrame`）、`src/protocol.ts` 末尾（新函数）
**测试：** `tests/protocol.spec.ts`

- [ ] **第一步：先写失败的测试。** 在 `tests/protocol.spec.ts` 末尾加：

```ts
it('carries where the page is published on the hello and the heartbeat', () => {
  const hello = { v: FOREMAN_PROTOCOL_VERSION, type: 'hello' as const, frameId: 'h1', deviceId: 'd', token: 't', version: '0.8.0',
    capabilities: [...CAPABILITIES], roots: [], running: 0, page: { state: 'connected' as const, port: 13100, token: 'ab_-12' } }
  expect(parseFrame(encodeFrame(hello))).toEqual(hello)
  expect(CAPABILITIES).toContain('page.access')
})

it('reads a page it can trust and drops the rest instead of guessing', () => {
  expect(readPageAccess({ state: 'connected', port: 13100, token: 'ab_-12' })).toEqual({ state: 'connected', port: 13100, token: 'ab_-12' })
  expect(readPageAccess({ state: 'off' })).toEqual({ state: 'off' })
  // 一个字段坏掉就整条丢掉：宁可面板不显示，也不显示点不开的地址。
  expect(readPageAccess({ state: 'connected', port: 0 })).toBeUndefined()
  expect(readPageAccess({ state: 'connected', port: 65536 })).toBeUndefined()
  expect(readPageAccess({ state: 'connected', port: 13100, token: '../../etc/passwd' })).toBeUndefined()
  expect(readPageAccess({ state: 'nonsense' })).toBeUndefined()
  expect(readPageAccess(undefined)).toBeUndefined()
  expect(readPageAccess('connected')).toBeUndefined()
})
```

该文件顶部已有 `FOREMAN_PROTOCOL_VERSION, CAPABILITIES, encodeFrame, parseFrame` 之类；把 `readPageAccess` 一并加进去。

- [ ] **第二步：跑测试，确认它因为缺东西而红。**

```bash
cd /home/niechao/dsh-foreman-node && pnpm vitest run tests/protocol.spec.ts
```

- [ ] **第三步：实现。** `src/protocol.ts`：

在 `CAPABILITIES` 数组里加一项（保持注释风格）：

```ts
export const CAPABILITIES = [
  'report.detail',
  'read.transcript',
  'assign.criteria',
  /** The device reports where its own page is published, and the token that opens it. */
  'page.access',
] as const
```

在 `HelloFrame` / `HeartbeatFrame` 之前加接口，并在两个 frame 里各加一个可选字段：

```ts
/** Where this machine's page can be reached from the hub, and what opens it. */
export interface PageAccess {
  /** `off` is a device that does not publish at all; `connecting` covers a tunnel that has not come up yet. */
  state: 'off' | 'connecting' | 'connected' | 'failed'
  /** The port the hub listens on, on its own loopback. Absent when the device does not publish. */
  port?: number
  /** This process's launch token. Absent on a host with no web UI, which has nothing to open. */
  token?: string
}
```

`HelloFrame` 与 `HeartbeatFrame` 各加：

```ts
  /** Where this device publishes its page; a hub older than this field ignores it. */
  page?: PageAccess
```

文件末尾（`parseFrame` 之后）加读取函数：

```ts
/**
 * Reads a `page` field off the wire, or nothing.
 *
 * The hub draws a link and copies a token from this, so it trusts nothing: a port that is not a port or a token that
 * is not base64url drops the whole field. Half a page in a panel is worse than none — someone would dial it.
 */
export function readPageAccess(value: unknown): PageAccess | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const state = raw.state
  if (state !== 'off' && state !== 'connecting' && state !== 'connected' && state !== 'failed') return undefined
  const { port, token } = raw
  if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)) return undefined
  if (token !== undefined && (typeof token !== 'string' || !/^[A-Za-z0-9_-]{4,256}$/.test(token))) return undefined
  return { state, ...(port === undefined ? {} : { port }), ...(token === undefined ? {} : { token }) }
}
```

- [ ] **第四步：跑测试确认绿，然后提交。**

```bash
cd /home/niechao/dsh-foreman-node && pnpm vitest run tests/protocol.spec.ts && git add -A && git commit -m "feat: carry where a page is published on the hello and the heartbeat"
```

---

### 任务 2：node — 上报

**文件：** `src/client.ts`（`NodeClientInput` + `hello()` + `startHeartbeat()`）、`src/index.ts`（`run()` 里给 client 传 `page`）
**测试：** 新文件 `tests/client.spec.ts`

- [ ] **第一步：先写失败的测试。** 新建 `tests/client.spec.ts`：

```ts
import { expect, it, vi } from 'vitest'
import { NodeClient, type SocketLike } from '../src/client.ts'
import { FOREMAN_PROTOCOL_VERSION, parseFrame } from '../src/protocol.ts'

/** A socket that records what the client asked it to send; the test drives open and message by hand. */
function fakeSocket() {
  const sent: string[] = []
  const handlers = new Map<string, (event?: unknown) => void>()
  const socket: SocketLike = {
    readyState: 0,
    send: data => { sent.push(data) },
    close: () => {},
    addEventListener: ((type: string, listener: (event?: unknown) => void) => { handlers.set(type, listener) }) as SocketLike['addEventListener'],
  }
  return { socket, sent,
    open: () => { socket.readyState = 1; handlers.get('open')?.() },
    welcome: (frame: unknown) => { handlers.get('message')?.({ data: JSON.stringify(frame) }) },
    frames: () => sent.map(text => parseFrame(text)) }
}

const base = { url: 'ws://hub.example', deviceId: 'laptop', token: 'tok', version: '0.8.0',
  roots: () => [{ project: 'shop', path: '/w/shop' }], running: () => [] }

it('reports the published page on the hello and on every heartbeat', () => {
  vi.useFakeTimers()
  const wire = fakeSocket()
  const page = vi.fn(() => ({ state: 'connected' as const, port: 13100, token: 'ab_-12' }))
  const client = new NodeClient({ ...base, connect: () => wire.socket, page, heartbeatMs: 15_000 })
  client.start()
  wire.open()
  expect(wire.frames()[0]).toMatchObject({ type: 'hello', page: { state: 'connected', port: 13100, token: 'ab_-12' } })
  wire.welcome({ v: FOREMAN_PROTOCOL_VERSION, type: 'accepted', frameId: 'a1' })
  vi.advanceTimersByTime(15_000)
  expect(wire.frames().find(frame => frame.type === 'heartbeat')).toMatchObject({ page: { state: 'connected', port: 13100, token: 'ab_-12' } })
  // 每次都是现问一次，不是开连接时快照：token 换了、隧道断了，下一个心跳就带上新事实。
  expect(page.mock.calls.length).toBeGreaterThanOrEqual(2)
  client.stop()
  vi.useRealTimers()
})

it('says nothing about a page when the device has none to report', () => {
  const wire = fakeSocket()
  const client = new NodeClient({ ...base, connect: () => wire.socket })
  client.start()
  wire.open()
  expect(wire.frames()[0]).not.toHaveProperty('page')
  client.stop()
})
```

- [ ] **第二步：跑测试，确认红。**

```bash
cd /home/niechao/dsh-foreman-node && pnpm vitest run tests/client.spec.ts
```

- [ ] **第三步：实现。** `src/client.ts`：

`NodeClientInput` 加（放在 `running` 之后）：

```ts
  /** Where this machine publishes its page, asked at every hello and heartbeat so a restart reaches the hub at once. */
  page?: () => PageAccess
```

`hello()` 的 frame 字面量后加：

```ts
      ...(this.input.page === undefined ? {} : { page: this.input.page() }),
```

`startHeartbeat()` 的心跳 frame 同样加这一行。

`src/index.ts` 的 `run()`：

在 `new NodeClient({...})` 的 `running:` 之后加：

```ts
    page: () => pageAccess(config, expose, tokenOf),
```

其中 `tokenOf` 是 `run` 新增的可选参数，由 `apply` 里的 `ctx.inject(['webServer'], ...)` 填好再传进来。三处改动：

1. `function run(ctx: Context, config: NodeConfig): Running`（`src/index.ts`）改成
   `function run(ctx: Context, config: NodeConfig, tokenOf?: () => { token?: string }): Running`。
2. `apply` 里 `const con = raw` 之后加一行声明：

```ts
  // Set by the web-server injection below; a headless host never sets it and reports a page with no token.
  let tokenOf: (() => { token?: string }) | undefined
```

   在 `ctx.inject(['webServer'], child => {...})` 里 `child.effect(...)` 之后加：

```ts
    // A token exists only where there is a web server to log into; `run` reads it, or gets nothing.
    tokenOf = () => ({ token: accessOf(child, host).token })
```
3. `start()` 里 `running = run(ctx, config)` 改成 `running = run(ctx, config, tokenOf)`。

模块底部加（`accessOf` 附近）：

```ts
/**
 * What this device tells the hub about its own page.
 *
 * The port is the hub's: that is the end of the reverse forward a browser on the hub dials. The token is this
 * process's launch token — the exact string a person would otherwise have to walk over to this machine to read, and
 * the reason this feature exists. Nothing here is invented: a build with no web server reports a page with no token.
 */
export function pageAccess(config: NodeConfig, expose: Expose | undefined, tokenOf: (() => { token?: string }) | undefined): PageAccess {
  if (!config.expose.enabled) return { state: 'off' }
  const state = expose?.state() ?? 'idle'
  const value = tokenOf?.().token
  return { state: state === 'idle' ? 'connecting' : state, port: config.expose.remotePort, ...(value === undefined ? {} : { token: value }) }
}
```

并把 `PageAccess` 加进文件顶部的 protocol 类型 import。

- [ ] **第四步：跑测试与类型检查，提交。**

```bash
cd /home/niechao/dsh-foreman-node && pnpm typecheck && pnpm vitest run tests/client.spec.ts && git add -A && git commit -m "feat: tell the hub where this page is published and how to open it"
```

---

### 任务 3：node — 版本与日志

**文件：** `package.json`、`src/index.ts`（`VERSION`）、`CHANGELOG.md`、`pnpm-workspace.yaml`（本仓库没有这个文件，跳过）

- [ ] `package.json` 的 `version` 从 `0.7.1` 改成 `0.8.0`；`tests/version.spec.ts` 会盯着 `VERSION` 常量，改成同一个值。
- [ ] `CHANGELOG.md` 顶部加：

```md
## 0.8.0 — 2026-12-14

- 发布到枢纽的页面，现在把端口和打开它所需的 token 一起报给枢纽，枢纽的面板据此显示可复制的地址。
```

- [ ] 提交：

```bash
cd /home/niechao/dsh-foreman-node && pnpm check && git add -A && git commit -m "chore: release 0.8.0, with the published page address reported to the hub"
```

**不要 `pnpm publish`**：发布由人来做（本机 npm 未登录）。hub 那侧先按任务 4 用本地链接验证。

---

### 任务 4：hub — 接住并校验

**文件：** `src/foreman/protocol.ts`、`src/foreman/hub.ts`、`src/foreman/selector.ts`
**测试：** `tests/foreman-hub.spec.ts`

前置：hub 的依赖指向 npm 上的 `dsh-foreman-node`，本任务要看到新类型，先临时链到本地 checkout：

```bash
cd /home/niechao/dsh-foreman && pnpm add dsh-foreman-node@file:../dsh-foreman-node && pnpm tsdown
```

（任务 7 再切回 `0.8.0`，`dsh-foreman-node@file:...` 不进最终提交。）

- [ ] **第一步：先写失败的测试。** `tests/foreman-hub.spec.ts` 末尾加：

```ts
it('remembers where a device publishes its page, and forgets it when the device goes away', async () => {
  const hub = new Hub({ devices: devices(() => true), onFrame: vi.fn() })
  const { a, b } = memoryChannel()
  hub.attach('laptop', a)
  b.send(JSON.stringify(hello('laptop', 'tok', { page: { state: 'connected', port: 13100, token: 'ab_-12' } })))
  await vi.waitFor(() => expect(hub.online()).toEqual(['laptop']))
  expect(hub.snapshot()[0]!.page).toEqual({ state: 'connected', port: 13100, token: 'ab_-12' })
})

it('keeps the page fresh across heartbeats, and drops one it cannot read', async () => {
  const hub = new Hub({ devices: devices(() => true), onFrame: vi.fn() })
  const { a, b } = memoryChannel()
  hub.attach('laptop', a)
  b.send(JSON.stringify(hello('laptop', 'tok')))
  await vi.waitFor(() => expect(hub.online()).toEqual(['laptop']))
  b.send(JSON.stringify({ v: 1, type: 'heartbeat', frameId: 'hb1', deviceId: 'laptop', running: 0, page: { state: 'connected', port: 13100, token: 'newtoken1' } }))
  await vi.waitFor(() => expect(hub.snapshot()[0]!.page?.token).toBe('newtoken1'))
  // 端口是 0 时整条丢掉，而不是留半个 page 让人去点。
  b.send(JSON.stringify({ v: 1, type: 'heartbeat', frameId: 'hb2', deviceId: 'laptop', running: 0, page: { state: 'connected', port: 0 } }))
  await vi.waitFor(() => expect(hub.snapshot()[0]!.page).toBeUndefined())
})
```

- [ ] **第二步：跑测试确认红。** `cd /home/niechao/dsh-foreman && pnpm vitest run tests/foreman-hub.spec.ts`

- [ ] **第三步：实现。**

`src/foreman/protocol.ts` 的 type re-export 加 `PageAccess`、值 export 加 `readPageAccess`：

```ts
export {
  FOREMAN_PROTOCOL_VERSION, MAX_FRAME_BYTES, MAX_READ_CHARS, CAPABILITIES, supports, FrameError, FrameDedupe, encodeFrame, parseFrame,
  readPageAccess,
} from 'dsh-foreman-node/protocol'
export type {
  Frame, Root, FrameAttachment, NodeReportState, HelloFrame, HeartbeatFrame, AssignFrame, InputFrame,
  StopFrame, AcceptedFrame, ReportFrame, AckFrame, ErrorFrame, ReadFrame, PartFrame, ReportDetail, Capability, PageAccess,
} from 'dsh-foreman-node/protocol'
```

`src/foreman/selector.ts` 的 `Online` 加：

```ts
  /** Where the device publishes its own page, when it told the hub and the hub could read it. */
  page?: PageAccess
```

并 import 该类型。

`src/foreman/hub.ts`：
- import `readPageAccess` 与 `type PageAccess`。
- `Connection` 加：

```ts
  /** Where this device publishes its page; re-read on every liveness frame so a restart lands within one heartbeat. */
  page?: PageAccess
```

- `snapshot()` 的 map 里加：

```ts
      .map(([id, connection]) => ({ id, running: this.running(id), lastSeenAt: connection.lastSeenAt,
        ...(connection.page === undefined ? {} : { page: connection.page }) }))
```

- 在 hello/heartbeat 的公共处理处（`if (frame.type === 'hello')` 之后、心跳分支之前，两处都要到达的地方）加：

```ts
    // Re-read on both frames: a restart changes the token, and a heartbeat is the only thing that arrives afterwards.
    if (frame.type === 'hello' || frame.type === 'heartbeat') connection.page = readPageAccess(frame.page)
```

  注意：`readPageAccess` 返回 `undefined` 时就是「这条设备现在没有可读的页面」，覆盖旧值是刻意的 —— 断掉的隧道不该留着上一次的地址。

- [ ] **第四步：绿了再提交。**

```bash
cd /home/niechao/dsh-foreman && pnpm vitest run tests/foreman-hub.spec.ts && git add -A && git commit -m "feat: keep where a device publishes its page, with the page field checked at the door"
```

---

### 任务 5：hub — 视图拼地址

**文件：** `src/app/views/devices.ts`
**测试：** `tests/panel-devices.spec.tsx`

- [ ] **第一步：先写失败的测试。** `tests/panel-devices.spec.tsx` 加在文件后半段（UI 测试之前）：

```ts
it('turns a published page into the address a browser on the hub would dial', () => {
  const view = devicesView({ devices: [{ id: 'srv-01', name: 'S', labels: [], roots: [], tokenHash: 'h' }],
    online: [{ id: 'srv-01', running: 0, page: { state: 'connected', port: 13100, token: 'ab_-12' } }] })
  expect(view.rows[0]!.page).toEqual({ state: 'connected', url: 'http://127.0.0.1:13100/?token=ab_-12' })
})

it('explains a device whose page is not reachable instead of showing a link that cannot open', () => {
  const row = (page: { state: 'off' | 'connecting' | 'connected' | 'failed'; port?: number; token?: string }) => devicesView({
    devices: [{ id: 'd', name: 'D', labels: [], roots: [], tokenHash: 'h' }],
    online: [{ id: 'd', running: 0, page }] }).rows[0]!.page
  expect(row({ state: 'off' })).toEqual({ state: 'off', tokenMissing: false })
  expect(row({ state: 'failed' })).toEqual({ state: 'failed', tokenMissing: false })
  expect(row({ state: 'connected', port: 13100 })).toEqual({ state: 'connected', tokenMissing: true })
  expect(row({ state: 'connected', token: 'ab_-12' })).toEqual({ state: 'connected', tokenMissing: false })
  // The shapes that matter: a real device sends port and token whatever the tunnel says, so none of these may link.
  for (const state of ['off', 'connecting', 'failed'] as const) {
    expect(row({ state, port: 13100, token: 'ab_-12' })).toEqual({ state, tokenMissing: false })
  }
  // 没上报过 page 的设备（0.7.1 及以前）不显示这一行。
  expect(devicesView({ devices: [{ id: 'old', name: 'O', labels: [], roots: [], tokenHash: 'h' }], online: ['old'] }).rows[0]!.page).toBeUndefined()
})
```

- [ ] **第二步：跑测试确认红。**

- [ ] **第三步：实现。** `src/app/views/devices.ts`：

`DeviceRow` 加：

```ts
  /** The address the operator's browser would dial for this device's own page; absent when there is nothing to open. */
  page?: DevicePage
```

文件里加类型与函数：

```ts
/** What the panel needs to draw one "page" line, or why it cannot draw a link. */
export interface DevicePage {
  state: PageAccess['state']
  /** The address on the hub's loopback, token included; absent when the tunnel is down or there is no token. */
  url?: string
  /** True when the page is published and the tunnel is up, but this build found no token to put in the address. */
  tokenMissing: boolean
}

/**
 * Builds the page line. The address is assembled here, not by the device, so nothing off the wire is trusted as a URL.
 *
 * Only `connected` may become a link: a device sends its port and token whatever the tunnel says (the port is its
 * configuration, the token the process's), so gating on those instead of on `state` would show a dialable address
 * during an outage — the dead end this feature exists to remove.
 */
function pageOf(page: PageAccess): DevicePage {
  const url = page.state !== 'connected' || page.port === undefined || page.token === undefined
    ? undefined : `http://127.0.0.1:${page.port}/?token=${page.token}`
  const tokenMissing = url === undefined && page.token === undefined && page.state === 'connected'
  return { state: page.state, ...(url === undefined ? {} : { url }), tokenMissing }
}
```

行映射里加：

```ts
      ...(session?.page === undefined ? {} : { page: pageOf(session.page) }),
```

import `type PageAccess` from `'../../foreman/protocol.ts'`。

- [ ] **第四步：跑测试，提交。**

```bash
cd /home/niechao/dsh-foreman && pnpm vitest run tests/panel-devices.spec.tsx && git add -A && git commit -m "feat: build the published page address in the devices view"
```

---

### 任务 6：hub — 面板一行 + 文案

**文件：** `src/client/devices.tsx`、`src/client/locales.ts`
**测试：** `tests/panel-devices.spec.tsx`（UI 部分）

- [ ] **第一步：先写文案。** `src/client/locales.ts` 的设备段（`deviceRunning` 附近）加五条，中英成对：

```ts
  devicePage: ['页面', 'Page'],
  devicePageOff: ['本机页面未发布到枢纽', 'This machine does not publish its page to the hub'],
  devicePageTunnel: ['已发布，隧道未连上', 'Published, but the tunnel is not up'],
  devicePageNoToken: ['已发布，但这台设备没有令牌', 'Published, but this build has no token'],
  devicePageNoPort: ['已发布，但这台设备没报端口', 'Published, but the device reported no port'],
  copyPageAddress: ['复制地址', 'Copy address'],
```

- [ ] **第二步：先写失败的测试。** `tests/panel-devices.spec.tsx` 的 UI 段加：

```ts
it('shows the published page address with a copy button', async () => {
  server.devices = { rows: [{ id: 'srv-01', name: '新加坡机', labels: [], projects: [], online: true, revoked: false, running: 1,
    page: { state: 'connected', url: 'http://127.0.0.1:13100/?token=ab_-12', tokenMissing: false } }],
  totals: { devices: 1, online: 1, revoked: 0, running: 1 } }
  await openDevices()
  expect(text()).toContain('http://127.0.0.1:13100/?token=ab_-12')
  expect(all('[data-copy-page]').length).toBe(1)
})

it('says why there is no address instead of showing a dead link', async () => {
  server.devices = { rows: [{ id: 'srv-01', name: '新加坡机', labels: [], projects: [], online: true, revoked: false, running: 0,
    page: { state: 'off', tokenMissing: false } }],
  totals: { devices: 1, online: 1, revoked: 0, running: 0 } }
  await openDevices()
  expect(text()).toContain(zh.devicePageOff)
  expect(all('[data-copy-page]').length).toBe(0)
})
```

（`server` 与 `zh` 该文件已经 import 了。）

- [ ] **第三步：跑测试确认红。**

- [ ] **第四步：实现。** `src/client/devices.tsx`：

先把 `DeviceLine` 里的 `const { t } = usePanel()` 改成 `const { t, notify } = usePanel()`（复制按钮要 `notify`）。然后：

设备行 `.dt-row-meta` 里追加：

```tsx
        {row.page !== undefined && <span data-device-page={row.page.state}>
          {row.page.url === undefined
            ? pageReason(row.page, t)
            : <>
              {t('devicePage')} <a className="dt-mono" href={row.page.url} target="_blank" rel="noreferrer">{row.page.url}</a>
              <Button variant="outline" size="sm" icon={<Icon name="copy" />} data-copy-page
                onClick={() => { void copyText(row.page!.url!, notify, t('copied'), t('copyFailed')) }}>{t('copyPageAddress')}</Button>
            </>}
        </span>}
```

文件里加（`copyText` 附近）：

```ts
/** Why a device's page line has no link: not published, tunnel not up, or nothing to put in the address. */
function pageReason(page: DevicePage, t: T): string {
  if (page.state === 'off') return t('devicePageOff')
  if (page.tokenMissing) return t('devicePageNoToken')
  // The tunnel is up but there is no address anyway: the device never said which port to dial. Rare, and saying
  // "the tunnel is not up" here would send someone to check the wrong machine.
  if (page.state === 'connected') return t('devicePageNoPort')
  return t('devicePageTunnel')
}
```

import `type DevicePage`，以及 `type T`（来自 `./text.ts`）。

- [ ] **第五步：跑测试，提交。**

```bash
cd /home/niechao/dsh-foreman && pnpm vitest run tests/panel-devices.spec.tsx && git add -A && git commit -m "feat: show each device's published page address in the devices panel"
```

---

### 任务 7：node 0.8.0 发布之后，hub 把依赖切回版本号

**前置：人已经把 `dsh-foreman-node@0.8.0` 发到 npm**（这一步本机做不了：`npm whoami` 未登录）。

- [ ] `package.json`：`"dsh-foreman-node": "file:../dsh-foreman-node"` 改成 `"dsh-foreman-node": "0.8.0"`。
- [ ] `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 加 `- dsh-foreman-node@0.8.0`。
- [ ] `pnpm install` 后确认 `node_modules/dsh-foreman-node/package.json` 的版本是 0.8.0。
- [ ] `pnpm check`（typecheck + test + build）。
- [ ] `CHANGELOG.md` 顶部加：

```md
## 0.10.0 — 2026-12-14

- 设备面板显示每台设备已发布页面的地址（含 token）与复制按钮；隧道未连上或无 token 时说明原因。
```

`package.json` 的 `version` 跟着改成 `0.10.0`。
- [ ] 提交：`chore: release 0.10.0, with the published page address on the devices panel`。

---

### 任务 8：验证

自动化：

- [ ] `cd /home/niechao/dsh-foreman-node && pnpm check`
- [ ] `cd /home/niechao/dsh-foreman && pnpm check`

手工（一个人也能做的部分）：

- [ ] 起枢纽：`/home/niechao/dsh-foreman/scripts/dsh-foreman`，打开面板 → 设置 → 设备，确认现有设备行**没有**多出「页面」这一行（它们的 node 还是 0.7.1，没上报）。
- [ ] 用假帧确认渲染：`node -e` 或临时脚本，把一条带 `page` 的 `snapshot()` 喂给 `devicesView`，确认 URL 与文案；这一步单测已覆盖，手工只在怀疑样式时做。
- [ ] 等一台 node 升到 0.8.0，打开它自己的「设备连接」页，把那里的地址和枢纽面板上显示的地址**逐字符对比**：必须一致（这就是这个功能的验收标准）。

---

### 移交给人的两件事

1. **发布 node 0.8.0**：本机 npm 未登录，`pnpm publish` 要在有凭据的机器上做。发布前先 `pnpm check`。
2. **确认门户暴露**：这把 node 的 token 复制到了枢纽面板上，能看枢纽面板的人就能打开所有已发布的 node。设计文档「已知风险」写了这一点；如果面板的使用者范围比 node 的范围宽，这个功能等于扩大了访问面。

---

### 风险与回退

- 协议是可选字段：旧 node 不报，旧 hub 忽略。任何一边单独升级都不断链。
- 回退：删掉 `hello`/`heartbeat` 的 `page` 字段即可，hub 的 `readPageAccess` 已经把「没有字段」当成「没有页面」。
- 已知限制：面板显示的地址是 `127.0.0.1:<port>`，操作者不在枢纽上时必须自己建隧道（用户已确认这是他要的方式）。
