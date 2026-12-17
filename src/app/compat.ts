/**
 * Calls into DSH services whose names or shapes moved between 0.2 and 0.3.
 *
 * The hub has to run on both: profiles pin DSH independently of this plugin, and a plugin update should not be the
 * thing that makes a 0.2 host stop working. Everything here is feature-detected at call time rather than typed
 * against one release, so the same built code serves either side.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/** The deployment's model catalog, and what logs into models when none has been chosen yet. */
export async function modelCatalogOf(ctx: Context): Promise<ModelCatalog> {
  const holder = ctx as unknown as {
    get(name: string): unknown
  }
  // `get` rather than property access: neither service is in this plugin's required inject list, and a list that named
  // the 0.3-only service would stop the whole plugin from activating on 0.2.
  const modelController = holder.get('modelController') as { catalog(): Promise<ModelCatalog> } | undefined
  if (modelController !== undefined) return modelController.catalog()
  const sessionController = holder.get('sessionController') as { modelCatalog(): Promise<ModelCatalog> } | undefined
  // 0.3 exposes the catalog through the settings controller's models namespace; 0.2 kept it on the session controller.
  if (sessionController !== undefined) return sessionController.modelCatalog()
  throw new Error('This DSH build exposes no model catalog (neither modelController.catalog nor sessionController.modelCatalog)')
}

/** What the Session controller can do for us; the two releases agree on the data and differ on the call. */
interface TranscriptSource {
  inspect?(sessionId: SessionId, signal?: AbortSignal): Promise<{ events: readonly SessionEvent[] }>
  events?(request: { address: { kind: 'session'; sessionId: SessionId }; beforeSeq?: number }, signal: AbortSignal):
    Promise<{ records: readonly SessionEvent[]; hasMore: boolean }>
}

/**
 * One Session's events, oldest first, without resuming an Agent.
 *
 * 0.3 removed `inspect()` and serves history in message-aligned pages through `events()`; paging backwards and
 * prepending gives the same sequence 0.2's `inspect()` returned. Both sides read the same log — this is a view, not a
 * copy — so a ticket transcript looks the same whichever host it is read from.
 */
export async function sessionEventsOf(ctx: Context, sessionId: SessionId): Promise<readonly SessionEvent[]> {
  const controller = (ctx as unknown as { get(name: string): unknown }).get('sessionController') as TranscriptSource | undefined
  if (controller === undefined) throw new Error('This DSH build exposes no session controller')
  const signal = AbortSignal.timeout(60_000)
  if (typeof controller.inspect === 'function') return (await controller.inspect(sessionId, signal)).events
  if (typeof controller.events !== 'function') throw new Error('This DSH build can neither inspect nor page a Session transcript')
  const pages: SessionEvent[][] = []
  let beforeSeq: number | undefined
  // A guard on the loop, not a limit on history: a page that claims more without moving its cursor would spin here.
  for (let round = 0; round < 1000; round++) {
    const page = await controller.events({ address: { kind: 'session', sessionId }, ...(beforeSeq === undefined ? {} : { beforeSeq }) }, signal)
    pages.unshift([...page.records])
    if (!page.hasMore) break
    const earliest = page.records[0]?.seq
    if (typeof earliest !== 'number' || earliest === beforeSeq) break
    beforeSeq = earliest
  }
  return pages.flat()
}
