/**
 * The devices view: what the panel shows about the machines that may take work.
 *
 * A pure function, so the shape the client renders is testable without an HTTP server or a DOM. It deliberately
 * publishes **no device path**: the hub learned those paths to route work, and putting them on a page shared over a
 * tunnel would hand anyone who can open the panel a map of every laptop's disk. Project names are enough to tell
 * which device can take which job.
 */
import type { DeviceRecord } from '../../foreman/devices.ts'
import type { PageAccess } from '../../foreman/protocol.ts'
import type { Online } from '../../foreman/selector.ts'

/** One row of the device list. */
export interface DeviceRow {
  id: string
  name: string
  labels: string[]
  /** Project names this device declared; never its paths. */
  projects: string[]
  online: boolean
  revoked: boolean
  running: number
  lastSeenAt?: string
  /** The address a browser on the hub would dial for this device's own page; absent when there is nothing to open. */
  page?: DevicePage
}

/**
 * One "page" line on the panel: the published address, or why there is none.
 *
 * `url` is built here rather than carried in from the wire: the device reports a port and a token, so the hub never
 * has to trust a string as a link. `tokenMissing` separates "the tunnel is down" from "the page is up but this build
 * has no way in" — the second is a fault a person can act on, and it would be lost if both were just "no url".
 */
export interface DevicePage {
  state: PageAccess['state']
  url?: string
  tokenMissing: boolean
}

export interface DevicesView {
  rows: DeviceRow[]
  totals: { devices: number; online: number; revoked: number; running: number }
}

/**
 * Builds the device list.
 *
 * `devices` is what the registry holds — revoked ones included, because an operator needs to see what was removed
 * and when. `online` accepts either the hub's bare ids or its richer snapshot; a bare id means "connected, load
 * unknown", which is what a hub that has not yet heard a heartbeat can honestly say.
 */
export function devicesView(input: { devices: readonly DeviceRecord[]; online: readonly (string | Online)[] }): DevicesView {
  const connected = new Map<string, Online>()
  for (const entry of input.online) {
    if (typeof entry === 'string') connected.set(entry, { id: entry, running: 0 })
    else connected.set(entry.id, entry)
  }
  const rows = input.devices.map(device => {
    const session = connected.get(device.id)
    return {
      id: device.id,
      name: device.name,
      labels: [...device.labels],
      projects: device.roots.map(root => root.project),
      online: session !== undefined && device.revokedAt === undefined,
      revoked: device.revokedAt !== undefined,
      running: session?.running ?? 0,
      ...(session?.page === undefined ? {} : { page: pageOf(session.page) }),
      ...(session?.lastSeenAt ?? device.lastSeenAt) === undefined
        ? {} : { lastSeenAt: session?.lastSeenAt ?? device.lastSeenAt },
    }
  })
  return {
    rows,
    totals: { devices: rows.length, online: rows.filter(row => row.online).length,
      revoked: rows.filter(row => row.revoked).length, running: rows.reduce((sum, row) => sum + row.running, 0) },
  }
}

/**
 * Reads one published page into the shape the panel draws.
 *
 * The device sends the port and the token whatever its tunnel says — the port is its configuration and the token is
 * the process's — so only `state` decides whether there is an address. Handing out the rest during an outage would
 * put a link and a copy button in front of a port nothing answers on, which is exactly the dead end this feature
 * exists to remove.
 */
function pageOf(page: PageAccess): DevicePage {
  const url = page.state !== 'connected' || page.port === undefined || page.token === undefined
    ? undefined : `http://127.0.0.1:${page.port}/?token=${page.token}`
  // Only a page the tunnel says is up can be missing its token: a device that publishes nothing has none by design,
  // and a tunnel that failed says so itself — blaming a token there would point at the wrong machine.
  const tokenMissing = url === undefined && page.token === undefined && page.state === 'connected'
  return { state: page.state, ...(url === undefined ? {} : { url }), tokenMissing }
}
