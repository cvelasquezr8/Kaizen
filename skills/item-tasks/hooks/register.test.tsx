import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { ICON_CHECK, ICON_DIVIDER, ICON_MEMORY, ICON_TABLE, ICON_X } from './icons'

const ROOT = '/items'
const NOW = 1_000_000
const DIR = `${ROOT}/101 - Sample Item`

const STATUS = [
  '# Status',
  '',
  '| Task | State | Validator | Detail | Updated |',
  '|---|---|---|---|---|',
  '| A backup | done | v | d | u |',
  '| B parser | in progress (half way) | v | d | u |',
  '| C ask | question | v | d | u |',
  '| D live | blocked (paused) | v | d | u |',
  '| E next | pending | v | d | u |',
  '| F old | dropped (replaced) | v | d | u |',
  '',
].join('\r\n')

const AUDIT = [
  '| Task | State | Validator |',
  '|---|---|---|',
  '| Squash | done | v |',
  '| Publish | pending | v |',
  '',
].join('\n')

// A host reading: total and free bytes, the idle and the total processor time, then the probe's own time.
const probe = (idle: number, ticks: number, at: number) => `33972215808 19327352832 ${idle} ${ticks} ${at}\n`
// What a probe prints when it runs at `at`.
const printing = (idle: number, ticks: number) => (at: number) => probe(idle, ticks, at)

type Setup = {
  files?: Record<string, string>
  items?: string[]
  title?: string
  // The root saved by the command: ROOT when left out, none when null.
  root?: string | null
  // Where the item folders sit on the fake disk: ROOT when left out.
  listAt?: string
  isNameTaken?: boolean
  isListBroken?: boolean
  isSaveBroken?: boolean
  isCloseBroken?: boolean
  readFail?: string
  // The operating system the engine reports; none when left out.
  platform?: 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'
}

const BAND = {
  plugin: 'item-tasks',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const PANE = {
  plugin: 'item-tasks',
  component: 'Pane',
  requestId: 'item-tasks',
  props: {
    title: '101 tasks',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

// The harness may spell an absolute path its own way (a drive, backslashes).
const norm = (path: string) => path.replace(/\\/g, '/').replace(/^[A-Za-z]:(?=\/)/, '')

// Nothing sits beneath the plugin: these hooks stand for the disk, the store
// and the engine. Returns the panes and registrations the plugin asked for.
const world = (on: On, setup: Setup = {}) => {
  const files: Record<string, string> = {
    [`${DIR}/STATUS.md`]: STATUS,
    ...setup.files,
  }
  const items = setup.items ?? ['101 - Sample Item', '102 - Other Item', 'items-resolved']
  const calls = {
    opened: [] as string[],
    // How each open asked to be seated, and the panes the plugin closed.
    openedAs: [] as { placement?: string; closeOnEscape?: true; focus?: true; backgroundColor?: string }[],
    closed: [] as string[],
    registered: [] as string[],
    listed: [] as string[],
    toasts: [] as string[],
    ran: [] as { argv: readonly string[]; timeoutMs?: number }[],
    got: [] as string[],
  }
  const clock = mock.clock(on, { now: NOW })
  // Holds the next read of the main table until the test lets it go.
  const gate = { isHeld: false, wait: Promise.resolve() }
  // What `$.session.usage()` answers, and the text a finished Bash call returns; a test changes both.
  const usage: { cost?: { usd: number }; promptCache?: { isWarm: boolean; expiresAt?: number; ttl: '5m' | '1h' } } = {}
  const run = { text: '' }
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: [], ...usage } as never }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('tool.call', () => ({ result: {}, text: run.text }) as never)
  const store = new Map<string, unknown>()
  if (setup.root !== null) {
    store.set('root', setup.root ?? ROOT)
  }
  on('store.get', (_, e) => {
    calls.got.push(e.key)
    return { value: store.get(e.key) }
  })
  on('store.set', (_, e) => {
    if (setup.isSaveBroken) throw new Error('EROFS')
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    if (setup.isSaveBroken) throw new Error('EROFS')
    store.delete(e.key)
    return { value: undefined }
  })
  // The id of the session the mod runs in; a test changes it to start a second session.
  const session = { id: 's1' }
  on('session.id', () => ({ value: session.id }))
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('session.info', () => ({
    value: { transcriptPath: '/t/s1.jsonl', ...(setup.platform === undefined ? {} : { platform: setup.platform }) },
  }))
  // What the host reading answers, and what holds it back; a test changes both.
  const host = { stdout: printing(1_000_000, 4_000_000), exitCode: 0, isRejected: false, wait: Promise.resolve() }
  on('process.run', async (_, e) => {
    calls.ran.push({ argv: e.argv, timeoutMs: e.init?.timeoutMs })
    await host.wait
    if (host.isRejected) throw new Error('ENOENT')

    return {
      value: {
        exitCode: host.exitCode,
        stdout: host.stdout(clock.now()),
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('fs.list', (_, e) => {
    calls.listed.push(e.path)
    if (setup.isListBroken) throw new Error('EACCES')
    const names = norm(e.path) === norm(setup.listAt ?? ROOT) ? items : []
    return {
      value: names.map(name => ({
        name,
        kind: /^\d{3} - /.test(name) || name === 'items-resolved' ? 'dir' : 'file',
        size: 0,
        mtimeMs: 0,
        isLink: false,
      })),
    }
  })
  on('fs.exists', (_, e) => ({ value: norm(e.path) in files }))
  on('fs.read', async (_, e) => {
    const path = norm(e.path)
    if (gate.isHeld && path === `${DIR}/STATUS.md`) await gate.wait
    if (setup.readFail && path.endsWith(setup.readFail)) throw new Error('EBUSY')

    return { value: files[path] ?? '' }
  })
  if (setup.title !== undefined) {
    files['/t/s1/custom-title.json'] = JSON.stringify({ customTitle: setup.title })
  }
  on('ui.toast', (_, e) => {
    calls.toasts.push(String(e.text))
    return { value: undefined }
  })
  on('command.register', (_, e) => {
    calls.registered.push(e.name)
    if (setup.isNameTaken) throw new Error('name taken')
    return { value: { command: e.name } }
  })
  on('ui.open', (_, e) => {
    calls.opened.push(`${e.id}|${e.title}`)
    const { placement, closeOnEscape, focus, backgroundColor } = e
    calls.openedAs.push({ placement, closeOnEscape, focus, backgroundColor })
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    if (setup.isCloseBroken) throw new Error('EPERM')
    calls.closed.push(e.id)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  return { files, calls, clock, store, gate, usage, run, session, host }
}

const START = { cwd: '/', surface: 'terminal', isInteractive: true } as const

const COMMAND = {
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
} as const

const TYPED = { wait: false, origin: { kind: 'composer' } } as const

test('the band shows counts and percent, not the current task', async ($, on) => {
  world(on, { title: '101 - Sample Item (Phase A)' })
  await $.session.start(START)

  for (const surface of ['terminal'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const line = await ui.find({ type: 'Text', text: /^101 · 1\/5 done · 20% ██░░░░░░░░░/ })
    expect(line?.text).toBe('101 · 1/5 done · 20% ██░░░░░░░░░')
    expect((await ui.find({ type: 'Text', text: /1 in progress/ }))?.text).toBe(' · 1 in progress')
    const question = await ui.find({ type: 'Text', text: /1 question/ })
    expect(question?.props.color).toBe('warning')
    const blocked = await ui.find({ type: 'Text', text: /1 blocked/ })
    expect(blocked?.props.color).toBe('warning')
    expect(await ui.find({ type: 'Text', text: /B parser/ })).toBeUndefined()
    expect((await ui.find({ type: 'Button' }))?.props.label).toBe('Table')
    await ui.unmount()
  }
})

test('the Table button opens the pane', async ($, on) => {
  const { calls } = world(on, { title: '101 - x' })
  await $.session.start(START)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'table' })

  expect(calls.opened).toEqual(['item-tasks|101 tasks'])
  await ui.unmount()
})

// Every node of a drawn tree, outermost first.
const nodes = (node: unknown, out: Array<{ type?: string; props?: Record<string, unknown>; children?: unknown[] }> = []) => {
  if (node !== null && typeof node === 'object') {
    const one = node as { children?: unknown[] }
    out.push(one)
    for (const child of one.children ?? []) nodes(child, out)
  }
  return out
}

test('with no item the band reads 0/0, and a survey still hides it', async ($, on) => {
  const { calls } = world(on, { title: 'T12 - docs - TERMINADO' })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine</Text>
  })
  await $.session.start(START)

  const none = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await none.find({ type: 'Text', text: /^0\/0$/ }))?.text).toBe('0/0')
  await none.press({ key: 'table' })
  expect(calls.opened).toEqual(['item-tasks|Item tasks'])
  await none.unmount()

  await $.command.run({ ...COMMAND, command: 'item-tasks', args: '101' })
  const survey = await $.ui.mount({
    ...BAND,
    surface: 'terminal',
    props: { ...BAND.props, hasSurvey: true },
  })
  expect((await survey.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  expect(await survey.find({ type: 'Button' })).toBeUndefined()
  await survey.unmount()
})

test('an item with no readable STATUS.md reads 0/0 under its id', async ($, on) => {
  world(on, { title: '102 - Other Item' })
  await $.session.start(START)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^102 · 0\/0$/ }))?.text).toBe('102 · 0/0')
  await ui.unmount()

  expect((await drawnBand($)).texts).toEqual(['#', ' 102', '0 / 0 Tasks', '·', '0%', 'Table'])
})

test('an item whose rows are all dropped reads 0/0 and 0%', async ($, on) => {
  world(on, {
    title: '101 - x',
    files: { [`${DIR}/STATUS.md`]: '| Task | State |\n|---|---|\n| a | dropped |\n| b | dropped (why) |' },
  })
  await $.session.start(START)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^101 · / }))?.text).toBe('101 · 0/0 done · 0% ░░░░░░░░░░░')
  await ui.unmount()

  expect((await drawnBand($)).texts).toEqual(['#', ' 101', '0 / 0 Tasks', '·', '0%', 'Table'])
})

test('a prompt that names the item shows its band, an unknown id leaves 0/0', async ($, on) => {
  world(on)
  await $.session.start(START)

  await $.prompt.submit({ ...TYPED, text: 'retomá 1101' })
  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^0\/0$/ }))?.text).toBe('0/0')
  await ui.unmount()

  await $.prompt.submit({ ...TYPED, text: 'retomá 101' })
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^101 · 1\/5/ }))?.text).toMatch(/^101/)
  await ui.unmount()
})

test('the pin beats the title, and clear takes it away', async ($, on) => {
  const { store } = world(on, {
    title: '101 - Sample Item',
    files: { [`${ROOT}/102 - Other Item/STATUS.md`]: '| Task | State |\n|---|---|\n| Only | done |' },
  })
  await $.session.start(START)

  const pinned = await $.command.run({ ...COMMAND, command: 'item-tasks', args: '102' })
  expect(pinned.text).toMatch(/102/)
  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^102 · 1\/1 done · 100%/ }))?.text).toMatch(/^102/)
  await ui.unmount()
  expect(store.get('pin:s1')).toBe('102')

  await $.command.run({ ...COMMAND, command: 'item-tasks', args: 'clear' })
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^101 · / }))?.text).toMatch(/^101/)
  await ui.unmount()
  expect(store.get('pin:s1')).toBeUndefined()
})

test('a pin to an id with no folder is refused and stored nowhere', async ($, on) => {
  const { store } = world(on)
  await $.session.start(START)

  const ran = await $.command.run({ ...COMMAND, command: 'item-tasks', args: '999' })

  expect(ran.text).toMatch(/999/)
  expect(store.get('pin:s1')).toBeUndefined()
})

test('the command registers at start', async ($, on) => {
  const { calls } = world(on)
  await $.session.start(START)
  expect(calls.registered).toEqual(['item-tasks'])
})

test('a name already taken is reported', async ($, on) => {
  const { calls } = world(on, { isNameTaken: true })
  await $.session.start(START)
  expect(calls.toasts).toHaveLength(1)
  expect(calls.toasts[0]).toMatch(/item-tasks/)
})

test('root changes the folder the items are read from, and is kept', async ($, on) => {
  const { calls, store } = world(on)
  await $.session.start(START)

  const ran = await $.command.run({ ...COMMAND, command: 'item-tasks', args: 'root \\items2\\sub\\' })

  expect(ran.text).toContain('/items2/sub')
  expect(store.get('root')).toBe('/items2/sub')
  expect(norm(calls.listed.at(-1) ?? '')).toBe('/items2/sub')
})

