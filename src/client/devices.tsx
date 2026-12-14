/** Devices settings group: which machines may take work, whether each is online, and what it is running. */
import { Fragment, useState } from 'react'
import type { DevicePage, DeviceRow } from '../app/views/devices.ts'
import { usePoll } from './api.ts'
import { Button, Dot, Icon, Input } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText, type T } from './text.ts'
import { Field, FieldGrid } from './settings-kit.tsx'
import { Card, Empty, ErrorLine, Hint, KeyValues, ListSection, PageHead, Section, StatCard, When } from './widgets.tsx'

/**
 * 把一段文本放进剪贴板，并告诉人已经复制了。
 *
 * 令牌只显示一次，靠手选容易漏掉一个字符；`navigator.clipboard` 在非安全上下文里是 undefined，
 * 所以失败时要如实说，而不是静默无声。
 */
async function copyText(text: string, notify: (message: string) => void, done: string, failed: string) {
  try {
    if (!navigator.clipboard) throw new Error('clipboard unavailable')
    await navigator.clipboard.writeText(text)
    notify(done)
  } catch { notify(failed) }
}

/** The device list, the registration form, and the two token actions. */
export function DevicesSettings() {
  const { t, call, notify } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET devices'), [])
  const [rotated, setRotated] = useState<{ id: string; token: string }>()
  const [editing, setEditing] = useState<DeviceRow>()
  const revoke = async (id: string) => { await call('POST devices/:id/revoke', { id }); await reload() }
  const rotate = async (id: string) => { setRotated({ id, token: (await call('POST devices/:id/rotate', { id })).token }); await reload() }
  const remove = async (id: string) => { await call('DELETE devices/:id', { id }); await reload() }
  return <>
    <PageHead back={false} title={t('settingsGroup.devices')} hint={t('devicesIntro')} />
    {data && <div className="dt-stats">
      <StatCard label={t('devicesTotal')} value={String(data.totals.devices)} />
      <StatCard label={t('devicesOnline')} value={String(data.totals.online)} tone={data.totals.online ? 'success' : 'info'} />
      <StatCard label={t('devicesRunning')} value={String(data.totals.running)} />
    </div>}
    <AddDevice onAdded={() => { void reload() }} />
    <Section title={t('devicesList')}>
      <ListSection loading={!data} error={error ? errorText(error) : undefined} onRetry={() => { void reload() }}
        emptyTitle={t('devicesEmpty')} emptyHint={t('devicesEmptyHint')}>
        {data?.rows.length ? <ul className="dt-list" data-devices>{data.rows.map(row => <DeviceLine key={row.id} row={row}
          onRevoke={() => revoke(row.id)} onRotate={() => rotate(row.id)} onEdit={() => setEditing(row)}
          onDelete={() => remove(row.id)} />)}</ul> : undefined}
      </ListSection>
    </Section>
    {editing && <EditDevice row={editing} onClose={() => setEditing(undefined)} onSaved={() => { void reload() }} />}
    {/* 新令牌只在这里显示一次：库里只有哈希，页面刷新后拿不回来。 */}
    {rotated && <Card title={t('devicesRotated')} tone="warn">
      <Hint>{t('devicesRotatedHint')}</Hint>
      <div className="dt-token-line">
        <code className="dt-mono" data-device-token>{rotated.token}</code>
        <Button variant="outline" size="sm" icon={<Icon name="copy" />} data-copy-token
          onClick={() => { void copyText(rotated.token, notify, t('copied'), t('copyFailed')) }}>{t('copyToken')}</Button>
      </div>
    </Card>}
    {error && data && <ErrorLine error={errorText(error)} title={t('loadFailed')} onRetry={() => { void reload() }} />}
  </>
}

