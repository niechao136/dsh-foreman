/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { once } from 'node:events'
import { join } from 'node:path'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { adoptForeignFile } from '../infra/environment.ts'
import { UserError, type EngineForPeople, type Ticket } from '../core/index.ts'
import { diagnoseClis, type Deployment, type Machine } from '../deployment.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { logList, type LogKind, type LogLevel } from './views/logs.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import { devicesView } from './views/devices.ts'
import { archiveName, canExport, homeOf, pack } from './export.ts'
import { carried } from './migrate.ts'
import { clearStaging, sizeOfFile, swap, unpack, uploadPath, type Pending } from './import.ts'
import type { DeviceInput, DeviceRecord } from '../foreman/devices.ts'
import type { Online } from '../foreman/selector.ts'

export interface HttpHost {
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount'>
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** 每个工作区的主子；侧栏据此把主子行都藏起来。 */
  masterIds(): string[]
  /** 取某个工作区的主子，没有就现建一条。 */
  masterFor(workspaceId: string): Promise<string>
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  /** Setup problems that pause one Source, keyed by its setup place (the Source kind ID). */
  readonly sourceProblems?: Record<string, SetupProblem> | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  /** Every executable a Source's CLI setting could name, rescanned on each call. */
  cliCandidates(id: string): string[]
  requestPass(): void
  models(): Promise<ModelCatalog>
  /** Every registered device, revoked ones included. */
  devices(): DeviceRecord[]
  /** The devices connected right now, with their load. */
  onlineDevices(): Online[]
  /** Register a device and mint its token; the token is not stored in readable form anywhere. */
  addDevice(input: DeviceInput): { id: string; token: string }
  revokeDevice(id: string): void
  /** Remove a device outright, revoked or not. */
  deleteDevice(id: string): void
  /** Change a device's name, labels or roots without touching its id or token. */
  updateDevice(id: string, change: { name?: string; labels?: string[]; roots?: { project: string; path?: string }[] }): void
  /** Replaces a device's token and returns the new one, which is not stored in readable form anywhere. */
  rotateDeviceToken(id: string): string
  /** The archive uploaded and checked but not yet applied, if any. */
  pendingRestore?: Pending | undefined
  /** Stops the runtime: closes the database and releases the state-directory lock a restore swaps under. */
  stop(): Promise<void>
  /** Starts the runtime again after a restore; deferred so the answering request goes out first. */
  restart(): void
  /** A logger for the few operations whose outcome only exists in the service log, such as a completed restore. */
  readonly log?: { info?: (message: string) => void }
  /**
   * 写请求的凭据校验；省略时用 {@link pageCredential} 向宿主页面入口核对。
   * 单独暴露出来是为了测试能直接给定结论，而不必真的监听端口。
   */
  readonly hostAuth?: (req: Pick<IncomingMessage, 'headers'>) => Promise<boolean>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404, message: string) { super(message) } }

/** Whether a registration failed because the id is taken, the only failure that is the caller's to fix. */
function isDuplicateDevice(error: unknown): boolean {
  return error instanceof Error && /is already registered/.test(error.message)
}
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
/**
 * Write a request body straight to a file, for the one route that receives an archive.
 *
 * `readBody` exists for JSON and refuses anything over 128 KB. An export of a real hub is megabytes, and buffering it
 * to parse would both fail the limit and hold the whole archive in memory, so the upload streams instead. The cap here
 * is a guard against a runaway upload, not a real constraint on a hub of any plausible size.
 */
async function streamToFile(req: IncomingMessage, path: string, maxBytes = 2 * 1024 * 1024 * 1024): Promise<void> {
  let size = 0
  const sink = createWriteStream(path, { mode: 0o600 })
  try {
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk as Buffer)
      size += bytes.length
      if (size > maxBytes) throw new RouteError(400, `Upload exceeds ${maxBytes} bytes`)
      if (!sink.write(bytes)) await once(sink, 'drain')
    }
  } finally { sink.end(); await once(sink, 'close').catch(() => undefined) }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