test('the command with no arguments opens the pane', async ($, on) => {
  const { calls } = world(on, { title: '101 - x' })
  await $.session.start(START)

  await $.command.run({ ...COMMAND, command: 'item-tasks', args: '' })

  expect(calls.opened).toEqual(['item-tasks|101 tasks'])
})

test('files are read again every 30 seconds and at the end of a turn', async ($, on) => {
  const { files, clock } = world(on, { title: '101 - x' })
  await $.session.start(START)
  const first = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await first.find({ type: 'Text', text: /^101 · 1\/5/ }))?.text).toMatch(/1\/5/)
  await first.unmount()

  files[`${DIR}/STATUS.md`] = STATUS.replace('| E next | pending', '| E next | done')
  await clock.advance(30_000)
  const second = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await second.find({ type: 'Text', text: /^101 · 2\/5/ }))?.text).toMatch(/2\/5/)
  await second.unmount()

  files[`${DIR}/STATUS.md`] = STATUS.replace('| E next | pending', '| E next | done').replace(
    '| B parser | in progress',
    '| B parser | done',
  )
  await $.turn.complete({
    reason: 'answer',
    answer: 'ok',
    durationMs: 1,
    isAborted: false,
    turnId: 't1',
  })
  const third = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await third.find({ type: 'Text', text: /^101 · 3\/5/ }))?.text).toMatch(/3\/5/)
  await third.unmount()
})

test('the pane lists the groups in order with their counts', async ($, on) => {
  world(on, { title: '101 - x' })
  await $.session.start(START)

  for (const surface of ['terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const titles = (await ui.findAll({ type: 'Text', text: /\(\d+\)$/ })).map(t => t.text)
    expect(titles).toEqual([
      'In progress (1)',
      'Question (1)',
      'Blocked (1)',
      'Pending (1)',
      'Done (1)',
      'Dropped (1)',
    ])
    expect((await ui.find({ type: 'Text', text: /B parser/ }))?.text).toContain('B parser')
    expect((await ui.find({ type: 'Text', text: /half way/ }))?.text).toContain('half way')
    expect(await ui.find({ type: 'Text', text: /Final review/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('the pane adds the final review only when AUDIT.md exists', async ($, on) => {
  world(on, { title: '101 - x', files: { [`${DIR}/AUDIT.md`]: AUDIT } })
  await $.session.start(START)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /Final review \(AUDIT\.md\)/ }))?.text).toBe(
    'Final review (AUDIT.md)',
  )
  expect((await ui.find({ type: 'Text', text: /^1\/2 done · 50%/ }))?.text).toMatch(/50%/)
  expect((await ui.find({ type: 'Text', text: /Squash/ }))?.text).toContain('Squash')
  await ui.unmount()
})

test('the pane says so when the session has no item', async ($, on) => {
  world(on, { title: 'T12 - docs' })
  await $.session.start(START)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /No item for this session/ }))?.text).toBe(
    'No item for this session. Use /item-tasks NNN.',
  )
  await ui.unmount()
})

test('a read error reads 0/0 and throws nothing', async ($, on) => {
  world(on, { title: '101 - x', isListBroken: true })
  await $.session.start(START)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /^0\/0$/ }))?.text).toBe('0/0')
  await ui.unmount()
})

const engineCell = (on: On) =>
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine</Text>
  })

const bandText = async ($: Engine) => {
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  await ui.unmount()

  return texts.join('')
}

test('a STATUS.md that exists but cannot be read keeps the item at 0/0', async ($, on) => {
  world(on, { title: '101 - x', readFail: 'STATUS.md' })
  await $.session.start(START)

  expect(await bandText($)).toBe('101 · 0/0')
})

test('an AUDIT.md that cannot be read keeps the STATUS numbers', async ($, on) => {
  world(on, { title: '101 - x', files: { [`${DIR}/AUDIT.md`]: AUDIT }, readFail: 'AUDIT.md' })
  await $.session.start(START)

  expect(await bandText($)).toMatch(/^101 · 1\/5 done/)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /Final review/ })).toBeUndefined()
  await pane.unmount()
})

test('a refresh held back by a slow read does not overwrite a newer one', async ($, on) => {
  const { store, clock, gate } = world(on, {
    files: { [`${ROOT}/102 - Other Item/STATUS.md`]: '| Task | State |\n|---|---|\n| Only | done |' },
  })
  await $.session.start(START)
  await $.command.run({ ...COMMAND, command: 'item-tasks', args: '101' })

  let release = () => {}
  gate.wait = new Promise<void>(resolve => {
    release = resolve
  })
  gate.isHeld = true
  await clock.advance(30_000)
  await clock.settle()
  await $.command.run({ ...COMMAND, command: 'item-tasks', args: '102' })
  gate.isHeld = false
  release()
  await clock.settle()

  expect(store.get('pin:s1')).toBe('102')
  expect(await bandText($)).toMatch(/^102 · 1\/1 done/)
})

test('prompts the person did not type never name the item', async ($, on) => {
  world(on)
  await $.session.start(START)

  for (const kind of [
    'task-notification',
    'peer',
    'peer-send-message',
    'projects-relay',
    'channel',
    'coordinator',
    'observer',
    'observer-activity',
    'plugin',
    'unclassified',
    'scheduled-trigger',
    'auto-continuation',
  ]) {
    await $.prompt.submit({ wait: false, origin: { kind }, text: 'worker done: 101' } as never)
  }

  expect(await bandText($)).toBe('0/0')

  await $.prompt.submit({ wait: false, origin: { kind: 'bridge' }, text: 'retomá 101' } as never)
  expect(await bandText($)).toMatch(/^101 · 1\/5/)
})

test('a meta prompt never names the item', async ($, on) => {
  world(on)
  await $.session.start(START)

  await $.prompt.submit({ ...TYPED, text: 'see 101', isMeta: true } as never)

  expect(await bandText($)).toBe('0/0')
})

test('the classic session title names the item when no title file exists', async ($, on) => {
  world(on)
  on('classic.SessionStart', () => ({}) as never)
  await $.classic.SessionStart({ source: 'startup', session_title: '101 - Sample Item' } as never)
  await $.session.start(START)

  expect(await bandText($)).toMatch(/^101 · 1\/5 done/)
})

test('a command that cannot save or cannot read says which', async ($, on) => {
  world(on, { isSaveBroken: true })
  await $.session.start(START)

  const root = await $.command.run({ ...COMMAND, command: 'item-tasks', args: 'root /x' })
  const pin = await $.command.run({ ...COMMAND, command: 'item-tasks', args: '101' })
  const clear = await $.command.run({ ...COMMAND, command: 'item-tasks', args: 'clear' })
  expect([root.text, pin.text, clear.text].every(text => /could not save/.test(text ?? ''))).toBe(true)
})

test('a command that cannot list the folders says it could not read them', async ($, on) => {
  world(on, { isListBroken: true })
  await $.session.start(START)

  const pin = await $.command.run({ ...COMMAND, command: 'item-tasks', args: '101' })

  expect(pin.text).toMatch(/could not read/)
})

test('the setting is the root when nothing is saved', { options: { root: ROOT } }, async ($, on) => {
  const { calls } = world(on, { root: null, title: '101 - x' })
  await $.session.start(START)

  expect(norm(calls.listed.at(-1) ?? '')).toBe(ROOT)
  expect(await bandText($)).toMatch(/^101 · 1\/5 done/)
})

test('the saved root beats the setting', { options: { root: ROOT } }, async ($, on) => {
  const { calls } = world(on, { root: '/saved' })
  await $.session.start(START)

  expect(norm(calls.listed.at(-1) ?? '')).toBe('/saved')
})

test('with no root the meter reads 0/0 and the pane says how to set one', async ($, on) => {
  const { calls } = world(on, { root: null, title: '101 - x' })
  await $.session.start(START)

  expect(calls.listed).toEqual([])
  expect(await bandText($)).toBe('0/0')
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /No items root/ }))?.text).toBe(
    'No items root. Set it in the mod settings or run /item-tasks root <path>.',
  )
  await pane.unmount()

  const ran = await $.command.run({ ...COMMAND, command: 'item-tasks', args: '101' })
  expect(ran.text).toMatch(/No items root/)
})

test('a blank setting counts as no root', { options: { root: '  ' } }, async ($, on) => {
  const { calls } = world(on, { root: null })
  await $.session.start(START)

  expect(calls.listed).toEqual([])
})

test('root clear drops the saved root and falls back to the setting', { options: { root: ROOT } }, async ($, on) => {
  const { calls, store } = world(on, { root: '/saved', title: '101 - x' })
  await $.session.start(START)
  expect(await bandText($)).toBe('0/0')

  const shown = await $.command.run({ ...COMMAND, command: 'item-tasks', args: 'root' })
  expect(shown.text).toBe('Root: /saved')

  const ran = await $.command.run({ ...COMMAND, command: 'item-tasks', args: 'root clear' })

  expect(ran.text).toMatch(/cleared/)
  expect(store.has('root')).toBe(false)
  expect(norm(calls.listed.at(-1) ?? '')).toBe(ROOT)
  expect(await bandText($)).toMatch(/^101 · 1\/5 done/)
})

test('root clear with no setting leaves no root', async ($, on) => {
  const { calls } = world(on, { title: '101 - x' })
  await $.session.start(START)

  await $.command.run({ ...COMMAND, command: 'item-tasks', args: 'root clear' })
  const listed = calls.listed.length
  const shown = await $.command.run({ ...COMMAND, command: 'item-tasks', args: 'root' })

  expect(shown.text).toBe('Root: none')
  expect(calls.listed).toHaveLength(listed)
  expect(await bandText($)).toBe('0/0')
})

// Built apart so the file holds no drive-letter path.
const DRIVE_ROOT = `${'C'}:/`
const DRIVE_DIR = `${'D'}:/a/`

test('a root that is the top of a drive or of the file system keeps its slash', async ($, on) => {
  const { store } = world(on)
  await $.session.start(START)

  const top = await $.command.run({ ...COMMAND, command: 'item-tasks', args: 'root /' })
  expect(store.get('root')).toBe('/')
  expect(top.text).toBe('Root set to /.')

  await $.command.run({ ...COMMAND, command: 'item-tasks', args: `root ${DRIVE_ROOT}` })
  expect(store.get('root')).toBe(DRIVE_ROOT)

  await $.command.run({ ...COMMAND, command: 'item-tasks', args: `root ${DRIVE_DIR}` })
  expect(store.get('root')).toBe(DRIVE_DIR.slice(0, -1))
})

// The fake disk spells every path without its drive, so the item folder sits at one slash from the top.
const TOP_FILES = { '/101 - Sample Item/STATUS.md': STATUS }

test('items are found under the top of the file system', async ($, on) => {
  world(on, { root: '/', listAt: '/', title: '101 - x', files: TOP_FILES })
  await $.session.start(START)

  expect(await bandText($)).toMatch(/^101 · 1\/5 done/)
})

test('items are found under the top of a drive', async ($, on) => {
  world(on, { root: DRIVE_ROOT, listAt: DRIVE_ROOT, title: '101 - x', files: TOP_FILES })
  await $.session.start(START)

  expect(await bandText($)).toMatch(/^101 · 1\/5 done/)
})

test('a prompt from the sdk is typed text and still names the item', async ($, on) => {
  world(on)
  await $.session.start(START)

  await $.prompt.submit({ wait: false, origin: { kind: 'sdk' }, text: 'retomá 101' } as never)

  expect(await bandText($)).toMatch(/^101 · 1\/5/)
})

const MEASURE = { context: {}, rateLimits: [], changed: ['cost', 'promptCache'] } as never

// The first Text of the drawn band that matches, with its colour.
const bandText1 = async ($: Engine, pattern: RegExp, surface: 'terminal' | 'desktop' = 'terminal') => {
  const ui = await $.ui.mount({ ...BAND, surface })
  const found = await ui.find({ type: 'Text', text: pattern })
  await ui.unmount()

  return found === undefined ? undefined : { text: found.text, color: found.props.color }
}

test('the band draws on the desktop too, centers its row and hides for a survey', async ($, on) => {
  world(on, { title: '101 - x' })
  await $.session.start(START)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const row = (await ui.findAll({ type: 'Box' })).find(box => box.props.justifyContent === 'center')
    expect(row?.props.width).toBe(surface === 'terminal' ? 80 : '100%')
    expect((await ui.find({ type: 'Button' }))?.props.label).toBe('Table')
    await ui.unmount()
  }

  const survey = await $.ui.mount({
    ...BAND,
    surface: 'desktop',
    props: { ...BAND.props, hasSurvey: true },
  })
  expect(await survey.find({ type: 'Button' })).toBeUndefined()
  await survey.unmount()
})