/** One device: name, online dot, load, project names, last seen, and the actions an operator needs. */
function DeviceLine({ row, onRevoke, onRotate, onEdit, onDelete }: {
  row: DeviceRow; onRevoke: () => Promise<void>; onRotate: () => Promise<void>
  onEdit: () => void; onDelete: () => Promise<void>
}) {
  const { t, notify } = usePanel()
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const tone = row.revoked ? 'idle' : row.online ? 'done' : 'warning'
  return <li className="dt-row" data-device={row.id} data-revoked={row.revoked ? 'true' : undefined}>
    <div className="dt-row-main">
      <div className="dt-row-title">
        <Dot state={tone} />
        {row.name}
        <span className="dt-mono">{row.id}</span>
        {row.revoked && <span className="dt-tag">{t('deviceRevoked')}</span>}
        {row.online && <span className="dt-tag" data-tone="success">{t('deviceOnline')}</span>}
      </div>
      <div className="dt-row-meta">
        <span>{t('deviceRunning', { count: String(row.running) })}</span>
        {row.projects.length > 0 && <span>{row.projects.join(t('listSeparator'))}</span>}
        {row.labels.length > 0 && <span>{row.labels.join(t('listSeparator'))}</span>}
        {row.lastSeenAt && <span>{t('deviceLastSeen')} <When at={row.lastSeenAt} /></span>}
      </div>
      {row.page !== undefined && <div className="dt-row-meta" data-device-page={row.page.state}>
        {row.page.url === undefined
          ? <span>{pageReason(row.page, t)}</span>
          : <>
            <span>{t('devicePage')}</span>
            <a className="dt-mono" href={row.page.url} target="_blank" rel="noreferrer">{row.page.url}</a>
            <Button variant="outline" size="sm" icon={<Icon name="copy" />} data-copy-page
              onClick={() => { void copyText(row.page!.url!, notify, t('copied'), t('copyFailed')) }}>{t('copyPageAddress')}</Button>
          </>}
      </div>}
    </div>
    <div className="dt-row-actions">
      {/* Editing the projects is what makes a device able to take work; it is offered whether or not it is revoked. */}
      <Button variant="ghost" size="sm" onClick={onEdit}>{t('deviceEdit')}</Button>
      {!row.revoked && (confirming
        ? <><Button variant="danger" size="sm" onClick={() => { setConfirming(false); void onRevoke() }}>{t('deviceRevokeConfirm')}</Button>
          <Button size="sm" onClick={() => setConfirming(false)}>{t('cancel')}</Button></>
        : <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>{t('deviceRevoke')}</Button>)}
      {!row.revoked && <Button variant="ghost" size="sm" onClick={() => { void onRotate() }}>{t('deviceRotate')}</Button>}
      {/* Deleting loses the record; revoking keeps it. Confirmed separately so the two are never confused. */}
      {deleting
        ? <><Button variant="danger" size="sm" onClick={() => { setDeleting(false); void onDelete() }}>{t('deviceDeleteConfirm')}</Button>
          <Button size="sm" onClick={() => setDeleting(false)}>{t('cancel')}</Button></>
        : <Button variant="ghost" size="sm" onClick={() => setDeleting(true)}>{t('deviceDelete')}</Button>}
    </div>
  </li>
}

/**
 * Why a device's page has no address: not published, tunnel not up, or nothing to put in the address.
 *
 * The hub decides which of the three it is (see `DevicePage`); the panel only finds the words for it.
 */
function pageReason(page: DevicePage, t: T): string {
  if (page.state === 'off') return t('devicePageOff')
  if (page.tokenMissing) return t('devicePageNoToken')
  // The tunnel is up but there is no address anyway: the device never told the hub which port to dial. Rare, and
  // saying "the tunnel is not up" here would send someone to check the wrong machine.
  if (page.state === 'connected') return t('devicePageNoPort')
  return t('devicePageTunnel')
}

/** One row being filled in: the project's logical name and the path it maps to on that machine. */
interface RootDraft { project: string; path: string }

/**
 * Registering a machine, in place.
 *
 * The three values the machine needs are shown together and once: the hub keeps only a token hash, so a token that
 * leaves this card is gone. That is why the card is not dismissible: closing it is losing the token, and the page
 * says so instead of letting someone find out at the device.
 */
