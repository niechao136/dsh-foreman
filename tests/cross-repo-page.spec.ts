// The seam between the two repositories, with no mocking in the middle: a hello built by the published device
// package goes through the hub and comes out as the address the panel draws. The two sides' own tests each hold their
// half of the contract; this one fails if the halves stop meeting (a renamed field, a count where a list was meant).
import { expect, it, vi } from 'vitest'
import { NodeClient } from 'dsh-foreman-node'
import { Hub, memoryChannel } from '../src/foreman/hub.ts'
import { devicesView } from '../src/app/views/devices.ts'

it('a hello built by the device package becomes the panel address with no glue between them', async () => {
  const sent: string[] = []
  const handlers = new Map<string, (event?: unknown) => void>()
  const socket = {
    readyState: 0,
    send: (text: string) => { sent.push(text) },
    close: () => {},
    addEventListener: ((type: string, listener: (event?: unknown) => void) => {
      handlers.set(type, listener)
    }) as never,
  }
  const client = new NodeClient({
    url: 'ws://hub.example', deviceId: 'laptop', token: 'device-registration-token', version: '0.8.0',
    roots: () => [], running: () => [], onFrame: () => {}, connect: () => socket as never,
    page: () => ({ state: 'connected', port: 13100, token: 'ab_-12' }),
  })
  client.start()
  socket.readyState = 1
  handlers.get('open')?.()
  expect(sent).toHaveLength(1)

  const hub = new Hub({ devices: { verify: () => true, get: () => ({ id: 'laptop', name: 'L', labels: [], roots: [], tokenHash: 'h' }),
    seen: vi.fn(), list: () => [] } as never, onFrame: vi.fn() })
  const { a, b } = memoryChannel()
  hub.attach('laptop', a)
  b.send(sent[0]!)
  await vi.waitFor(() => expect(hub.online()).toEqual(['laptop']))

  const view = devicesView({ devices: [{ id: 'laptop', name: 'L', labels: [], roots: [], tokenHash: 'h' }], online: hub.snapshot() })
  expect(view.rows[0]!.page).toEqual({ state: 'connected', url: 'http://127.0.0.1:13100/?token=ab_-12', tokenMissing: false })
  client.stop()
})

it('turns a down tunnel into a reason, never into an address, even though the device still sends port and token', async () => {
  const sent: string[] = []
  const handlers = new Map<string, (event?: unknown) => void>()
  const socket = {
    readyState: 0,
    send: (text: string) => { sent.push(text) },
    close: () => {},
    addEventListener: ((type: string, listener: (event?: unknown) => void) => { handlers.set(type, listener) }) as never,
  }
  const client = new NodeClient({
    url: 'ws://hub.example', deviceId: 'laptop', token: 'device-registration-token', version: '0.8.0',
    roots: () => [], running: () => [], onFrame: () => {}, connect: () => socket as never,
    page: () => ({ state: 'failed', port: 13100, token: 'ab_-12' }),
  })
  client.start()
  socket.readyState = 1
  handlers.get('open')?.()

  const hub = new Hub({ devices: { verify: () => true, get: () => ({ id: 'laptop', name: 'L', labels: [], roots: [], tokenHash: 'h' }),
    seen: vi.fn(), list: () => [] } as never, onFrame: vi.fn() })
  const { a, b } = memoryChannel()
  hub.attach('laptop', a)
  b.send(sent[0]!)
  await vi.waitFor(() => expect(hub.online()).toEqual(['laptop']))

  const view = devicesView({ devices: [{ id: 'laptop', name: 'L', labels: [], roots: [], tokenHash: 'h' }], online: hub.snapshot() })
  expect(view.rows[0]!.page).toEqual({ state: 'failed', tokenMissing: false })
  client.stop()
})