test('the cost shows with two decimals and is left out when the engine has none', async ($, on) => {
  const { usage } = world(on, { title: '101 - x' })
  usage.cost = { usd: 1.234 }
  await $.session.start(START)
  expect((await bandText1($, /\$/))?.text).toBe('· $1.23')

  delete usage.cost
  await $.session.measure(MEASURE)
  expect(await bandText1($, /\$/)).toBeUndefined()
})

test('the last test run shows, green when nothing failed and red otherwise', async ($, on) => {
  const { run } = world(on, { title: '101 - x' })
  await $.session.start(START)
  const finish = async (text: string, tool: 'Bash' | 'Read' = 'Bash') => {
    run.text = text
    await (tool === 'Bash'
      ? $.tool.call({ tool: 'Bash', command: 'npm test' })
      : $.tool.call({ tool: 'Read', file_path: '/x' }))

    return bandText1($, /tests|failed/)
  }

  expect(await bandText1($, /tests|failed/)).toBeUndefined()
  expect(await finish('# pass 13\n# fail 0\n')).toEqual({ text: '· ✓ 13 tests', color: 'success' })
  expect(await finish(' 53 pass\n 0 fail\n')).toEqual({ text: '· ✓ 53 tests', color: 'success' })
  expect(await finish('13 passed in 1s')).toEqual({ text: '· ✓ 13 tests', color: 'success' })
  expect(await finish('Tests: 2 failed, 11 passed')).toEqual({ text: '· ✗ 2 failed', color: 'error' })
  expect(await finish('nothing to see here')).toEqual({ text: '· ✗ 2 failed', color: 'error' })
  expect(await finish('# pass 99\n# fail 0\n', 'Read')).toEqual({ text: '· ✗ 2 failed', color: 'error' })
  expect(await finish('# pass 4\n# fail 0\n')).toEqual({ text: '· ✓ 4 tests', color: 'success' })
})

test('a warm cache shows its countdown in green and ticks, a cold one shows nothing', async ($, on) => {
  const { usage, clock } = world(on, { title: '101 - x' })
  usage.promptCache = { isWarm: true, expiresAt: NOW + 252_000, ttl: '5m' }
  await $.session.start(START)
  expect(await bandText1($, /^· \d+:\d\d/)).toEqual({ text: '· 4:12', color: 'success' })

  await clock.advance(1000)
  expect((await bandText1($, /^· \d+:\d\d/))?.text).toBe('· 4:11')

  await clock.advance(251_000)
  expect(await bandText1($, /^· \d+:\d\d/)).toBeUndefined()

  usage.promptCache = { isWarm: true, expiresAt: NOW + 252_000 + 3_725_000, ttl: '1h' }
  await $.session.measure(MEASURE)
  expect((await bandText1($, /^· \d+:\d\d/))?.text).toBe('· 1:02:05')

  usage.promptCache = { isWarm: false, ttl: '1h' }
  await $.session.measure(MEASURE)
  expect(await bandText1($, /^· \d+:\d\d/)).toBeUndefined()
})

// Each row is a Text with its plugin's name, so the drawn band shows which rows stayed and in what order.
const row = (plugin: string) =>
  ({ plugin, tree: { type: 'Box', props: {}, children: [{ type: 'Text', props: {}, children: [plugin] }] } }) as never

const LIST = {
  plugin: 'item-tasks',
  component: 'AbovePromptList',
  props: {
    ...BAND.props,
    rows: [row('ponytail'), row('alpha'), row('item-tasks'), row('prompt-cache-control@market'), row('beta')],
  },
} as const

test('the band list drops the ponytail and cache rows, puts this row first and keeps the others in order', async ($, on) => {
  world(on, { title: '101 - x' })
  await $.session.start(START)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...LIST, surface })
    expect((await ui.findAll({ type: 'Text' })).map(one => one.text)).toEqual(['item-tasks', 'alpha', 'beta'])
    await ui.unmount()
  }
})

test('only a test command sets the tests part, whichever shell and whoever runs it', async ($, on) => {
  const { run } = world(on, { title: '101 - x' })
  await $.session.start(START)
  const call = async (command: string, text: string, extra: Record<string, unknown> = {}) => {
    run.text = text
    await $.tool.call({ tool: 'Bash', command, ...extra } as never)

    return (await bandText1($, /tests|failed/))?.text
  }

  expect(await call('npm test', '# pass 3\n# fail 2\n')).toBe('· ✗ 2 failed')
  // Output that merely looks like totals, from commands that are not test runs, leaves the row alone.
  expect(await call('ls -l', '4 pass.txt\n1 fail.log\n')).toBe('· ✗ 2 failed')
  expect(await call('./deploy.sh', 'checked: 12 passed checks\n')).toBe('· ✗ 2 failed')
  expect(await call('git log --oneline', 'abc123 fix: 3 failed tests\n')).toBe('· ✗ 2 failed')
  expect(await call('git log', '4 passed 0 failed\n', { agentId: 'a1' })).toBe('· ✗ 2 failed')

  const commands = ['npm run test:unit', 'bun test', 'node --test x.test.mjs', 'claude plugin test .', 'cargo test', 'go test ./...']
  for (const [index, command] of commands.entries()) {
    expect(await call(command, `# pass ${index + 10}\n# fail 0\n`)).toBe(`· ✓ ${index + 10} tests`)
  }

  expect(await call('npm test', '# pass 7\n# fail 0\n', { agentId: 'a1' })).toBe('· ✓ 7 tests')
})

test('a PowerShell test run sets the tests part', async ($, on) => {
  const { run } = world(on, { title: '101 - x' })
  await $.session.start(START)
  run.text = ' 8 pass\n 1 fail\n'

  await $.tool.call({ tool: 'PowerShell', command: 'npm test' } as never)

  expect((await bandText1($, /tests|failed/))?.text).toBe('· ✗ 1 failed')
})

test('a colored total is read like a plain one', async ($, on) => {
  const { run } = world(on, { title: '101 - x' })
  await $.session.start(START)
  const esc = String.fromCharCode(27)
  run.text = `Tests: ${esc}[32m13${esc}[39m passed, 13 total`

  await $.tool.call({ tool: 'Bash', command: 'npx jest' } as never)

  expect((await bandText1($, /tests|failed/))?.text).toBe('· ✓ 13 tests')
})

// Counts the writes the ticker makes to the clock atom.
const countNows = (on: On) => {
  const seen = { nows: 0 }
  on('state.set', ($, e, next) => {
    if (String((e as { key?: unknown }).key) === 'clockNow') seen.nows++

    return next(e)
  })

  return seen
}

test('the one-second ticker stops once a measurement says the cache is cold', async ($, on) => {
  const { usage, clock } = world(on, { title: '101 - x' })
  const seen = countNows(on)
  usage.promptCache = { isWarm: true, expiresAt: NOW + 252_000, ttl: '5m' }
  await $.session.start(START)
  seen.nows = 0
  await clock.advance(3000)
  expect(seen.nows).toBeGreaterThanOrEqual(3)

  usage.promptCache = { isWarm: false, ttl: '5m' }
  await $.session.measure(MEASURE)
  seen.nows = 0
  await clock.advance(10_000)
  expect(seen.nows).toBe(0)
})

test('the one-second ticker stops by itself once the cache expires', async ($, on) => {
  const { usage, clock } = world(on, { title: '101 - x' })
  const seen = countNows(on)
  usage.promptCache = { isWarm: true, expiresAt: NOW + 2_000, ttl: '5m' }
  await $.session.start(START)
  await clock.advance(5000)
  seen.nows = 0
  await clock.advance(10_000)
  expect(seen.nows).toBe(0)
})

test('repeated measurements while warm keep one ticker', async ($, on) => {
  const { usage, clock } = world(on, { title: '101 - x' })
  const seen = countNows(on)
  usage.promptCache = { isWarm: true, expiresAt: NOW + 252_000, ttl: '5m' }
  await $.session.start(START)
  for (let index = 0; index < 5; index++) await $.session.measure(MEASURE)
  seen.nows = 0
  await clock.advance(1000)
  expect(seen.nows).toBe(1)
})

test('a cold cache at start draws no countdown and starts no ticker', async ($, on) => {
  const { usage, clock } = world(on, { title: '101 - x' })
  const seen = countNows(on)
  usage.promptCache = { isWarm: false, expiresAt: NOW + 100_000, ttl: '5m' }
  await $.session.start(START)
  expect(await bandText1($, /^· \d+:\d\d/)).toBeUndefined()
  seen.nows = 0
  await clock.advance(5000)
  expect(seen.nows).toBe(0)
})

// The kit skips a throwing state hook, so it cannot make `update` reject: the catch in `tick` is covered by reading only.
test('a state hook that throws while the countdown ticks leaves the countdown running', async ($, on) => {
  const { usage, clock } = world(on, { title: '101 - x' })
  const fault = { isBroken: false }
  on('state.set', ($, e, next) => {
    if (fault.isBroken && String((e as { key?: unknown }).key) === 'clockNow') throw new Error('EBUSY')

    return next(e)
  })
  usage.promptCache = { isWarm: true, expiresAt: NOW + 252_000, ttl: '5m' }
  await $.session.start(START)

  fault.isBroken = true
  await clock.advance(3000)
  fault.isBroken = false
  await clock.advance(1000)

  expect((await bandText1($, /^· \d+:\d\d/))?.text).toBe('· 4:08')
})