function AddDevice({ onAdded }: { onAdded: () => void }) {
  const { t, call, notify } = usePanel()
  // The hub's own port, so the card names an address that is actually listening; 0 means the hub is off.
  const { data: state } = usePoll(() => call('GET state'), [])
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [roots, setRoots] = useState<RootDraft[]>([])
  const [minted, setMinted] = useState<{ id: string; token: string }>()
  const [refusal, setRefusal] = useState<string>()
  const [busy, setBusy] = useState(false)
  const register = async () => {
    setBusy(true); setRefusal(undefined)
    try {
      const result = await call('POST devices', { body: { id: id.trim(), name: name.trim(), labels: [],
        roots: roots.map(root => ({ project: root.project.trim(), path: root.path.trim() })) } })
      setMinted({ id: result.id, token: result.token })
      setId(''); setName(''); setRoots([])
      onAdded()
    } catch (error) { setRefusal(errorText(error)) } finally { setBusy(false) }
  }
  const edit = (index: number, patch: Partial<RootDraft>) => {
    setRoots(current => current.map((root, at) => at === index ? { ...root, ...patch } : root))
  }
  const hubPort = state?.setup.machine.hubPort ?? 0
  return <>
    <Card title={t('devicesAdd')} hint={t('devicesAddHint')}>
      <FieldGrid>
        <Field label={t('devicesAddId')} required>
          <Input value={id} onChange={event => setId(event.target.value)} placeholder="laptop" />
        </Field>
        <Field label={t('devicesAddName')} required>
          <Input value={name} onChange={event => setName(event.target.value)} />
        </Field>
      </FieldGrid>
      {roots.length > 0 && <FieldGrid>
        {roots.map((root, index) => <Fragment key={index}>
          <Field label={index === 0 ? t('devicesAddProject') : `${t('devicesAddProject')} ${index + 1}`}>
            <Input value={root.project} onChange={event => edit(index, { project: event.target.value })} placeholder="shop" />
          </Field>
          <Field label={index === 0 ? t('devicesAddPath') : `${t('devicesAddPath')} ${index + 1}`}>
            <Input value={root.path} onChange={event => edit(index, { path: event.target.value })} placeholder="F:\\dsh\\shop" />
          </Field>
        </Fragment>)}
      </FieldGrid>}
      <div className="dt-form-actions">
        <Button size="sm" onClick={() => setRoots(current => [...current, { project: '', path: '' }])}>{t('devicesAddRoot')}</Button>
        <Button size="sm" variant="primary" busy={busy} disabled={id.trim() === '' || name.trim() === ''}
          onClick={() => { void register() }}>{t('devicesAddSubmit')}</Button>
      </div>
      {refusal !== undefined && <ErrorLine error={refusal} title={t('loadFailed')} />}
    </Card>
    {/* 令牌只在这里出现一次：库里只有哈希，刷新就没了。 */}
    {minted && <Card title={t('devicesAddMinted')} tone="warn">
      <Hint>{t('devicesAddMintedHint')}</Hint>
      <KeyValues rows={mintedRows(minted, hubPort)} />
      <div className="dt-token-line">
        <code className="dt-mono" data-device-token>{minted.token}</code>
        <Button variant="outline" size="sm" icon={<Icon name="copy" />} data-copy-token
          onClick={() => { void copyText(minted.token, notify, t('copied'), t('copyFailed')) }}>{t('copyToken')}</Button>
        {/* 整段配置一起复制：新增设备时要填 url / deviceId / token 三个值，逐格选很容易贴错行。 */}
        <Button variant="outline" size="sm" icon={<Icon name="copy" />} data-copy-config
          onClick={() => { void copyText(mintedConfig(minted, hubPort), notify, t('copied'), t('copyFailed')) }}>{t('copyDeviceConfig')}</Button>
      </div>
    </Card>}
  </>
}

/**
 * The rows a device needs, with the hub's real port.
 *
 * A hub with `hubPort: 0` has its listener switched off, so no address a card could print would work; saying so is
 * more use than a plausible-looking port that nothing listens on.
 */