/** 转发给宿主页面入口的凭据头：谁决定这次请求是哪个人，就转发谁，别的一概不带。 */
const CREDENTIAL_HEADERS = ['cookie', 'authorization']
const CREDENTIAL_TTL = 60_000
/** 凭据头的指纹；同一个浏览器的请求打一次探针就够了。 */
const credentialKey = (headers: IncomingMessage['headers']): string =>
  createHash('sha256').update(JSON.stringify(Object.entries(headers)
    .filter(([name, value]) => typeof value === 'string' && (CREDENTIAL_HEADERS.includes(name) || name.startsWith('x-dsh-')))
    .sort())).digest('hex')
/**
 * 判断一次写请求是否带着宿主网页自己的凭据。
 *
 * 为什么需要它：`x-orchestrator-request` 只是一个标记头，本机任何进程都能写；
 * 真正把人挡在外面的是宿主的 Web 服务——未认证的页面请求会得到 401
 * "dsh web authentication required"。插件不能把这条边界当成理所当然，
 * 所以把同一个请求的凭据头原样转发给宿主的页面入口，只信宿主的回答：
 *
 * - 宿主明确回答 401/403：拒绝这次写操作；
 * - 宿主其它回答（页面正常、入口不存在、宿主没开认证层）：放行，行为与加固前一致；
 * - 探针自身失败（宿主重启中、只监听 TLS）：同样放行，宁可少拦一次，也不把面板锁在门外。
 *
 * 结论按凭据指纹缓存 {@link CREDENTIAL_TTL} 毫秒，写操作本来就不频繁。
 */
/**
 * 请求到达时用的主机名。宿主的登录 cookie 归 Host 所有：用 localhost 登录，127.0.0.1 就不算登录，
 * 所以探测凭据必须用同一个名字，不能写死回环地址。
 */
const requestHost = (headers: IncomingMessage['headers']): string | undefined => {
  const host = headers.host
  if (!host) return undefined
  // IPv6 字面量形如 [::1]:3097，方括号要留在 URL 里。
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1) || undefined
  return host.split(':')[0] || undefined
}
export function pageCredential(port: number, host?: string): (req: Pick<IncomingMessage, 'headers'>) => Promise<boolean> {
  const decided = new Map<string, { allowed: boolean; at: number }>()
  return async req => {
    const key = credentialKey(req.headers)
    const hit = decided.get(key)
    if (hit && Date.now() - hit.at < CREDENTIAL_TTL) return hit.allowed
    const forwarded: Record<string, string> = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string' && (CREDENTIAL_HEADERS.includes(name) || name.startsWith('x-dsh-'))) forwarded[name] = value
    }
    // 先问请求自己的主机名（浏览器从哪个名字登录，cookie 就属于哪个名字），再退到另一个回环名字：
    // 同一个浏览器也可能在 localhost 登录、却从 127.0.0.1 打开页面，两个名字都得问一遍。
    const targets = [host ?? requestHost(req.headers) ?? '127.0.0.1']
    for (const name of ['127.0.0.1', 'localhost']) if (!targets.includes(name)) targets.push(name)
    let allowed = true
    for (const target of targets) {
      try {
        const response = await fetch(`http://${target}:${port}/`, { headers: forwarded, redirect: 'manual',
          signal: AbortSignal.timeout(1500) })
        // 宿主明确回答 401/403 才算拒绝；200、入口 404、宿主没开认证层都按放行处理。
        allowed = response.status !== 401 && response.status !== 403
      } catch {
        // 探针失败不拦人；理由见上。
        allowed = true
      }
      if (allowed) break
    }
    if (decided.size > 256) decided.clear()
    decided.set(key, { allowed, at: Date.now() })
    return allowed
  }
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  // 端口不参与判定：经 SSH 端口转发进来时，浏览器看到的端口和 hub 自己的 `webServer.port`
  // 未必是同一个数（本地 8080 转到远端 3100 很常见），而 Host 头带的是浏览器看到的那个。
  // 真正拦住跨站写请求的是标记头——它是自定义头，跨源必须先过 CORS 预检，普通页面发不出来。
  if (!loopbackRequest(req.headers)) return false
  if (req.headers['x-orchestrator-request'] !== '1') return false
  const origin = req.headers.origin
  return origin === undefined || origin === `http://${req.headers.host}`
}
/**
 * 请求的主机名是不是本机回环，**不限端口**。
 *
 * 端口转发（`ssh -L 8080:127.0.0.1:3100`，或本地换了号）会让浏览器看到的端口和 hub 自己
 * `webServer.port` 不是同一个数，而 Host 头带的是浏览器看到的那个。所以管理路由一律只认主机名，
 * 端口不参与判定：真正拦住跨站请求的是标记头（写操作）和 `sec-fetch-site`（下载）。
 */