test('the footer experiments are gone: no cell beside the prompt and no hint line tree', async ($, on) => {
  world(on, { title: '101 - x' })
  engineCell(on)
  await $.session.start(START)

  const beside = await $.ui.mount({
    plugin: 'item-tasks',
    component: 'BesidePrompt',
    surface: 'desktop',
    props: { maxColumns: 60, floatRows: 0, floatColumns: 200, isWorking: false, view: {} },
  })
  expect(await beside.find({ type: 'Client' })).toBeUndefined()
  expect((await beside.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  await beside.unmount()

  const hint = await $.ui.mount({
    plugin: 'item-tasks',
    component: 'PromptHint',
    surface: 'desktop',
    props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
    viewport: { columns: 100, rows: 40 },
  })
  expect(await hint.find({ type: 'Client' })).toBeUndefined()
  expect((await hint.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  await hint.unmount()
})

test('rows outside the table are flagged in the terminal band and in the pane meter', async ($, on) => {
  const strays = ['| X early | done | v | d | u |', '| Y early | pending | v | d | u |', ''].join('\r\n')
  world(on, { title: '101 - x', files: { [`${DIR}/STATUS.md`]: strays + STATUS } })
  await $.session.start(START)

  const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const line = await terminal.find({ type: 'Text', text: /outside the table/ })
  expect(line?.text).toBe(' · 2 rows outside the table')
  expect(line?.props.color).toBe('warning')
  await terminal.unmount()

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: /outside the table/ })).toBeUndefined()
  expect((await band.find({ type: 'Text', text: / Tasks$/ }))?.text).toBe('1 / 5 Tasks')
  await band.unmount()

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const meter = await pane.find({ type: 'Text', text: /outside the table/ })
  expect(meter?.text).toBe('2 rows outside the table')
  expect(meter?.props.color).toBe('#F59E0B')
  await pane.unmount()
})

// The heartbeat proves each session ran the mod: one key per session in the mod's own store, pruned after 14 days.
const DAY = 86_400_000
const stamp = (ago: number) => ({ time: new Date(NOW - ago).toISOString() })

test('session.start writes this session its own heartbeat key', async ($, on) => {
  const { store } = world(on)
  await $.session.start(START)

  expect(store.get('heartbeat:s1')).toEqual({ time: new Date(NOW).toISOString() })
})

test('two sessions leave two heartbeat keys', async ($, on) => {
  const { store, session } = world(on)
  await $.session.start(START)
  session.id = 's2'
  await $.session.start(START)

  expect([...store.keys()].filter(key => key.startsWith('heartbeat:')).sort()).toEqual(['heartbeat:s1', 'heartbeat:s2'])
})

test('heartbeat keys older than 14 days are deleted and nothing else is', async ($, on) => {
  const { store } = world(on)
  store.set('heartbeat:old', stamp(15 * DAY))
  store.set('heartbeat:edge', stamp(14 * DAY))
  store.set('heartbeat:recent', stamp(1 * DAY))
  store.set('pin:s9', '101')
  await $.session.start(START)

  expect(store.has('heartbeat:old')).toBe(false)
  expect(store.has('heartbeat:edge')).toBe(true)
  expect(store.has('heartbeat:recent')).toBe(true)
  expect(store.get('pin:s9')).toBe('101')
  expect(store.get('root')).toBe(ROOT)
})

test('a store that cannot be written never stops the session from starting', async ($, on) => {
  const { calls, store } = world(on, { isSaveBroken: true })
  store.set('heartbeat:old', stamp(15 * DAY))
  await $.session.start(START)

  expect(calls.registered).toEqual(['item-tasks'])
  expect(calls.toasts).toEqual([])
  expect(store.has('heartbeat:s1')).toBe(false)
})

// The band's parts that come after the Table button, in the order drawn.
const bandParts = async ($: Engine, surface: 'terminal' | 'desktop' = 'terminal') => {
  const ui = await $.ui.mount({ ...BAND, surface })
  const found = await ui.findAll({ type: 'Text', text: /^· / })
  await ui.unmount()

  return found.map(part => part.text)
}

const hostParts = async ($: Engine) => (await bandParts($)).filter(text => /GB RAM|CPU/.test(text))

const MEMORY = '· 18/32 GB RAM'
const CPU = '· CPU 25%'
// Each one 80 s of processor time after the one before, three quarters of them idle: 25% load.
const SECOND = printing(1_060_000, 4_080_000)
const THIRD = printing(1_120_000, 4_160_000)

type Clock = ReturnType<typeof world>['clock']

// The start does not wait for the reading, so the test lets it finish.
const startAndRead = async ($: Engine, clock: Clock) => {
  await $.session.start(START)
  await clock.settle()
}

// One check of the host at a time, so that each reading finishes before the next check.
const checks = async (clock: Clock, count: number) => {
  for (let done = 0; done < count; done += 1) {
    await clock.advance(10_000)
    await clock.settle()
  }
}

const WINDOWS = { title: '101 - x', platform: 'windows' } as const

test('on Windows the first reading shows memory alone and the next adds the load, between cost and tests', async ($, on) => {
  const { usage, run, calls, clock, host, store } = world(on, WINDOWS)
  usage.cost = { usd: 1.23 }
  run.text = '# pass 13\n# fail 0\n'
  await startAndRead($, clock)
  await $.tool.call({ tool: 'Bash', command: 'npm test' })
  expect(await bandParts($)).toEqual(['· $1.23', MEMORY, '· ✓ 13 tests'])

  host.stdout = SECOND
  await checks(clock, 1)

  expect(await bandParts($)).toEqual(['· $1.23', MEMORY, CPU, '· ✓ 13 tests'])
  const stacked = (await drawnBand($)).texts
  expect(stacked.slice(-4)).toEqual(['Table', '$1.23', '18 / 32 GB', '13 tests'])
  expect(stacked.some(text => /RAM|CPU|^25%$/.test(text))).toBe(false)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /GB RAM/ }))?.props.dimColor).toBe(true)
  expect((await ui.find({ type: 'Text', text: /CPU/ }))?.props.dimColor).toBe(true)
  await ui.unmount()

  const [program, flag, script, ...more] = calls.ran[0]?.argv ?? []
  expect([program, flag, more]).toEqual(['node', '-e', []])
  // Printed in this order: total memory, free memory, the idle sum, the total sum, the probe's time.
  expect(script).toMatch(/i\+=c\.idle;.*console\.log\(os\.totalmem\(\),os\.freemem\(\),i,t,Date\.now\(\)\)$/)
  expect(calls.ran[0]?.timeoutMs).toBe(5_000)
  expect(calls.got.filter(key => key === 'host')).toEqual([])
  expect(store.has('host')).toBe(false)
})

test('the machine is read at the start and then every 10 seconds', async ($, on) => {
  const { clock, calls } = world(on, WINDOWS)
  await startAndRead($, clock)
  expect(calls.ran.length).toBe(1)

  await clock.advance(9_999)
  await clock.settle()
  expect(calls.ran.length).toBe(1)

  await clock.advance(1)
  await clock.settle()
  expect(calls.ran.length).toBe(2)
})

test('the reading is written only when it changed, and the platform is asked once', async ($, on) => {
  const setup: Setup = { ...WINDOWS }
  const { clock, host, calls } = world(on, setup)
  const written = { host: 0 }
  on('state.set', (_, e, next) => {
    if (String((e as { key?: unknown }).key) === 'host') written.host += 1

    return next(e)
  })
  await startAndRead($, clock)
  expect(written.host).toBe(1)

  setup.platform = 'linux'
  host.stdout = SECOND
  await checks(clock, 1)
  expect(written.host).toBe(2)

  // The same memory and the same load again.
  host.stdout = THIRD
  await checks(clock, 1)
  expect(calls.ran.length).toBe(3)
  expect(written.host).toBe(2)
})

test('counters that restarted give memory alone, and the load comes back from the new sample', async ($, on) => {
  const { clock, host } = world(on, WINDOWS)
  await startAndRead($, clock)
  host.stdout = SECOND
  await checks(clock, 1)
  expect(await hostParts($)).toEqual([MEMORY, CPU])

  host.stdout = printing(5_000, 4_160_000)
  await checks(clock, 1)
  expect(await hostParts($)).toEqual([MEMORY])

  host.stdout = printing(65_000, 4_240_000)
  await checks(clock, 1)
  expect(await hostParts($)).toEqual([MEMORY, CPU])
})

test('a previous sample 60 s old still gives the load', async ($, on) => {
  const { clock, host } = world(on, WINDOWS)
  await startAndRead($, clock)
  host.exitCode = 1
  await checks(clock, 5)

  host.exitCode = 0
  host.stdout = SECOND
  await checks(clock, 1)
  expect(await hostParts($)).toEqual([MEMORY, CPU])
})

test('a previous sample older than 60 s gives memory alone', async ($, on) => {
  const { clock, host } = world(on, WINDOWS)
  await startAndRead($, clock)
  host.exitCode = 1
  await checks(clock, 6)

  host.exitCode = 0
  host.stdout = SECOND
  await checks(clock, 1)
  expect(await hostParts($)).toEqual([MEMORY])

  host.stdout = THIRD
  await checks(clock, 1)
  expect(await hostParts($)).toEqual([MEMORY, CPU])
})

// The engine clock shows 10 s between the two returns: only the probes' own times are further apart.
for (const [apart, shows, parts] of [
  [60_050, 'memory alone', [MEMORY]],
  [59_950, 'the load', [MEMORY, CPU]],
] as const) {
  test(`probes that ran ${apart} ms apart by their own time show ${shows}`, async ($, on) => {
    const { clock, host } = world(on, WINDOWS)
    await startAndRead($, clock)
    host.stdout = () => probe(1_060_000, 4_080_000, NOW + apart)
    await checks(clock, 1)

    expect(await hostParts($)).toEqual([...parts])
  })
}

const FAULTS = [
  ['that exits with an error', { exitCode: 1 }],
  ['that is rejected', { isRejected: true }],
  ['that prints garbage', { stdout: () => 'no such module' }],
] as const

for (const [what, fault] of FAULTS) {
  test(`a probe ${what} clears a shown reading at the next check, and the one after tries again`, async ($, on) => {
    const { clock, host } = world(on, WINDOWS)
    await startAndRead($, clock)
    host.stdout = SECOND
    await checks(clock, 1)
    expect(await hostParts($)).toEqual([MEMORY, CPU])

    Object.assign(host, fault)
    await checks(clock, 1)
    expect(await hostParts($)).toEqual([])

    Object.assign(host, { exitCode: 0, isRejected: false, stdout: THIRD })
    await checks(clock, 1)
    expect(await hostParts($)).toEqual([MEMORY, CPU])
  })

  test(`60 s of a probe ${what} runs it once per check and never shows a text`, async ($, on) => {
    const { clock, calls, host } = world(on, WINDOWS)
    Object.assign(host, fault)
    await startAndRead($, clock)
    expect(await hostParts($)).toEqual([])

    for (let check = 0; check < 6; check += 1) {
      await checks(clock, 1)
      expect(await hostParts($)).toEqual([])
    }

    expect(calls.ran.length).toBe(7)
  })
}

// Holds the probe back until the test calls what this returns.
const hold = (host: { wait: Promise<void> }) => {
  let release = () => {}
  host.wait = new Promise<void>(done => {
    release = done
  })

  return release
}

test('the session start does not wait for the probe', async ($, on) => {
  const { clock, host } = world(on, WINDOWS)
  const release = hold(host)

  await $.session.start(START)
  expect(await hostParts($)).toEqual([])

  release()
  await clock.settle()
  expect(await hostParts($)).toEqual([MEMORY])
})

test('a slow refresh at the start leaves the first two readings 10 s apart', async ($, on) => {
  const { clock, calls, gate } = world(on, WINDOWS)
  const release = hold(gate)
  gate.isHeld = true

  const started = $.session.start(START)
  await clock.settle()
  expect(calls.ran.length).toBe(1)

  await clock.advance(9_000)
  release()
  await started
  await clock.settle()
  expect(calls.ran.length).toBe(1)

  await clock.advance(999)
  await clock.settle()
  expect(calls.ran.length).toBe(1)

  await clock.advance(1)
  await clock.settle()
  expect(calls.ran.length).toBe(2)
})

test('a slow probe is not started a second time by the next check', async ($, on) => {
  const { clock, calls, host } = world(on, WINDOWS)
  const release = hold(host)
  await $.session.start(START)
  await checks(clock, 1)
  expect(calls.ran.length).toBe(1)

  release()
  await clock.settle()
  await checks(clock, 1)
  expect(calls.ran.length).toBe(2)
})

for (const platform of ['wsl', 'macos', 'unknown', 'linux', undefined] as const) {
  test(`on ${platform ?? 'no reported'} platform no process runs and no host text shows`, async ($, on) => {
    const { clock, calls, store } = world(on, { title: '101 - x', platform })
    await startAndRead($, clock)
    await checks(clock, 6)

    expect(calls.ran).toEqual([])
    expect(calls.got.filter(key => key === 'host')).toEqual([])
    expect(store.has('host')).toBe(false)
    expect(await hostParts($)).toEqual([])
  })
}

type DrawnSvg = { alt: string; source: string; width?: number; height?: number }

// The band off the terminal: its texts and pictures in the order drawn.
const bandAt = (columns: number) => ({ ...BAND, props: { ...BAND.props, bodyColumns: columns } })

const drawnBand = async ($: Engine, surface: 'desktop' | 'vscode' | 'mobile' = 'desktop', columns = 120) => {
  const ui = await $.ui.mount({ ...bandAt(columns), surface })
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  const svgs = (await ui.findAll({ type: 'Svg' })).map(one => one.props as unknown as DrawnSvg)
  const boxes = (await ui.findAll({ type: 'Box' })).map(one => one.props)
  await ui.unmount()

  return { texts, svgs, boxes, sources: svgs.map(one => one.source) }
}

const dividers = (sources: string[]) => sources.filter(source => source === ICON_DIVIDER).length

test('off the terminal the band draws the id badge, the meter and the Table button, with no bar', async ($, on) => {
  world(on, { title: '101 - Sample Item (Phase A)' })
  await $.session.start(START)

  for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
    const { texts, svgs, boxes } = await drawnBand($, surface)

    expect(texts).toEqual(['#', ' 101', '1 / 5 Tasks', '·', '20%', 'Table'])
    // The divider and the table picture alone.
    expect(svgs.map(one => one.alt)).toEqual(['|', ''])
    expect(boxes[0]).toMatchObject({ justifyContent: 'center', width: '100%' })
    expect(boxes[1]).toMatchObject({
      width: '100%',
      justifyContent: 'center',
      flexWrap: 'nowrap',
    })
    // The band takes the color of the app's own container.
    expect(boxes[1]?.backgroundColor).toBeUndefined()

    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: '1 / 5 Tasks' }))?.props).toMatchObject({
      color: '#FFFFFF',
      weight: 'semibold',
    })
    expect((await ui.find({ type: 'Text', text: '20%' }))?.props).toMatchObject({
      tabular: true,
      weight: 'semibold',
      color: '#FFFFFF',
    })
    expect((await ui.find({ type: 'Button' }))?.props.label).toBe('Table')
    const tree = nodes(await ui.drawn())
    const picturesIn = (node: unknown) => nodes(node).map(one => one.props?.source)
    expect(picturesIn(tree.find(node => node.type === 'Button'))).toContain(ICON_TABLE)
    await ui.unmount()
  }
})

test('with no table the desktop band reads 0 / 0 and has no id badge', async ($, on) => {
  world(on, { title: 'T12 - docs' })
  await $.session.start(START)

  const { texts, sources } = await drawnBand($)

  expect(texts).toEqual(['0 / 0 Tasks', '·', '0%', 'Table'])
  expect(dividers(sources)).toBe(1)
})

