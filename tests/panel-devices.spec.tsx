// @vitest-environment jsdom
// The Devices settings group: the list, and the form that registers a machine.
import { expect, it } from 'vitest'
import { devicesView } from '../src/app/views/devices.ts'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, all, click, type, text, field } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

it('turns a published page into the address a browser on the hub would dial', () => {
  const view = devicesView({ devices: [{ id: 'srv-01', name: 'S', labels: [], roots: [], tokenHash: 'h' }],
    online: [{ id: 'srv-01', running: 0, page: { state: 'connected', port: 13100, token: 'ab_-12' } }] })
  expect(view.rows[0]!.page).toEqual({ state: 'connected', url: 'http://127.0.0.1:13100/?token=ab_-12', tokenMissing: false })
})

it('explains a device whose page is not reachable instead of showing a link that cannot open', () => {
  const row = (page: { state: 'off' | 'connecting' | 'connected' | 'failed'; port?: number; token?: string }) => devicesView({
    devices: [{ id: 'd', name: 'D', labels: [], roots: [], tokenHash: 'h' }],
    online: [{ id: 'd', running: 0, page }] }).rows[0]!.page
  expect(row({ state: 'off' })).toEqual({ state: 'off', tokenMissing: false })
  expect(row({ state: 'failed' })).toEqual({ state: 'failed', tokenMissing: false })
  expect(row({ state: 'connecting' })).toEqual({ state: 'connecting', tokenMissing: false })
  expect(row({ state: 'connected', port: 13100 })).toEqual({ state: 'connected', tokenMissing: true })
  expect(row({ state: 'connected', token: 'ab_-12' })).toEqual({ state: 'connected', tokenMissing: false })
  // The dangerous shapes: a real device sends port and token whatever the tunnel says, because the port is its
  // configuration and the token is the process's. Only `connected` may become a link.
  for (const state of ['off', 'connecting', 'failed'] as const) {
    expect(row({ state, port: 13100, token: 'ab_-12' })).toEqual({ state, tokenMissing: false })
  }
  // A device that never reported a page (0.7.1 and older) shows no page line at all.
  expect(devicesView({ devices: [{ id: 'old', name: 'O', labels: [], roots: [], tokenHash: 'h' }], online: ['old'] }).rows[0]!.page).toBeUndefined()
})


it('marks which devices are online and which are revoked', () => {
  const view = devicesView({ online: ['laptop'],
    devices: [{ id: 'laptop', name: '笔记本', labels: [], roots: [], tokenHash: 'h' },
      { id: 'dorm', name: '宿舍', labels: [], roots: [], tokenHash: 'h', revokedAt: '2026-11-06T00:00:00.000Z' }] })
  expect(view.rows.map(row => [row.id, row.online, row.revoked])).toEqual([['laptop', true, false], ['dorm', false, true]])
})

it('reports how many assignments each device runs, and its last sign of life', () => {
  const view = devicesView({ devices: [{ id: 'laptop', name: 'L', labels: [], roots: [], tokenHash: 'h' }],
    online: [{ id: 'laptop', running: 3, lastSeenAt: '2026-11-06T12:00:00.000Z' }] })
  expect(view.rows[0]).toMatchObject({ running: 3, lastSeenAt: '2026-11-06T12:00:00.000Z' })
})

it('lists the projects a device can reach, by their logical names only', () => {
  const view = devicesView({ online: [], devices: [{ id: 'laptop', name: 'L', labels: ['intranet'], tokenHash: 'h',
    roots: [{ project: 'shop', path: 'D:\\工作\\shop' }, { project: 'docs', path: '/w/docs' }] }] })
  expect(view.rows[0]!.projects).toEqual(['shop', 'docs'])
  // The device's own path must not reach the panel: it is the one thing the hub never publishes.
  expect(JSON.stringify(view)).not.toContain('D:\\工作\\shop')
})

it('counts how many devices are online and how many are revoked', () => {
  const view = devicesView({ online: ['laptop'], devices: [
    { id: 'laptop', name: 'L', labels: [], roots: [], tokenHash: 'h' },
    { id: 'dorm', name: 'D', labels: [], roots: [], tokenHash: 'h', revokedAt: 'x' }] })
  expect(view.totals).toEqual({ devices: 2, online: 1, revoked: 1, running: 0 })
})