function mintedRows(minted: { id: string; token: string }, hubPort: number): [string, string][] {
  return [
    ['url', hubPort > 0 ? `ws://127.0.0.1:${hubPort}` : 'the hub is off: set hubPort in the plugin configuration'],
    ['deviceId', minted.id],
    ['token', minted.token],
  ]
}
/** The same three values as one block, for pasting into a device's configuration in one go. */
function mintedConfig(minted: { id: string; token: string }, hubPort: number): string {
  return mintedRows(minted, hubPort).map(([key, value]) => `${key}: ${value}`).join('\n')
}

/**
 * Editing what a device offers: its display name, its labels, and the projects it can work on.
 *
 * The id and the token are not editable here on purpose. The id is what the device's own configuration already says,
 * and changing it would need the machine in front of you; a token is rotated deliberately, because the machine must
 * be given the new one before it can connect again.
 */
function EditDevice({ row, onClose, onSaved }: { row: DeviceRow; onClose: () => void; onSaved: () => void }) {
  const { t, call } = usePanel()
  const [name, setName] = useState(row.name)
  const [labels, setLabels] = useState(row.labels.join(', '))
  const [roots, setRoots] = useState<RootDraft[]>(row.projects.map(project => ({ project, path: '' })))
  const [refusal, setRefusal] = useState<string>()
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true); setRefusal(undefined)
    try {
      // A path is sent only when one was typed. A project carried over from `row.projects` never had one to show —
      // the panel does not receive device paths — so an empty box means "keep what is stored", not "clear it".
      // Sending `[]` here once wiped a device's roots on every save and left it unable to reconnect.
      await call('PUT devices/:id', { id: row.id, body: { name: name.trim(), labels: labels.split(',').map(label => label.trim()).filter(Boolean),
        roots: roots.filter(root => root.project.trim()).map(root => ({ project: root.project.trim(),
          ...root.path.trim() === '' ? {} : { path: root.path.trim() } })) } })
      onSaved(); onClose()
    } catch (error) { setRefusal(errorText(error)) } finally { setBusy(false) }
  }
  const edit = (index: number, patch: Partial<RootDraft>) =>
    setRoots(current => current.map((root, at) => at === index ? { ...root, ...patch } : root))
  return <Card title={`${t('deviceEdit')} · ${row.id}`} hint={t('deviceEditHint')}>
    <FieldGrid>
      <Field label={t('devicesAddName')}><Input value={name} onChange={event => setName(event.target.value)} /></Field>
      <Field label={t('deviceLabels')} note={t('deviceLabelsHint')}>
        <Input value={labels} onChange={event => setLabels(event.target.value)} placeholder="intranet, office" />
      </Field>
    </FieldGrid>
    <FieldGrid>
      {roots.map((root, index) => <Fragment key={index}>
        {/* Every row is numbered, including the first: two unlabelled "project" boxes are indistinguishable to a
            screen reader, and a test cannot address the second one. */}
        <Field label={`${t('devicesAddProject')} ${index + 1}`}>
          <Input value={root.project} onChange={event => edit(index, { project: event.target.value })} />
        </Field>
        <Field label={`${t('devicesAddPath')} ${index + 1}`} note={root.path === '' ? t('devicePathKeep') : undefined}>
          <Input value={root.path} onChange={event => edit(index, { path: event.target.value })} placeholder={t('devicePathKeep')} />
        </Field>
      </Fragment>)}
    </FieldGrid>
    <div className="dt-form-actions">
      <Button size="sm" onClick={() => setRoots(current => [...current, { project: '', path: '' }])} data-edit-root="1">
        {t('devicesAddRoot')}</Button>
      <Button size="sm" variant="primary" busy={busy} onClick={() => { void save() }}>{t('save')}</Button>
      <Button size="sm" onClick={onClose}>{t('cancel')}</Button>
    </div>
    {refusal !== undefined && <ErrorLine error={refusal} title={t('loadFailed')} />}
  </Card>
}