test('dividers only part the blocks that are there, and states add none', async ($, on) => {
  const { usage, files } = world(on, {
    title: '101 - x',
    files: { [`${DIR}/STATUS.md`]: '| Task | State |\n|---|---|\n| a | done |' },
  })
  await $.session.start(START)

  // Progress and the Table button alone.
  expect(await blocksOf($, 120)).toEqual(['progress', '|', 'table'])
  const bare = await drawnBand($)
  expect(bare.texts).toEqual(['#', ' 101', '1 / 1 Tasks', '·', '100%', 'Table'])
  expect(dividers(bare.sources)).toBe(1)

  usage.cost = { usd: 2 }
  await $.session.measure(MEASURE)
  expect(dividers((await drawnBand($)).sources)).toBe(2)

  usage.promptCache = { isWarm: true, expiresAt: NOW + 252_000, ttl: '5m' }
  await $.session.measure(MEASURE)
  expect(dividers((await drawnBand($)).sources)).toBe(3)

  files[`${DIR}/STATUS.md`] = STATUS
  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1' })
  expect(dividers((await drawnBand($)).sources)).toBe(3)
})

test('off the terminal the band has no pill, whatever the states', async ($, on) => {
  const strays = '| X early | done | v | d | u |\r\n\r\n'
  world(on, { title: '101 - x', files: { [`${DIR}/STATUS.md`]: strays + STATUS } })
  await $.session.start(START)

  for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
    const { texts } = await drawnBand($, surface)
    expect(texts).toEqual(['#', ' 101', '1 / 5 Tasks', '·', '20%', 'Table'])
  }

  expect(await blocksOf($, 120)).toEqual(['progress', '|', 'table'])
})

test('off the terminal the last test run follows the memory, green or red, and is absent before one', async ($, on) => {
  const { usage, run, clock } = world(on, WINDOWS)
  usage.cost = { usd: 5.19 }
  await startAndRead($, clock)
  const finish = async (text: string) => {
    run.text = text
    await $.tool.call({ tool: 'Bash', command: 'npm test' })
  }
  const styleOf = async (text: string) => {
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    const found = await ui.find({ type: 'Text', text })
    await ui.unmount()

    return found?.props
  }

  const before = await drawnBand($)
  expect(before.texts.slice(-3)).toEqual(['Table', '$5.19', '18 / 32 GB'])
  expect(before.svgs.some(one => one.alt === 'tests')).toBe(false)

  await finish('# pass 13\n# fail 0\n')
  for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
    const green = await drawnBand($, surface)
    expect(green.texts.slice(-4)).toEqual(['Table', '$5.19', '18 / 32 GB', '13 tests'])
    expect(green.svgs.filter(one => one.alt === 'tests')).toMatchObject([{ source: ICON_CHECK, width: 16, height: 16 }])
    expect(green.sources.includes(ICON_X)).toBe(false)
  }
  expect(await styleOf('13 tests')).toMatchObject({ color: '#4ADE80', tabular: true, weight: 'semibold', size: 'footnote' })

  await finish('Tests: 2 failed, 11 passed')
  const red = await drawnBand($)
  expect(red.texts.slice(-4)).toEqual(['Table', '$5.19', '18 / 32 GB', '2 failed'])
  expect(red.svgs.filter(one => one.alt === 'tests')).toMatchObject([{ source: ICON_X, width: 16, height: 16 }])
  expect(red.sources.includes(ICON_CHECK)).toBe(false)
  expect(await styleOf('2 failed')).toMatchObject({ color: '#F87171', tabular: true, weight: 'semibold', size: 'footnote' })
})

test('a test run alone still makes the figures block', async ($, on) => {
  const { run } = world(on, { title: '101 - x' })
  await $.session.start(START)
  run.text = '# pass 4\n# fail 0\n'
  await $.tool.call({ tool: 'Bash', command: 'npm test' })

  expect(await blocksOf($, 120)).toEqual(['progress', '|', 'table', '|', 'metrics'])
  expect(await blocksOf($, 39)).toEqual(['progress', '|', 'table'])
})

test('on the desktop cost, memory and countdown show only with data, and never the load', async ($, on) => {
  const { usage, clock, host } = world(on, WINDOWS)
  host.exitCode = 1
  await startAndRead($, clock)

  const none = await drawnBand($)
  expect(none.texts.some(text => /\$|GB|RAM|CPU|:/.test(text))).toBe(false)
  expect(none.sources.includes(ICON_MEMORY)).toBe(false)
  expect(none.svgs.some(one => one.alt === 'cost' || one.alt === 'cache')).toBe(false)

  usage.cost = { usd: 5.19 }
  usage.promptCache = { isWarm: true, expiresAt: NOW + 3_577_000 + 10_000, ttl: '1h' }
  await $.session.measure(MEASURE)
  host.exitCode = 0
  await checks(clock, 1)

  const memory = await drawnBand($)
  expect(memory.texts.slice(-4)).toEqual(['Table', '$5.19', '18 / 32 GB', '59:37'])
  expect(memory.sources).toContain(ICON_MEMORY)
  expect(memory.svgs.filter(one => one.alt === 'cost' || one.alt === 'cache').map(one => one.alt)).toEqual([
    'cost',
    'cache',
  ])

  host.stdout = SECOND
  await checks(clock, 1)
  const load = await drawnBand($)
  // The second reading has a load, and it still does not show.
  expect(load.texts.slice(-4)).toEqual(['Table', '$5.19', '18 / 32 GB', '59:27'])
  expect(load.texts.some(text => /RAM|CPU|^25%$/.test(text))).toBe(false)
  // The pictures are the dividers, the table, the cost, the memory and the countdown: no processor.
  expect(load.svgs.map(one => one.alt)).toEqual(['|', '', '|', 'cost', '', '|', 'cache'])

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: '59:27' }))?.props).toMatchObject({ color: '#4ADE80', tabular: true })
  await ui.unmount()
})

test('off the desktop and the terminal the Table button still opens the pane', async ($, on) => {
  const { calls } = world(on, { title: '101 - x' })
  await $.session.start(START)

  const ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  await ui.press({ key: 'table' })
  await ui.unmount()

  expect(calls.opened).toEqual(['item-tasks|101 tasks'])
})

// The blocks of the band's card in the order drawn, each named by what it holds.
const blocksOf = async ($: Engine, columns: number) => {
  const ui = await $.ui.mount({ ...bandAt(columns), surface: 'desktop' })
  const card = nodes(await ui.drawn()).find(node => node.props?.flexWrap === 'nowrap')
  await ui.unmount()

  return (card?.children ?? []).map(child => {
    const inside = nodes(child)
    const alts = inside.map(node => String(node.props?.alt ?? ''))

    if (alts.includes('|')) return '|'
    if (inside.some(node => String(node.children?.[0]).endsWith(' Tasks'))) return 'progress'
    if (inside.some(node => node.type === 'Button')) return 'table'
    if (alts.includes('cost') || alts.includes('tests')) return 'metrics'
    if (inside.some(node => node.props?.source === ICON_MEMORY)) return 'metrics'
    if (alts.includes('cache')) return 'timer'

    return 'other'
  })
}

test('the band shows cost, memory and tests from 40 columns and leaves them out under that', async ($, on) => {
  const { usage, run, clock, host } = world(on, WINDOWS)
  usage.cost = { usd: 5.19 }
  usage.promptCache = { isWarm: true, expiresAt: NOW + 252_000, ttl: '5m' }
  run.text = '# pass 13\n# fail 0\n'
  await startAndRead($, clock)
  await $.tool.call({ tool: 'Bash', command: 'npm test' })
  host.stdout = SECOND
  await checks(clock, 1)

  const all = ['progress', '|', 'table', '|', 'metrics', '|', 'timer']
  const noFigures = ['progress', '|', 'table', '|', 'timer']

  for (const [columns, blocks] of [
    [160, all],
    [80, all],
    [40, all],
    [39, noFigures],
    [20, noFigures],
  ] as const) {
    expect(await blocksOf($, columns)).toEqual([...blocks])
    const { svgs, texts } = await drawnBand($, 'desktop', columns)
    expect(svgs.some(one => one.alt.endsWith('% done') || one.source.includes('linearGradient'))).toBe(false)
    const figures = ['$5.19', '18 / 32 GB', '13 tests']
    expect(figures.map(text => texts.includes(text))).toEqual(figures.map(() => blocks === all))
    expect(texts).toContain('Table')
    expect(texts).toContain('4:02')
  }
})

// The band with every block, over states that once had pills: all the figures and the countdown.
const fullBand = async ($: Engine, on: On) => {
  const strays = '| X early | done | v | d | u |\r\n| Y early | pending | v | d | u |\r\n\r\n'
  const { usage, run, clock, host } = world(on, { ...WINDOWS, files: { [`${DIR}/STATUS.md`]: strays + STATUS } })
  usage.cost = { usd: 5.19 }
  usage.promptCache = { isWarm: true, expiresAt: NOW + 252_000, ttl: '5m' }
  run.text = '# pass 13\n# fail 0\n'
  await startAndRead($, clock)
  await $.tool.call({ tool: 'Bash', command: 'npm test' })
  host.stdout = SECOND
  await checks(clock, 1)

  const ui = await $.ui.mount({ ...bandAt(120), surface: 'desktop' })
  const tree = nodes(await ui.drawn())
  const texts = await ui.findAll({ type: 'Text' })
  await ui.unmount()
  const card = tree.find(node => node.props?.flexWrap === 'nowrap')
  // The card's own children, the divider pictures left out.
  const blocks = ((card?.children ?? []) as ReturnType<typeof nodes>).filter(node => node.type === 'Box')

  return { tree, texts, card, blocks }
}

test('no box of the desktop band has a border, the id has no fill and the Table face pads its own sides', async ($, on) => {
  const { tree, card } = await fullBand($, on)
  const filled = (color: string) => tree.find(node => node.props?.backgroundColor === color)

  // A bordered box gets a large inset on the desktop, which made the band tall.
  expect(tree.filter(node => node.props?.borderStyle !== undefined || node.props?.borderColor !== undefined)).toEqual([])
  // The id sits on the container's own color, with no fill behind it.
  expect(filled('#1E212B')).toBe(undefined)
  expect(filled('#242834')?.props?.paddingX).toBe(1)
  expect(card?.props?.paddingX).toBe(1)
})

test('the desktop band fills the whole row and keeps its blocks in the middle', async ($, on) => {
  const { tree, card } = await fullBand($, on)

  expect(tree[0]?.props).toMatchObject({ width: '100%', justifyContent: 'center' })
  expect(card?.props?.backgroundColor).toBeUndefined()
  expect(card?.props).toMatchObject({
    width: '100%',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 2,
    flexWrap: 'nowrap',
    minWidth: 0,
    flexShrink: 1,
  })
})

test('the desktop band sets its blocks and its figures two cells apart', async ($, on) => {
  const { card, blocks } = await fullBand($, on)

  expect(card?.props).toMatchObject({ paddingX: 1, gap: 2, flexWrap: 'nowrap' })
  expect(blocks).toHaveLength(4)
  expect(blocks[2]?.props?.gap).toBe(2)
})

test('the desktop band writes small all but the percent and the id', async ($, on) => {
  const { texts } = await fullBand($, on)

  expect(texts.map(one => [one.text, one.props.size])).toEqual([
    ['#', undefined],
    [' 101', undefined],
    ['1 / 5 Tasks', 'footnote'],
    ['·', 'footnote'],
    ['20%', undefined],
    ['Table', 'footnote'],
    ['$5.19', 'footnote'],
    ['18 / 32 GB', 'footnote'],
    ['13 tests', 'footnote'],
    ['4:02', 'footnote'],
  ])
})

test('no block of the desktop band shrinks, while the card may follow its pane', async ($, on) => {
  const { tree, card, blocks } = await fullBand($, on)

  expect(card?.props).toMatchObject({ minWidth: 0, flexShrink: 1 })
  expect(blocks.map(node => node.props?.flexShrink)).toEqual([0, 0, 0, 0])
  // The face of the Table button keeps its width too.
  expect(tree.find(node => node.props?.backgroundColor === '#242834')?.props?.flexShrink).toBe(0)
})

// The table pane: what the app draws off the terminal, over the whole window when the Table button asks for it.
type Drawn = { type?: string; props?: Record<string, unknown>; children?: unknown[] }
type Pane = Awaited<ReturnType<typeof openPane>>['pane']