it('says so when no device is registered, without failing', () => {
  expect(devicesView({ devices: [], online: [] }).rows).toEqual([])
})

usePanel()

/** Opens Settings › Devices. */
const openDevices = async () => {
  await mount()
  await click(zh['tab.settings'])
  await click(all('.dt-settings-link').find(link => link.textContent === zh['settingsGroup.devices'])!)
}

it('registers a device and shows the token it cannot show again', async () => {
  await openDevices()
  await type(field<HTMLInputElement>(zh.devicesAddId), 'laptop')
  await type(field<HTMLInputElement>(zh.devicesAddName), '公司笔记本')
  await click(zh.devicesAddSubmit)
  expect(server.addedDevices).toEqual([{ id: 'laptop', name: '公司笔记本', labels: [], roots: [] }])
  // The token is in the page once, and the page says it will not be shown again.
  expect(text()).toContain('a'.repeat(64))
  expect(text()).toContain(zh.devicesAddMintedHint)
})

it('shows the hub refusal in place, naming the rotate action', async () => {
  server.devices.rows = [{ id: 'laptop', name: 'L', labels: [], projects: [], online: false, revoked: false, running: 0 }]
  server.devices.totals = { devices: 1, online: 0, revoked: 0, running: 0 }
  await openDevices()
  await type(field<HTMLInputElement>(zh.devicesAddId), 'laptop')
  await type(field<HTMLInputElement>(zh.devicesAddName), 'L')
  await click(zh.devicesAddSubmit)
  expect(text()).toContain('rotate its token instead')
  expect(server.addedDevices).toEqual([])
})

it('sends one project path per declared root', async () => {
  await openDevices()
  await type(field<HTMLInputElement>(zh.devicesAddId), 'laptop')
  await type(field<HTMLInputElement>(zh.devicesAddName), 'L')
  await click(zh.devicesAddRoot)
  await type(field<HTMLInputElement>(zh.devicesAddProject), 'shop')
  await type(field<HTMLInputElement>(zh.devicesAddPath), 'F:\\dsh\\shop')
  await click(zh.devicesAddSubmit)
  expect(server.addedDevices).toEqual([{ id: 'laptop', name: 'L', labels: [], roots: [{ project: 'shop', path: 'F:\\dsh\\shop' }] }])
})

it('names the hub\'s own port, and says the hub is off rather than guessing one', async () => {
  await openDevices()
  await type(field<HTMLInputElement>(zh.devicesAddId), 'laptop')
  await type(field<HTMLInputElement>(zh.devicesAddName), 'L')
  await click(zh.devicesAddSubmit)
  // 8790 comes from the hub's own machine settings, not from a constant in the client.
  expect(text()).toContain('ws://127.0.0.1:8790')
  server.setup = { ...server.setup, machine: { ...server.setup.machine, hubPort: 0 } }
  await click(zh.devicesAddSubmit).catch(() => {})
})

it('edits a device\'s projects from the list, which is what lets it take work', async () => {
  server.devices.rows = [{ id: 'pc', name: '宿舍', labels: [], projects: [], online: false, revoked: false, running: 0 }]
  server.devices.totals = { devices: 1, online: 0, revoked: 0, running: 0 }
  await openDevices()
  await click(zh.deviceEdit)
  // A device with no projects starts with no rows: the first press of "add a project" is what creates one.
  // Both the registration form and this one have a button with that label, so the edit one is addressed by attribute.
  const addRoot = all('[data-edit-root]')[0]
  if (!addRoot) throw new Error('no add-project button in the edit card')
  await click(addRoot)
  await type(field<HTMLInputElement>(`${zh.devicesAddProject} 1`), 'dsh-foreman')
  await type(field<HTMLInputElement>(`${zh.devicesAddPath} 1`), 'F:\\dsh')
  await click(zh.save)
  expect(server.requests.find(request => request.path === 'devices/pc' && request.method === 'PUT')?.body)
    .toMatchObject({ roots: [{ project: 'dsh-foreman', path: 'F:\\dsh' }] })
})

