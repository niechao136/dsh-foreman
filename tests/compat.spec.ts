import { expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { modelCatalogOf, sessionEventsOf } from '../src/app/compat.ts'

const ctxWith = (value: Record<string, unknown>) => ({ get: (name: string) => value[name] }) as unknown as Context

it('takes the model catalog from whichever DSH release holds it', async () => {
  const catalog = { providers: [], models: [], groups: [] } as never
  expect(await modelCatalogOf(ctxWith({ modelController: { catalog: async () => catalog } }))).toBe(catalog)
  expect(await modelCatalogOf(ctxWith({ sessionController: { modelCatalog: async () => catalog } }))).toBe(catalog)
  await expect(modelCatalogOf(ctxWith({}))).rejects.toThrow(/no model catalog/)
})

it('reads a transcript through inspect on 0.2 and through backwards pages on 0.3, oldest first', async () => {
  const first = { seq: 1, type: 'user/message', data: { text: 'one' } } as never
  const second = { seq: 2, type: 'assistant/message', data: { text: 'two' } } as never
  const third = { seq: 3, type: 'user/message', data: { text: 'three' } } as never

  const old = await sessionEventsOf(ctxWith({ sessionController: { inspect: async () => ({ events: [first, second, third] }) } }), 's' as never)
  expect(old).toEqual([first, second, third])

  // 0.3 pages backwards: the first call returns the newest page, the second the older one; the helper must reorder.
  const calls: Array<number | undefined> = []
  const fresh = await sessionEventsOf(ctxWith({ sessionController: { events: async (request: { beforeSeq?: number }) => {
    calls.push(request.beforeSeq)
    return request.beforeSeq === undefined
      ? { records: [second, third], hasMore: true }
      : { records: [first], hasMore: false }
  } } }), 's' as never)
  expect(fresh).toEqual([first, second, third])
  expect(calls).toEqual([undefined, 2])
})