// Tasks with codes, a new mark, one of each state and a task with neither code nor mark.
const CODED = [
  '| Task | State |',
  '|---|---|',
  '| 🆕 ZED42 Sort the shelf | in progress (half) |',
  '| B12 Paint the fence | pending |',
  '| A1 Water the plants | done |',
  '| Phase 0 notes | dropped |',
  '| D2 Delta | blocked |',
].join('\n')

const numbered = (count: number) => {
  const rows = Array.from({ length: count }, (_, at) => `| T${at + 1} row ${at + 1} | pending |`)

  return ['| Task | State |', '|---|---|', ...rows].join('\n')
}

const statusOf = (text: string) => ({ files: { [`${DIR}/STATUS.md`]: text } })

const openPane = async ($: Engine, on: On, setup: Setup = {}) => {
  const made = world(on, { title: '101 - x', ...setup })
  await $.session.start(START)

  return { ...made, pane: await $.ui.mount({ ...PANE, surface: 'desktop' }) }
}

const childrenOf = (node: unknown) => ((node as Drawn | undefined)?.children ?? []).filter(Boolean) as Drawn[]

const saidBy = (node: unknown): string =>
  typeof node === 'string' ? node : ((node as Drawn).children ?? []).filter(Boolean).map(saidBy).join('')

// The parts of the card, from the top.
const layout = async (pane: { drawn: () => Promise<unknown> }) => childrenOf(childrenOf(await pane.drawn())[0])

// The table block of the card: the column header, then the rows between their hairlines.
const blockOf = async (pane: Pane) => childrenOf((await layout(pane))[3])

const taskRows = async (pane: Pane) => (await blockOf(pane)).slice(1).filter(node => node.props?.paddingY === 1)

// The names the page shows: the last column of each row.
const namesOf = async (pane: Pane) => (await taskRows(pane)).map(one => saidBy(childrenOf(one).at(-1)))

const tabsOf = async (pane: Pane) =>
  (await pane.findAll({ type: 'Button' }))
    .filter(one => one.key?.startsWith('tab-'))
    .map(one => [one.key, one.props.label, one.props.variant])

// The pager is the last part: its cells as read, and the filled one.
const pagerOf = async (pane: Pane) => {
  const cells = childrenOf((await layout(pane)).at(-1))

  return {
    cells: cells.map(cell => (cell.type === 'Button' ? cell.props?.label : saidBy(cell))).join(' '),
    current: cells.filter(cell => cell.props?.variant === 'primary').map(cell => cell.props?.label),
  }
}

const search = (pane: Pane, text: string, kind: 'change' | 'submit' = 'change') =>
  pane.input({ key: 'search', text, kind })

test('on the desktop the Table button asks for the pane over the whole window, with the keys and Escape to close', async ($, on) => {
  const { calls } = world(on, { title: '101 - x' })
  await $.session.start(START)

  for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    await band.press({ key: 'table' })
    await band.unmount()

    expect(calls.opened.at(-1)).toBe('item-tasks|101 tasks')
    // No color of the pane's own: the app's surface stays behind the card.
    expect(calls.openedAs.at(-1)).toEqual({ placement: 'full', closeOnEscape: true, focus: true })
  }

  expect(calls.openedAs).toHaveLength(3)
})

test('the terminal Table button and the command open the pane with no seat asked for', async ($, on) => {
  const { calls } = world(on, { title: '101 - x' })
  await $.session.start(START)

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await band.press({ key: 'table' })
  await band.unmount()
  await $.command.run({ ...COMMAND, command: 'item-tasks', args: '' })

  expect(calls.openedAs).toEqual([{}, {}])
})

test('the Table button opens the pane on every task, at its first page and with no search', async ($, on) => {
  const { pane } = await openPane($, on, statusOf(numbered(30)))
  await pane.press({ key: 'tab-2' })
  await search(pane, 'row')
  await pane.press({ key: 'page-2' })
  expect((await namesOf(pane))[0]).toBe('row 25')

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'table' })
  await band.unmount()

  expect((await tabsOf(pane))[0]).toEqual(['tab-0', 'All 30', 'primary'])
  expect((await pane.find({ type: 'Input' }))?.props.value).toBe('')
  expect(await pagerOf(pane)).toEqual({ cells: '‹ 1 2 3 ›', current: ['1'] })
  await pane.unmount()
})

test('pressing Table on the desktop draws no cell beside the prompt', async ($, on) => {
  world(on, { title: '101 - x' })
  engineCell(on)
  await $.session.start(START)

  const beside = await $.ui.mount({
    plugin: 'item-tasks',
    component: 'BesidePrompt',
    surface: 'desktop',
    props: { maxColumns: 20, floatRows: 30, floatColumns: 120, isWorking: false, view: {} },
  })
  const before = await beside.drawn()

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'table' })
  await band.unmount()

  // The engine's own cell, untouched: nothing floats over the chat.
  expect(await beside.drawn()).toEqual(before)
  expect((await beside.findAll({ type: 'Text' })).map(one => one.text)).toEqual(['engine'])
  expect(nodes(before).some(one => one.props?.position === 'absolute' || one.type === 'Client')).toBe(false)
  await beside.unmount()
})

test('the terminal pane keeps the grouped list in every seat, with no control', async ($, on) => {
  world(on, { title: '101 - x', files: { [`${DIR}/AUDIT.md`]: AUDIT } })
  await $.session.start(START)

  for (const placement of ['dock', 'inline', 'full'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, placement } })
    expect(await ui.find({ type: 'Button' })).toBeUndefined()
    expect(await ui.find({ type: 'Input' })).toBeUndefined()
    expect((await ui.findAll({ type: 'Text' })).map(one => one.text)).toEqual([
      '101 · Sample Item',
      '1/5 done · 20% ██░░░░░░░░░',
      ' · 1 in progress',
      ' · 1 question',
      ' · 1 blocked',
      'In progress (1)',
      'B parser (half way)',
      ' (half way)',
      'Question (1)',
      'C ask',
      'Blocked (1)',
      'D live (paused)',
      ' (paused)',
      'Pending (1)',
      'E next',
      'Done (1)',
      'A backup',
      'Dropped (1)',
      'F old (replaced)',
      ' (replaced)',
      'Final review (AUDIT.md)',
      '1/2 done · 50% ██████░░░░░',
      'Pending (1)',
      'Publish',
      'Done (1)',
      'Squash',
    ])
    await ui.unmount()
  }
})

test('off the terminal the pane is a centered card, at most 120 columns wide, with no border', async ($, on) => {
  world(on, { title: '101 - x' })
  await $.session.start(START)

  for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
    for (const [bodyColumns, width] of [
      [80, 80],
      [200, 120],
    ] as const) {
      const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns } })
      const outer = (await pane.drawn()) as Drawn

      expect(outer.props).toEqual({ width: '100%', justifyContent: 'center' })
      expect(childrenOf(outer)).toHaveLength(1)
      expect(childrenOf(outer)[0]?.props).toEqual({
        flexDirection: 'column',
        gap: 1,
        width,
        paddingX: 3,
        paddingY: 2,
        backgroundColor: '#1F2023',
      })
      await pane.unmount()
    }
  }
})

test('off the terminal the card is headed by the item and a Close button that closes the pane', async ($, on) => {
  const { calls } = world(on, { title: '101 - x' })
  await $.session.start(START)

  for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
    for (const placement of ['full', 'dock'] as const) {
      const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, placement } })
      const [head] = await layout(pane)

      expect(head?.props).toMatchObject({ justifyContent: 'space-between', alignItems: 'center' })
      expect(childrenOf(head).map(one => one.type)).toEqual(['Text', 'Button'])
      expect((await pane.find({ type: 'Text', text: '101 · Sample Item' }))?.props).toMatchObject({
        size: 'title',
        weight: 'bold',
      })
      expect((await pane.find({ key: 'close' }))?.props).toMatchObject({ role: 'dismiss', label: 'Close' })

      const closed = calls.closed.length
      await pane.press({ key: 'close' })
      expect(calls.closed.slice(closed)).toEqual(['item-tasks'])
      await pane.unmount()
    }
  }

  expect(calls.toasts).toEqual([])
})

test('the meter holds the done count, the percent and the counts that are not zero, each in its color', async ($, on) => {
  const strays = '| X early | done | v | d | u |\r\n\r\n'
  const { pane, files } = await openPane($, on, statusOf(strays + STATUS))
  const meterOf = async () => {
    const [, line] = await layout(pane)
    expect(line?.props).toMatchObject({ gap: 2, alignItems: 'center' })

    return childrenOf(line).map(one => [saidBy(one), one.props?.color])
  }

  expect(await meterOf()).toEqual([
    ['1 / 5 done', '#9CA3AF'],
    ['20%', '#FFFFFF'],
    ['1 in progress', '#60A5FA'],
    ['1 question', '#F59E0B'],
    ['1 blocked', '#F59E0B'],
    ['1 row outside the table', '#F59E0B'],
  ])
  expect((await pane.find({ type: 'Text', text: '20%' }))?.props.weight).toBe('semibold')

  files[`${DIR}/STATUS.md`] = '| Task | State |\n|---|---|\n| a | done |'
  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1' })
  expect(await meterOf()).toEqual([
    ['1 / 1 done', '#9CA3AF'],
    ['100%', '#4ADE80'],
  ])
  await pane.unmount()
})

test('the tabs carry their counts, the active one is filled and a press filters the rows', async ($, on) => {
  const { pane } = await openPane($, on)
  const labels = ['All 6', 'In progress 1', 'Pending 3', 'Done 1', 'Dropped 1']
  const tabs = (active: number) =>
    labels.map((label, at) => [`tab-${at}`, label, at === active ? 'primary' : 'secondary'])

  const [, , controls] = await layout(pane)
  expect(controls?.props).toMatchObject({ justifyContent: 'space-between', alignItems: 'center' })
  expect(await tabsOf(pane)).toEqual(tabs(0))
  const every = ['B parser (half way)', 'C ask', 'D live (paused)', 'E next', 'A backup', 'F old (replaced)']
  expect(await namesOf(pane)).toEqual(every)

  for (const [at, names] of [
    [2, ['C ask', 'D live (paused)', 'E next']],
    [3, ['A backup']],
    [4, ['F old (replaced)']],
    [1, ['B parser (half way)']],
    [0, every],
  ] as const) {
    await pane.press({ key: `tab-${at}` })
    expect(await namesOf(pane)).toEqual([...names])
    expect(await tabsOf(pane)).toEqual(tabs(at))
  }

  await pane.unmount()
})

test('a tab press goes back to the first page', async ($, on) => {
  const { pane } = await openPane($, on, statusOf(numbered(30)))

  await pane.press({ key: 'page-2' })
  await pane.press({ key: 'tab-2' })
  expect((await namesOf(pane))[0]).toBe('row 1')

  await pane.press({ key: 'page-1' })
  await pane.press({ key: 'tab-0' })
  expect((await namesOf(pane))[0]).toBe('row 1')
  await pane.unmount()
})

test('the search filters by code, by name and across both, whatever the case, and keeps the tab counts', async ($, on) => {
  const { pane } = await openPane($, on, statusOf(CODED))
  const all = ['Sort the shelf (half)', 'Delta', 'Paint the fence', 'Water the plants', 'Phase 0 notes']
  const input = async () => (await pane.find({ type: 'Input' }))?.props

  expect(await input()).toMatchObject({ placeholder: 'Search', value: '' })
  expect((await pane.find({ key: 'search' }))?.type).toBe('Input')
  expect(await namesOf(pane)).toEqual(all)

  for (const [query, names] of [
    ['b12', ['Paint the fence']],
    ['sort t', ['Sort the shelf (half)']],
    ['(HALF', ['Sort the shelf (half)']],
    ['a1 water', ['Water the plants']],
    ['', all],
  ] as const) {
    await search(pane, query)
    expect(await namesOf(pane)).toEqual([...names])
    expect((await input())?.value).toBe(query)
    expect((await tabsOf(pane))[0]).toEqual(['tab-0', 'All 5', 'primary'])
  }

  // Enter filters too.
  await search(pane, 'delta', 'submit')
  expect(await namesOf(pane)).toEqual(['Delta'])

  // The tab and the search add up.
  await pane.press({ key: 'tab-3' })
  expect(await namesOf(pane)).toEqual([])
  expect((await pane.find({ type: 'Text', text: 'No tasks' }))?.props.color).toBe('#6B7280')
  expect(await pagerOf(pane)).toEqual({ cells: '‹ 1 ›', current: ['1'] })
  await pane.unmount()
})