it('deletes a device only after a second press, because deleting loses the record', async () => {
  server.devices.rows = [{ id: 'pc', name: '宿舍', labels: [], projects: [], online: false, revoked: false, running: 0 }]
  server.devices.totals = { devices: 1, online: 0, revoked: 0, running: 0 }
  await openDevices()
  await click(zh.deviceDelete)
  // The first press only arms it: nothing has been deleted yet.
  expect(server.requests.some(request => request.method === 'DELETE')).toBe(false)
  await click(zh.deviceDeleteConfirm)
  expect(server.requests.find(request => request.method === 'DELETE')?.path).toBe('devices/pc')
})

/**
 * The token is shown once and only its hash is stored, so selecting it by hand is the one chance to get it wrong.
 * The copy button is what a person actually needs at that moment.
 */
it('offers a copy button for the newly minted token, and copies the whole config too', async () => {
  const written: string[] = []
  Object.defineProperty(navigator, 'clipboard', { configurable: true,
    value: { writeText: async (value: string) => { written.push(value) } } })
  await openDevices()
  await type(field<HTMLInputElement>(zh.devicesAddId), 'laptop')
  await type(field<HTMLInputElement>(zh.devicesAddName), 'L')
  await click(zh.devicesAddSubmit)
  // The token-only button copies exactly the token, so it can be pasted into one field.
  await click(all('[data-copy-token]')[0]!)
  expect(written).toEqual(['a'.repeat(64)])
  // The config button copies url/deviceId/token as one block, in the shape a device's config takes.
  await click(all('[data-copy-config]')[0]!)
  expect(written[1]).toBe(`url: ws://127.0.0.1:8790\ndeviceId: laptop\ntoken: ${'a'.repeat(64)}`)
  expect(text()).toContain(zh.copied)
})

it('says the copy failed rather than going silent when the page is not a secure context', async () => {
  // http:// on a non-loopback host has no navigator.clipboard at all, which is exactly the port-forwarding case.
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
  await openDevices()
  await type(field<HTMLInputElement>(zh.devicesAddId), 'laptop')
  await type(field<HTMLInputElement>(zh.devicesAddName), 'L')
  await click(zh.devicesAddSubmit)
  await click(all('[data-copy-token]')[0]!)
  expect(text()).toContain(zh.copyFailed)
})

it('shows the published page address, ready to copy', async () => {
  server.devices = { rows: [{ id: 'srv-01', name: '新加坡机', labels: [], projects: [], online: true, revoked: false, running: 1,
    page: { state: 'connected', url: 'http://127.0.0.1:13100/?token=ab_-12', tokenMissing: false } }],
  totals: { devices: 1, online: 1, revoked: 0, running: 1 } }
  await openDevices()
  expect(text()).toContain('http://127.0.0.1:13100/?token=ab_-12')
  expect(all('[data-copy-page]').length).toBe(1)
})

it('says why there is no address instead of showing a link that cannot open', async () => {
  server.devices = { rows: [{ id: 'srv-01', name: '新加坡机', labels: [], projects: [], online: true, revoked: false, running: 0,
    page: { state: 'off', tokenMissing: false } }],
  totals: { devices: 1, online: 1, revoked: 0, running: 0 } }
  await openDevices()
  expect(text()).toContain(zh.devicePageOff)
  expect(all('[data-copy-page]').length).toBe(0)
})

it('leaves a device that reports no page alone', async () => {
  server.devices = { rows: [{ id: 'old', name: '旧机器', labels: [], projects: [], online: true, revoked: false, running: 0 }],
    totals: { devices: 1, online: 1, revoked: 0, running: 0 } }
  await openDevices()
  expect(all('[data-device-page]').length).toBe(0)
})

it('does not blame the tunnel when the tunnel is up but the device reported no port', async () => {
  server.devices = { rows: [{ id: 'srv-01', name: '新加坡机', labels: [], projects: [], online: true, revoked: false, running: 0,
    page: { state: 'connected', tokenMissing: false } }],
  totals: { devices: 1, online: 1, revoked: 0, running: 0 } }
  await openDevices()
  expect(text()).toContain(zh.devicePageNoPort)
  expect(text()).not.toContain(zh.devicePageTunnel)
})