export function loopbackRequest(headers: IncomingMessage['headers']): boolean {
  const host = headers.host
  if (!host) return false
  // IPv6 字面量形如 [::1]:3100，方括号里才是主机名；不带方括号的裸 `::1` 没有端口，整串就是主机名。
  if (host.startsWith('[')) {
    const name = host.slice(0, host.indexOf(']') + 1)
    return name === '[::1]'
  }
  if (host.includes('::')) return host === '::1'
  const name = host.split(':')[0]
  return name === '127.0.0.1' || name === 'localhost'
}
/**
 * 下载入口的判定：它是一次**浏览器导航**，不是 fetch。
 *
 * `<a download>` 是浏览器自己发起的请求，带不了 `x-orchestrator-request`——这正是之前下载
 * 变成 `export.json` 的原因：路由回了 403 的 JSON，浏览器按 `application/json` 存盘。
 * 所以这里认两件事之一，且都要求主机名是回环：
 *
 * - 标记头（同源 `fetch` 或脚本调用）；
 * - 浏览器自己打的导航标记 `sec-fetch-site: same-origin` / `none`（地址栏直接打开）。
 *
 * `sec-fetch-*` 是浏览器独占的请求头，页面脚本改不了，跨站链接只会得到 `cross-site`，
 * 因此不能拿它当 CSRF 的缺口；而导出本身是只读操作，不产生任何写入。
 */
export function downloadOrigin(req: Pick<IncomingMessage, 'headers'>): boolean {
  if (!loopbackRequest(req.headers)) return false
  if (req.headers['x-orchestrator-request'] === '1') return true
  const site = req.headers['sec-fetch-site']
  return site === 'same-origin' || site === 'none'
}
/**
 * Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language.
 * `internal` receives anything that becomes a 500, so its original text and stack reach the service log only.
 */
function failure(error: unknown, internal: (id: string, error: unknown) => void): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  // 500 不回内部错误文本：message 里可能带本地绝对路径、CLI 命令或第三方错误细节，
  // 而同用户进程、面板脚本都能看到响应体。面板按 code 显示本地化文案，细节只写服务端日志。
  const id = randomUUID()
  internal(id, error)
  return [500, { code: 'internal-error', id }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, hubPort }: Machine) {
  // `hubPort` is published because the device card has to name the address a device dials, and 0 means the hub is off:
  // a page that guessed a port would hand an operator an address nothing is listening on.
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get(), hubPort }
}
/** Every setup problem the panel shows: global first, then the ones that pause a single Source, each with that Source's title. */
function setupProblems(runtime: HttpHost) {
  const titleOf = (place: string) => runtime.sources.kind(place)?.title
  return [
    ...runtime.setupProblem ? [{ ...runtime.setupProblem, scope: 'service' as const, title: titleOf(runtime.setupProblem.place) }] : [],
    ...Object.values(runtime.sourceProblems ?? {}).map(problem => ({ ...problem, scope: 'source' as const, title: titleOf(problem.place) })),
  ]
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  // 每次响应都重新探测：CLI 是操作者在服务器上装的，装完不该为了看结果而重启整个插件。
  const settings = runtime.store.settings()
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, problems: setupProblems(runtime),
    accounts: resolved ? { repositories: resolved.repositories, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
    clis: diagnoseClis(runtime.machine, settings.sources.github?.config, settings.sources.feishu?.config),
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-foreman status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, masterIds: runtime.masterIds(), paused: settings.paused, health: runtime.health }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, sourceProblems: runtime.sourceProblems })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const LogsQuery = z.object({ kind: z.string().default(''), level: z.string().default(''), q: z.string().max(200).default(''),
  window: z.literal('24h').optional().catch(undefined), offset: count.default(0), limit: limit(100, 500) })
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor', 'routing']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })

function routes(runtime: HttpHost): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'GET state': () => stateView(runtime),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), setupProblems(runtime), sourcesStatus(views(runtime), runtime.health, setupState(runtime))),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    // 取某个工作区的主子：★ 按钮点一次就拿到这一条（服务端没有就现建，建过就复用同一条）。
    'GET master': async ({ query }) => {
      const workspace = (query.workspace ?? '').trim()
      if (!workspace) throw new RouteError(400, 'workspace is required')
      return { masterId: await runtime.masterFor(workspace) }
    },
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    // 每次请求都重新扫一遍磁盘：装完 CLI 不该为了看到它而重启 dsh-foreman。
    'GET sources/:id/clis': ({ params }) => ({ found: runtime.cliCandidates(params.id) }),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET logs': ({ query }) => {
      const { kind, level, q, window, offset, limit } = LogsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return logList(views(runtime), { kind: kind.split(',').filter(Boolean) as LogKind[], level: level.split(',').filter(Boolean) as LogLevel[], q, since, offset, limit })
    },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'POST setup/adopt': async ({ body }) => {
      // 别的工具写进状态目录的文件（典型是宿主里的 `git config --global` 落到我们指向的 worker 配置）会让部署检查一直失败。
      // 只允许动我们自己那几个位置的文件：改名留档，再重新检查。
      const { file } = z.object({ file: z.string().min(1) }).parse(await body())
      // 只允许动我们自己那几个位置的文件；别的一律 refuse（400），不要把任意路径交给调用方。
      await adoptForeignFile(runtime.machine.stateDir, file).catch((error: unknown) => {
        throw error instanceof Error && error.message.startsWith('Only the worker files')
          ? new UserError('foreignWorkerFile') : error
      })
      runtime.checkSetup()
      return { restarting: true as const }
    },
    'GET models': () => runtime.models(),
    /** 设备注册表：谁可以接活、谁在线、各自在跑几件。设备自己的路径不外发，只列项目名。 */
    'GET devices': () => devicesView({ devices: runtime.devices(), online: runtime.onlineDevices() }),
    /** What a move would carry. `canExport` is false where this machine cannot pack (no `tar`), which the page shows. */
    'GET migration': () => {
      const home = homeOf(runtime.machine.stateDir)
      const packable = canExport()
      return { canExport: packable,
        ...packable ? {} : { reason: 'This machine cannot pack an archive (no tar). Use scripts/migrate.mjs on a Linux hub.' },
        canImport: canExport(),
        entries: carried(home) }
    },
    /**
     * Restore from an archive: upload → check → swap → restart.
     *
     * Three routes rather than one call, because the middle step is the one a person must judge: the archive is
     * unpacked and checked first, and only a restore whose checks passed may be applied. Folding upload and swap into a
     * single request would make "restore" an action that either worked or left a mixed tree, with no moment in between.
     *
     * `POST migration/upload` streams the body to disk — the shared `readBody` parses JSON and caps at 128 KB, which
     * an archive is not — then unpacks and checks it, answering with the report.
     */
    /**
     * Apply the checked archive: stop, swap, restart.
     *
     * The swap happens *after* `stop()` has returned, because only then has the database been closed and the state
     * directory's lock released — replacing the files before that would swap the tree under an open connection. The
     * restart is deferred to the next macrotask so this response goes out first: the caller is the panel, and a panel
     * that never hears back cannot tell a restart from a hang.
     *
     * A missing project directory does **not** block this. A fresh machine has not cloned anything yet, and refusing
     * would force the operator to get the order exactly right — clone everything, then import — with no way to say
     * "yes, I am about to clone them". The affected tickets are marked blocked instead, so the gap is visible on the
     * board and each one can be retried from the panel once its project is there.
     */
    'POST migration/apply': async () => {
      const pending = runtime.pendingRestore
      if (pending === undefined) throw new RouteError(400, 'Nothing has been uploaded to restore')
      // Only the problems nothing can repair: an unreadable ledger, a schema this build cannot migrate.
      if (pending.report.problems.length) throw new RouteError(400, `This archive cannot be restored: ${pending.report.problems.join('; ')}`)
      const home = homeOf(runtime.machine.stateDir)
      const blocked = [...pending.report.affectedTickets]
      const missing = [...pending.report.missingDirectories]
      runtime.pendingRestore = undefined
      // Stop first: this is what closes the database and releases the lock the swap depends on.
      await runtime.stop()
      const result = swap(home, pending.unpacked, new Date())
      runtime.log?.info?.(`dsh-foreman restored ${home}; the previous home is at ${result.backup}`)
      setTimeout(() => runtime.restart(), 50)
      return { restored: true as const, backup: result.backup, moved: result.moved, restarting: true as const,
        // Returned so the panel can say what needs attention rather than implying the hub is fully working again.
        blocked, missingDirectories: missing }
    },
    /** Abandons an uploaded archive without touching the ledger. */
    'POST migration/cancel': () => {
      runtime.pendingRestore = undefined
      clearStaging(runtime.machine.stateDir)
      return { cancelled: true as const }
    },
    /** 登记一台新设备。令牌只在这一次响应里出现，刷新就没了。 */
    'POST devices': async input => {
      const body = z.object({ id: z.string().trim().min(1), name: z.string().trim().min(1),
        labels: z.array(z.string().trim().min(1)).optional(),
        roots: z.array(z.object({ project: z.string().trim().min(1), path: z.string().trim().min(1) })) }).parse(await input.body())
      // A duplicate id is the operator's mistake, so it is reported as a 400 naming rotate. Anything else — a store
      // or lock failure — is a server fault whose text may name the state directory, so it is left to `failure()`,
      // which answers 500 with an opaque id and keeps the detail in the log.
      try { return runtime.addDevice(body) }
      catch (error) {
        if (isDuplicateDevice(error)) throw new RouteError(400, (error as Error).message)
        throw error
      }
    },
    /** 吊销一台设备：登记保留（审计要看），下一次心跳就断开。 */
    'POST devices/:id/revoke': ({ params }) => {
      runtime.revokeDevice(decodeURIComponent(params.id!))
      return { revoked: true }
    },
    /** 删掉一台设备。和吊销不同：吊销留着记录，删除连记录一起去掉。 */
    'DELETE devices/:id': ({ params }) => {
      runtime.deleteDevice(decodeURIComponent(params.id!))
      return { deleted: true as const }
    },
    /** 改一台设备的名字、标签或项目；id 与令牌不动，所以那台设备不用重新配置。 */
    'PUT devices/:id': async ({ params, body: readBody }) => {
      // `path` is optional: the panel never learns a device's paths, so an edit names projects and leaves the stored
      // path alone. Only a project that is new has to carry one.
      const body = z.object({ name: z.string().trim().min(1).optional(),
        labels: z.array(z.string().trim().min(1)).optional(),
        roots: z.array(z.object({ project: z.string().trim().min(1), path: z.string().trim().min(1).optional() })).optional() }).parse(await readBody())
      try { runtime.updateDevice(decodeURIComponent(params.id!), body) }
      catch (error) { throw new RouteError(400, error instanceof Error ? error.message : String(error)) }
      return { updated: true as const }
    },
    /** 轮换令牌：旧令牌立刻失效，新令牌只返回这一次。 */
    'POST devices/:id/rotate': ({ params }) => ({ token: runtime.rotateDeviceToken(decodeURIComponent(params.id!)) }),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
    /** 侧栏结构样本：客户端每页回传一次，落到 stateDir，排查「按钮插错位置」时直接看真 DOM。 */
    'POST sidebar-dom': async ({ body }) => {
      const sample = z.object({ html: z.string().max(200_000), strategy: z.string().max(200) }).parse(await body())
      const directory = join(runtime.machine.stateDir, 'diagnostics')
      await mkdir(directory, { recursive: true })
      const path = join(directory, 'sidebar-dom.html')
      await writeFile(path, `<!-- strategy: ${sample.strategy} -->\n${sample.html}\n`, 'utf8')
      return { saved: true, path }
    },
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  // 只要求"本机可达"，不要求字面写成 127.0.0.1：DSH 桌面端（Electron）把自己的 host
  // 归一化成 localhost 之类的写法，硬等于会让整个 initialize 在第一步就抛错，
  // 编排器停在半初始化——数据库开着、会话没建、HTTP 路由也不注册。
  const host = ctx.webServer.host
  // 0.3 types the port as possibly absent (the service can exist before it listens). 0 matches no origin.
  const port = ctx.webServer.port ?? 0
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]' || isLoopbackHost(host)
  if (!loopback) throw new Error(`Orchestrator management requires a loopback Web server; configured host is "${host}"`)
  // 写操作还要过宿主页面凭据这一关：标记头谁都能伪造，宿主的登录态不能。
  // 读操作维持原样，避免探针一旦失真就让整块面板变成空白。
  const credential = runtime.hostAuth ?? pageCredential(port)
  /** 任何 500 的细节只进日志：响应里留一个 id，事后能按它反查。 */
  const internal = (id: string, error: unknown) => ctx.logger.error('orchestrator api: internal error %s: %s', id,
    error instanceof Error ? error.stack ?? error.message : String(error))
  const table = routes(runtime)
  const disposers = [
    /**
     * `GET migrate/export`: the hub as a downloadable archive, built while it keeps running.
     *
     * Registered separately from the JSON table because it is the one route that answers with bytes rather than a
     * value: the shared handler would `JSON.stringify` the result and buffer the whole archive first. It reads only,
     * so it takes the same GET path through the credential check as any other read.
     */
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator/export', handler: async (req, res) => {
      // 下载走的是浏览器导航，不是 fetch：判定见 `downloadOrigin`（回环 + 标记头或同源导航）。
      if (!downloadOrigin(req)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      if ((req.method ?? 'GET') !== 'GET') { json(res, 405, { error: 'Use GET' }); return }
      if (!canExport()) {
        json(res, 400, { error: 'This machine cannot pack an archive (no tar); use scripts/migrate.mjs on a Linux hub, or copy the entries by hand' })
        return
      }
      try {
        await runtime.ready
        const abort = new AbortController()
        res.on('close', () => { if (!res.writableEnded) abort.abort() })
        // Headers first: a client watching a long export needs to know it started, and the name it will be saved as.
        res.writeHead(200, { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${archiveName()}"`,
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        await pack(homeOf(runtime.machine.stateDir), runtime.machine.stateDir, chunk => res.write(chunk),
          child => { abort.signal.addEventListener('abort', () => { child.kill('SIGTERM') }, { once: true }) })
        res.end()
      } catch (error) {
        // The headers are already out, so the only honest signal left is an aborted response: a short archive that
        // ends cleanly would look like a successful export.
        ctx.logger.error('orchestrator export failed: %s', error instanceof Error ? error.stack ?? error.message : String(error))
        res.destroy(error instanceof Error ? error : new Error(String(error)))
      }
    } }),
    /**
     * `POST /orchestrator/restore`: an archive uploaded as raw bytes.
     *
     * A separate route because the shared JSON handler cannot take an archive: `readBody` parses JSON and refuses
     * anything over 128 KB. The body streams straight to a file, then the tree is unpacked and checked in staging and
     * the report is answered — the archive is never applied here, so a person reads the report before anything is
     * replaced.
     */
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator/restore', handler: async (req, res) => {
      if (!sameOrigin(req, port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      if ((req.method ?? 'POST') !== 'POST') { json(res, 405, { error: 'Use POST' }); return }
      if (!await credential(req).catch(() => true)) { json(res, 403, { code: 'credential-required' }); return }
      if (!canExport()) { json(res, 400, { error: 'This machine cannot restore an archive (no tar)' }); return }
      try {
        await runtime.ready
        clearStaging(runtime.machine.stateDir)
        const target = uploadPath(runtime.machine.stateDir)
        await streamToFile(req, target)
        const bytes = sizeOfFile(target)
        if (bytes === 0) throw new RouteError(400, 'The upload arrived empty')
        const pending = unpack(homeOf(runtime.machine.stateDir), runtime.machine.stateDir, target, bytes)
        // Held until applied: an operator who uploads a second archive is checking it, not queuing a restore.
        runtime.pendingRestore = pending
        json(res, 200, pending.report)
      } catch (error) {
        clearStaging(runtime.machine.stateDir)
        json(res, ...failure(error, internal))
      }
    } }),
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      const method = req.method ?? 'GET'
      // 注入的 hostAuth 万一抛错也按放行处理：拦人的开关坏了，不该顺手把管理 API 一起关掉。
      if (method !== 'GET' && method !== 'HEAD' && !await credential(req).catch(() => true)) {
        json(res, 403, { code: 'credential-required' }); return
      }
      try {
        await runtime.ready
        const route = match(table, method, url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes) }))
      } catch (error) { json(res, ...failure(error, internal)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