test('a new search goes back to the first page, and the same one sent again does not', async ($, on) => {
  const { pane } = await openPane($, on, statusOf(numbered(30)))

  await pane.press({ key: 'page-2' })
  await search(pane, 'row')
  expect((await namesOf(pane))[0]).toBe('row 1')

  await pane.press({ key: 'page-1' })
  await search(pane, 'row', 'submit')
  expect((await namesOf(pane))[0]).toBe('row 13')
  await pane.unmount()
})

const HEADERS: [string, string, (readonly [string, number | undefined])[]][] = [
  [
    'with codes and a new task',
    CODED,
    [
      ['State', 14],
      ['New', 6],
      ['ID', 5],
      ['Task', undefined],
    ],
  ],
  [
    'with neither',
    STATUS,
    [
      ['State', 14],
      ['Task', undefined],
    ],
  ],
  [
    'with short codes alone',
    numbered(3),
    [
      ['State', 14],
      ['ID', 2],
      ['Task', undefined],
    ],
  ],
  [
    'with a new task alone',
    '| Task | State |\n|---|---|\n| 🆕 Write docs | pending |',
    [
      ['State', 14],
      ['New', 6],
      ['Task', undefined],
    ],
  ],
]

for (const [when, text, columns] of HEADERS) {
  test(`the column header of a table ${when} names the columns its rows use`, async ($, on) => {
    const { pane } = await openPane($, on, statusOf(text))
    const [header] = await blockOf(pane)
    const [first] = await taskRows(pane)

    expect(header?.props).toMatchObject({ gap: 2, paddingY: 1 })
    expect(childrenOf(header).map(one => [saidBy(one), one.props?.width])).toEqual(columns)
    expect(childrenOf(first).map(one => one.props?.width)).toEqual(columns.map(([, width]) => width))
    for (const [name] of columns) {
      expect((await pane.find({ type: 'Text', text: name }))?.props).toMatchObject({
        color: '#6B7280',
        size: 'footnote',
        weight: 'semibold',
      })
    }
    await pane.unmount()
  })
}

test('a row holds its state badge, the new mark, the code and the name', async ($, on) => {
  const text = [CODED, '| Q1 Ask it | question |', '| Odd one | wip |'].join('\n')
  const { pane } = await openPane($, on, statusOf(text))
  const rows = await taskRows(pane)
  const cells = rows.map(childrenOf)
  const badges = cells.map(([state]) => {
    const [badge] = childrenOf(state)
    const [word] = childrenOf(badge)
    expect(badge?.props).toMatchObject({ paddingX: 1 })
    expect(word?.props).toMatchObject({ size: 'footnote' })

    return [saidBy(word), word?.props?.color, badge?.props?.backgroundColor]
  })

  expect(badges).toEqual([
    ['In progress', '#60A5FA', '#1F2B3C'],
    ['Question', '#F59E0B', '#352A19'],
    ['Blocked', '#F59E0B', '#352A19'],
    ['Pending', '#9CA3AF', '#1E212B'],
    ['Other', '#9CA3AF', '#1E212B'],
    ['Done', '#4ADE80', '#1A2E26'],
    ['Dropped', '#6B7280', '#1A1C22'],
  ])
  for (const one of rows) expect(one.props).toMatchObject({ gap: 2, alignItems: 'center', paddingY: 1 })

  expect(cells.map(([, mark]) => saidBy(mark))).toEqual(['NEW', '', '', '', '', '', ''])
  expect((await pane.find({ type: 'Text', text: 'NEW' }))?.props).toMatchObject({ color: '#2DD4BF', weight: 'bold' })
  expect(nodes(cells[0]?.[1]).some(one => one.props?.backgroundColor === '#173234')).toBe(true)

  expect(cells.map(([, , id]) => saidBy(id))).toEqual(['ZED42', 'Q1', 'D2', 'B12', '', 'A1', ''])
  expect((await pane.find({ type: 'Text', text: 'ZED42' }))?.props).toMatchObject({ mono: true, color: '#C9CED8' })

  expect(cells.map(one => saidBy(one[3]))).toEqual([
    'Sort the shelf (half)',
    'Ask it',
    'Delta',
    'Paint the fence',
    'Odd one (wip)',
    'Water the plants',
    'Phase 0 notes',
  ])
  for (const one of cells) expect(one[3]?.props).toMatchObject({ wrap: 'truncate-end' })
  await pane.unmount()
})

test('the column header, the hairlines and the rows are one block of the card, with no gap between them', async ($, on) => {
  const { pane } = await openPane($, on, { files: { [`${DIR}/STATUS.md`]: numbered(2), [`${DIR}/AUDIT.md`]: AUDIT } })
  const parts = await layout(pane)

  // Header, meter, controls, the table block, the final review line and the pager: the card's gap parts these alone.
  expect(parts).toHaveLength(6)
  expect(parts[3]?.props).toEqual({ flexDirection: 'column' })
  expect(childrenOf(parts[3])).toHaveLength(6)
  expect(saidBy(parts[4])).toBe('Final review: 1 / 2 done · 50%')
  await pane.unmount()
})

test('a hairline parts the column header from the rows and follows each row', async ($, on) => {
  const { pane } = await openPane($, on, statusOf(numbered(2)))
  const kinds = async () =>
    (await blockOf(pane))
      .slice(1)
      .map(one => (one.props?.height === 0.1 ? 'line' : one.props?.paddingY === 1 ? 'row' : saidBy(one)))

  expect(await kinds()).toEqual(['line', 'row', 'line', 'row', 'line'])
  for (const line of (await blockOf(pane)).filter(one => one.props?.height === 0.1)) {
    expect(line.props).toEqual({ height: 0.1, backgroundColor: '#262A33' })
  }

  await search(pane, 'zzz')
  expect(await kinds()).toEqual(['line', 'No tasks'])
  await pane.unmount()
})

test('a page holds 12 rows', async ($, on) => {
  const { pane } = await openPane($, on, statusOf(numbered(13)))

  expect(await namesOf(pane)).toEqual(Array.from({ length: 12 }, (_, at) => `row ${at + 1}`))
  await pane.press({ key: 'page-1' })
  expect(await namesOf(pane)).toEqual(['row 13'])
  await pane.unmount()
})

const PAGERS: [number, string, string, string][] = [
  [1, '‹ 1 ›', '‹ 1 ›', '‹ 1 ›'],
  [7, '‹ 1 2 3 4 5 6 7 ›', '‹ 1 2 3 4 5 6 7 ›', '‹ 1 2 3 4 5 6 7 ›'],
  [8, '‹ 1 2 … 8 ›', '‹ 1 2 3 4 5 … 8 ›', '‹ 1 … 7 8 ›'],
  [37, '‹ 1 2 … 37 ›', '‹ 1 … 18 19 20 … 37 ›', '‹ 1 … 36 37 ›'],
]

for (const [pages, first, middle, last] of PAGERS) {
  test(`the pager of ${pages} pages shows its ends, the current page and its neighbors`, async ($, on) => {
    const { pane } = await openPane($, on, statusOf(numbered(pages * 12)))
    const at = Math.floor((pages - 1) / 2)
    const topOf = async () => (await namesOf(pane))[0]

    expect(await pagerOf(pane)).toEqual({ cells: first, current: ['1'] })
    for (let turned = 0; turned < at; turned += 1) await pane.press({ key: 'page-next' })
    expect(await pagerOf(pane)).toEqual({ cells: middle, current: [`${at + 1}`] })
    expect(await topOf()).toBe(`row ${at * 12 + 1}`)
    await pane.press({ key: `page-${pages - 1}` })
    expect(await pagerOf(pane)).toEqual({ cells: last, current: [`${pages}`] })
    expect(await topOf()).toBe(`row ${(pages - 1) * 12 + 1}`)
    await pane.unmount()
  })
}

test('the arrows turn one page, do nothing at the ends and count each press', async ($, on) => {
  const { pane } = await openPane($, on, statusOf(numbered(25)))
  const after = async (key: string) => {
    await pane.press({ key })

    return (await namesOf(pane))[0]
  }

  const bar = (await layout(pane)).at(-1)
  expect(bar?.props).toMatchObject({ justifyContent: 'center', alignItems: 'center', gap: 1 })
  expect(await after('page-prev')).toBe('row 1')
  expect(await after('page-next')).toBe('row 13')
  expect(await after('page-next')).toBe('row 25')
  expect(await after('page-next')).toBe('row 25')
  expect(await after('page-prev')).toBe('row 13')
  expect(await after('page-0')).toBe('row 1')

  // Two presses with no wait between them each move one page.
  await Promise.all([pane.press({ key: 'page-next' }), pane.press({ key: 'page-next' })])
  expect((await namesOf(pane))[0]).toBe('row 25')
  await pane.unmount()
})

test('a list that shrinks under the current page shows the new last page', async ($, on) => {
  const { pane, files } = await openPane($, on, statusOf(numbered(30)))
  await search(pane, 'row')
  await pane.press({ key: 'page-2' })

  files[`${DIR}/STATUS.md`] = numbered(14)
  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1' })
  expect(await namesOf(pane)).toEqual(['row 13', 'row 14'])
  expect(await pagerOf(pane)).toEqual({ cells: '‹ 1 2 ›', current: ['2'] })

  // The arrow counts from the page shown, not from the one that is gone.
  await pane.press({ key: 'page-prev' })
  expect((await namesOf(pane))[0]).toBe('row 1')
  await pane.unmount()
})

const WAITING = '| Task | State |\n|---|---|\n| a | done |\n| b | question |\n| c | blocked |\n| d | blocked |'

const REVIEWS: [string, string | undefined, [string, string][]][] = [
  ['with nothing waiting', AUDIT, [['Final review: 1 / 2 done · 50%', '#9CA3AF']]],
  [
    'with tasks waiting',
    WAITING,
    [
      ['Final review: 1 / 4 done · 25%', '#9CA3AF'],
      ['1 question', '#F59E0B'],
      ['2 blocked', '#F59E0B'],
    ],
  ],
  ['with a table of no rows', '| Task | State |\n|---|---|', []],
  ['with no AUDIT.md', undefined, []],
]

for (const [when, audit, texts] of REVIEWS) {
  test(`the final review line ${when}`, async ($, on) => {
    const { pane } = await openPane($, on, { files: audit === undefined ? {} : { [`${DIR}/AUDIT.md`]: audit } })
    const parts = await layout(pane)
    // It sits right over the pager, after the table block.
    const line = parts.at(-2)

    if (texts.length === 0) {
      expect(line?.props).toEqual({ flexDirection: 'column' })
      expect(await pane.find({ type: 'Text', text: /Final review/ })).toBeUndefined()
    } else {
      expect(childrenOf(line).map(one => [saidBy(one), one.props?.color])).toEqual(texts)
    }
    await pane.unmount()
  })
}

const MESSAGES: [string, Setup, string, string][] = [
  ['with no item', { title: 'T12 - docs' }, 'Item tasks', 'No item for this session. Use /item-tasks NNN.'],
  [
    'with no items root',
    { root: null },
    'Item tasks',
    'No items root. Set it in the mod settings or run /item-tasks root <path>.',
  ],
  [
    'with no STATUS.md',
    { items: ['101 - Sample Item'], readFail: 'STATUS.md' },
    '101 · Sample Item',
    'No STATUS.md in 101 - Sample Item.',
  ],
]

for (const [when, setup, title, message] of MESSAGES) {
  test(`${when} the table pane says so under its header and can still be closed`, async ($, on) => {
    const { pane, calls } = await openPane($, on, setup)
    const [head, said, ...rest] = await layout(pane)

    expect(childrenOf(head).map(one => one.type)).toEqual(['Text', 'Button'])
    expect(saidBy(childrenOf(head)[0])).toBe(title)
    expect(saidBy(said)).toBe(message)
    expect(rest).toEqual([])
    await pane.press({ key: 'close' })
    expect(calls.closed).toEqual(['item-tasks'])
    await pane.unmount()
  })
}

test('with no STATUS.md the final review still shows under the message', async ($, on) => {
  const { pane } = await openPane($, on, {
    items: ['101 - Sample Item'],
    readFail: 'STATUS.md',
    files: { [`${DIR}/AUDIT.md`]: AUDIT },
  })
  const [, said, review, ...rest] = await layout(pane)

  expect(saidBy(said)).toBe('No STATUS.md in 101 - Sample Item.')
  expect(saidBy(review)).toBe('Final review: 1 / 2 done · 50%')
  expect(rest).toEqual([])
  await pane.unmount()
})

test('a very long name is cut to 300 characters', async ($, on) => {
  const long = `| Task | State |\n|---|---|\n| R1 ${'n'.repeat(500)} | pending |`
  const { pane } = await openPane($, on, statusOf(long))

  expect(await namesOf(pane)).toEqual(['n'.repeat(300)])
  await pane.unmount()
})

// What the pane stores is what the `table` entry of the types contract declares.
test('the view state is written under `table` as a tab, a page and a query', async ($, on) => {
  const written: unknown[] = []
  on('state.set', (_, e, next) => {
    if (String((e as { key?: unknown }).key) === 'table') written.push((e as { value?: unknown }).value)

    return next(e)
  })
  const { pane } = await openPane($, on, statusOf(numbered(30)))

  await pane.press({ key: 'tab-2' })
  await pane.press({ key: 'page-1' })
  await search(pane, 'row')

  // The shape tag makes a value an earlier version stored start over.
  const stored = (value: object) => ({ shape: 'table-2', value: { item: '101', ...value } })
  expect(written).toEqual([
    // The item shown, noted when the session starts.
    stored({ tab: 0, page: 0, query: '' }),
    stored({ tab: 2, page: 0, query: '' }),
    stored({ tab: 2, page: 1, query: '' }),
    stored({ tab: 2, page: 0, query: 'row' }),
  ])
  await pane.unmount()
})

for (const [free, color] of [
  [3, '#F87171'],
  [9, '#FACC15'],
] as const) {
  test(`off the terminal the band draws ${free} GB of free memory in ${color}`, async ($, on) => {
    const { clock, host } = world(on, WINDOWS)
    host.stdout = at => `33972215808 ${free * 2 ** 30} 1000000 4000000 ${at}\n`
    await startAndRead($, clock)

    for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
      const ui = await $.ui.mount({ ...BAND, surface })
      expect((await ui.find({ type: 'Text', text: `${free} / 32 GB` }))?.props.color).toBe(color)
      await ui.unmount()
    }
  })
}

for (const [done, total, percent, color] of [
  [1, 2, '50%', '#FACC15'],
  [4, 5, '80%', '#4ADE80'],
] as const) {
  test(`off the terminal the band draws ${percent} in ${color}`, async ($, on) => {
    const rows = Array.from({ length: total }, (_, at) => `| task ${at} | ${at < done ? 'done' : 'pending'} |`)
    world(on, { title: '101 - x', ...statusOf(['| Task | State |', '|---|---|', ...rows].join('\n')) })
    await $.session.start(START)

    for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
      const ui = await $.ui.mount({ ...BAND, surface })
      expect((await ui.find({ type: 'Text', text: percent }))?.props.color).toBe(color)
      await ui.unmount()
    }
  })
}

test('a task with a state the table does not know is counted and listed under Pending', async ($, on) => {
  const { pane } = await openPane($, on, statusOf('| Task | State |\n|---|---|\n| Sort the shelf | wip |\n| Paint the fence | done |'))

  expect((await tabsOf(pane)).map(([, label]) => label)).toEqual(['All 2', 'In progress 0', 'Pending 1', 'Done 1', 'Dropped 0'])
  expect((await pane.find({ type: 'Text', text: / done$/ }))?.text).toBe('1 / 2 done')
  await pane.press({ key: 'tab-2' })
  expect(await namesOf(pane)).toEqual(['Sort the shelf (wip)'])
  await pane.unmount()
})

test('the terminal band keeps its figures at 39 columns', async ($, on) => {
  const { usage, run, clock } = world(on, WINDOWS)
  usage.cost = { usd: 1.23 }
  run.text = '# pass 13\n# fail 0\n'
  await startAndRead($, clock)
  await $.tool.call({ tool: 'Bash', command: 'npm test' })

  const ui = await $.ui.mount({ ...bandAt(39), surface: 'terminal' })
  expect((await ui.findAll({ type: 'Text', text: /^· / })).map(one => one.text)).toEqual(['· $1.23', MEMORY, '· ✓ 13 tests'])
  await ui.unmount()
})

test('the terminal pane says when the item has no STATUS.md', async ($, on) => {
  world(on, { title: '101 - x', items: ['101 - Sample Item'], readFail: 'STATUS.md' })
  await $.session.start(START)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /STATUS/ }))?.text).toBe('No STATUS.md in 101 - Sample Item.')
  await ui.unmount()
})

// Thirteen dropped tasks: a second page under the last tab.
const DROPPED = ['| Task | State |', '|---|---|', ...Array.from({ length: 13 }, (_, at) => `| row ${at + 1} | dropped |`)].join('\n')

for (const [when, held, tab, first] of [
  ['past the end', { tab: 9, page: 99 }, 'tab-4', 'row 13'],
  ['before the start', { tab: -3, page: -5 }, 'tab-0', 'row 1'],
] as const) {
  test(`a stored tab and page ${when} are clamped when read`, async ($, on) => {
    on('state.get', (_, e, next) =>
      String((e as { key?: unknown }).key) === 'table'
        ? ({ value: { value: { shape: 'table-2', value: { item: '101', query: '', ...held } }, version: 1 } } as never)
        : next(e),
    )
    const { pane } = await openPane($, on, statusOf(DROPPED))

    expect((await tabsOf(pane)).filter(([, , variant]) => variant === 'primary').map(([key]) => key)).toEqual([tab])
    expect((await namesOf(pane))[0]).toBe(first)
    await pane.unmount()
  })
}

// Off the terminal a weight is drawn with its older `bold` spelling beside it.
const sameDrawing = (tree: unknown) => JSON.parse(JSON.stringify(tree), (key, value) => (key === 'bold' ? undefined : value))

// The table needs room: a narrow pane and the small seat list the groups, as the terminal does.
for (const [when, surface, bodyColumns, placement, isTable] of [
  ['a desktop pane of 63 columns', 'desktop', 63, 'dock', false],
  ['a desktop pane of 64 columns', 'desktop', 64, 'dock', true],
  ['the small seat at 120 columns', 'desktop', 120, 'widget', false],
  ['a phone of 40 columns', 'mobile', 40, 'full', false],
] as const) {
  test(`${when} draws the ${isTable ? 'table' : 'grouped list, whose names wrap'}`, async ($, on) => {
    world(on, { title: '101 - x' })
    await $.session.start(START)
    const props = { ...PANE.props, bodyColumns, placement }
    const pane = await $.ui.mount({ ...PANE, surface, props })

    if (isTable) {
      expect(childrenOf(await pane.drawn())[0]?.props?.width).toBe(bodyColumns)
      expect((await pane.find({ type: 'Input' }))?.props.placeholder).toBe('Search')
    } else {
      const terminal = await $.ui.mount({ ...PANE, surface: 'terminal', props })
      expect(sameDrawing(await pane.drawn())).toEqual(sameDrawing(await terminal.drawn()))
      expect(await pane.find({ type: 'Button' })).toBeUndefined()
      expect((await pane.find({ type: 'Text', text: /B parser/ }))?.props.wrap).toBeUndefined()
      await terminal.unmount()
    }
    await pane.unmount()
  })
}

test('the search ignores blanks at the ends, while the field keeps what was typed', async ($, on) => {
  const { pane } = await openPane($, on, statusOf(CODED))

  await search(pane, '  b12 ')
  expect(await namesOf(pane)).toEqual(['Paint the fence'])
  expect((await pane.find({ type: 'Input' }))?.props.value).toBe('  b12 ')

  await search(pane, '   ')
  expect(await namesOf(pane)).toHaveLength(5)
  await pane.unmount()
})

for (const [when, typed, held] of [
  ['200 characters', 'x'.repeat(250), 'x'.repeat(200)],
  ['whole characters', `${'x'.repeat(199)}\u{1F9E0}`, 'x'.repeat(199)],
] as const) {
  test(`the search holds ${when}`, async ($, on) => {
    const { pane } = await openPane($, on)

    await search(pane, typed)
    expect((await pane.find({ type: 'Input' }))?.props.value).toBe(held)
    await pane.unmount()
  })
}

test('the search reads the whole name and note, not only the part drawn', async ($, on) => {
  const long = `| Task | State |\n|---|---|\n| A1 ${'n'.repeat(350)} needle | pending (on a thread) |\n| B12 other | pending |`
  const { pane } = await openPane($, on, statusOf(long))

  for (const query of ['needle', 'thread']) {
    await search(pane, query)
    expect(await namesOf(pane)).toEqual(['n'.repeat(300)])
  }
  await pane.unmount()
})

test('a name is never cut in the middle of a character of two code units', async ($, on) => {
  const long = `| Task | State |\n|---|---|\n| A1 ${'n'.repeat(299)}\u{1F9E0} tail | pending |`
  const { pane } = await openPane($, on, statusOf(long))

  expect(await namesOf(pane)).toEqual(['n'.repeat(299)])
  await pane.unmount()
})

test('a page number pressed with no wait after a tab keeps the tab', async ($, on) => {
  const { pane } = await openPane($, on, statusOf(numbered(30)))

  await Promise.all([pane.press({ key: 'tab-2' }), pane.press({ key: 'page-1' })])

  expect((await tabsOf(pane))[2]).toEqual(['tab-2', 'Pending 30', 'primary'])
  expect((await namesOf(pane))[0]).toBe('row 13')
  await pane.unmount()
})

const OTHER = { [`${ROOT}/102 - Other Item/STATUS.md`]: '| Task | State |\n|---|---|\n| Water the plants | done |' }

// Takes the pane away from where it starts: another tab, a search and the second page.
const wander = async (pane: Pane) => {
  await pane.press({ key: 'tab-2' })
  await search(pane, 'row')
  await pane.press({ key: 'page-1' })
}

// All, the first page and no search.
const expectStart = async (pane: Pane, total: number) => {
  expect((await tabsOf(pane))[0]).toEqual(['tab-0', `All ${total}`, 'primary'])
  expect((await pane.find({ type: 'Input' }))?.props.value).toBe('')
  expect((await pagerOf(pane)).current).toEqual(['1'])
}

test('the command with no arguments opens the pane at its start', async ($, on) => {
  const { pane } = await openPane($, on, statusOf(numbered(30)))
  await wander(pane)

  await $.command.run({ ...COMMAND, command: 'item-tasks', args: '' })

  await expectStart(pane, 30)
  await pane.unmount()
})

test('the terminal Table button leaves the table as it was', async ($, on) => {
  const { pane, calls } = await openPane($, on, statusOf(numbered(30)))
  await wander(pane)

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await band.press({ key: 'table' })
  await band.unmount()

  expect(calls.opened).toEqual(['item-tasks|101 tasks'])
  expect((await tabsOf(pane))[2]).toEqual(['tab-2', 'Pending 30', 'primary'])
  expect((await pane.find({ type: 'Input' }))?.props.value).toBe('row')
  expect((await namesOf(pane))[0]).toBe('row 13')
  await pane.unmount()
})

test('another item shown starts the table over, and so does coming back', async ($, on) => {
  const { pane } = await openPane($, on, { files: { [`${DIR}/STATUS.md`]: numbered(30), ...OTHER } })
  await wander(pane)

  await $.command.run({ ...COMMAND, command: 'item-tasks', args: '102' })
  expect(await namesOf(pane)).toEqual(['Water the plants'])
  await expectStart(pane, 1)

  await search(pane, 'water')
  await $.command.run({ ...COMMAND, command: 'item-tasks', args: '101' })
  await expectStart(pane, 30)
  await pane.unmount()
})

test('after a search on one item, Table on another item shows its rows', async ($, on) => {
  const { pane } = await openPane($, on, { files: { [`${DIR}/STATUS.md`]: numbered(30), ...OTHER } })
  await wander(pane)
  await $.command.run({ ...COMMAND, command: 'item-tasks', args: '102' })

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'table' })
  await band.unmount()

  expect(await namesOf(pane)).toEqual(['Water the plants'])
  await pane.unmount()
})

test('a table state that cannot be written never stops the pane from opening', async ($, on) => {
  on('state.set', (_, e, next) =>
    String((e as { key?: unknown }).key) === 'table' ? ({ value: undefined } as never) : next(e),
  )
  const { calls } = world(on, { title: '101 - x' })
  await $.session.start(START)

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'table' })
  await band.unmount()
  await $.command.run({ ...COMMAND, command: 'item-tasks', args: '' })

  expect(calls.opened).toEqual(['item-tasks|101 tasks', 'item-tasks|101 tasks'])
})

test('a close the app refuses is reported', async ($, on) => {
  const { pane, calls } = await openPane($, on, { isCloseBroken: true })

  await pane.press({ key: 'close' })

  expect(calls.toasts).toEqual(['item-tasks: the pane could not be closed'])
  await pane.unmount()
})
