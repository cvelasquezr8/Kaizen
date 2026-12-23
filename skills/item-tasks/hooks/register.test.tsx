import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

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
    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  return { files, calls, clock, store, gate, usage, run, session, host }
}

const CARD = {
  plugin: 'item-tasks',
  component: 'BesidePrompt',
  props: { maxColumns: 20, floatRows: 30, floatColumns: 120, isWorking: false, view: {} },
} as const

const START = { cwd: '/', surface: 'terminal', isInteractive: true } as const

const COMMAND = {
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
} as const

const TYPED = { wait: false, origin: { kind: 'composer' } } as const

test('the band shows counts and percent, not the current task', async ($, on) => {
  world(on, { title: '101 - Sample Item (Phase A)' })
  await $.session.start(START)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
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

const openCard = async ($: Engine) => {
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'table' })
  await band.unmount()
}

const cardTexts = async (card: { findAll: (query: { type: 'Text'; in?: string }) => Promise<{ text: string }[]> }) =>
  (await card.findAll({ type: 'Text', in: 'card' })).map(t => t.text)

const tasksIn = (texts: string[]) => texts.filter(text => /^[A-F] /.test(text))

test('on the desktop the Table button toggles a floating card instead of the pane', async ($, on) => {
  const { calls } = world(on, { title: '101 - x' })
  engineCell(on)
  await $.session.start(START)

  const closed = await $.ui.mount({ ...CARD, surface: 'desktop' })
  expect(await closed.find({ type: 'Text', text: /Sample Item/ })).toBeUndefined()
  await closed.unmount()

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'table' })
  expect(calls.opened).toEqual([])

  const card = await $.ui.mount({ ...CARD, surface: 'desktop' })
  // A cell of width 0 holding the absolute Box that floats over the chat.
  const drawn = nodes(await card.drawn())
  const cell = drawn.find(node => node.props?.width === 0)
  expect(cell?.children?.[0]).toBe(drawn.find(node => node.props?.position === 'absolute'))
  expect(drawn.find(node => node.props?.position === 'absolute')?.props).toMatchObject({
    anchor: 'above',
    borderStyle: 'round',
  })
  expect(drawn.filter(node => node.type === 'Client').map(node => node.props?.width)).toEqual(['100%'])
  expect((await card.find({ type: 'Text', text: /Sample Item/ }))?.text).toBe('101 · Sample Item')
  await card.unmount()

  await band.press({ key: 'table' })
  const again = await $.ui.mount({ ...CARD, surface: 'desktop' })
  expect(await again.find({ type: 'Text', text: /Sample Item/ })).toBeUndefined()
  await again.unmount()
  await band.unmount()
})

test('the card opens on All, with a tab per kind and every task in order', async ($, on) => {
  world(on, { title: '101 - x', files: { [`${DIR}/AUDIT.md`]: AUDIT } })
  await $.session.start(START)
  await openCard($)

  const card = await $.ui.mount({ ...CARD, surface: 'desktop' })
  const texts = await cardTexts(card)

  expect(texts.slice(0, 5)).toEqual(['All 6', 'In progress 1', 'Pending 3', 'Done 1', 'Dropped 1'])
  expect((await card.find({ type: 'Text', text: /^All 6$/, in: 'card' }))?.props.inverse).toBe(true)
  expect(tasksIn(texts)).toEqual(['B parser (half way)', 'C ask', 'D live (paused)', 'E next', 'A backup', 'F old (replaced)'])
  expect(texts).toContain('1–6 of 6')
  const host = (await card.findAll({ type: 'Text' })).map(t => t.text)
  expect(host).toContain('Final review: 1/2 done · 50% ██████░░░░░')
  await card.unmount()
})

test('a click on a tab or the Left key filters the tasks', async ($, on) => {
  world(on, { title: '101 - x' })
  await $.session.start(START)
  await openCard($)
  const card = await $.ui.mount({ ...CARD, surface: 'desktop' })

  // Tabs sit two cells apart: "All 6" 0-4, "In progress 1" 7-19, "Pending 3" 22-30, "Done 1" 33-38, "Dropped 1" 41-49.
  await card.pointer({ type: 'down', x: 34, y: 0, button: 'left', in: 'card' })
  expect(tasksIn(await cardTexts(card))).toEqual(['A backup'])
  expect((await card.find({ type: 'Text', text: /^Done 1$/, in: 'card' }))?.props.inverse).toBe(true)

  // A right click leaves the tab as it is; the labels never wrap, so the hit zones stay on row 0.
  await card.pointer({ type: 'down', x: 25, y: 0, button: 'right', in: 'card' })
  expect(tasksIn(await cardTexts(card))).toEqual(['A backup'])
  expect((await card.find({ type: 'Text', text: /^Pending 3$/, in: 'card' }))?.props.wrap).toBe('truncate-end')

  await card.pointer({ type: 'down', x: 25, y: 0, button: 'left', in: 'card' })
  expect(tasksIn(await cardTexts(card))).toEqual(['C ask', 'D live (paused)', 'E next'])

  await card.key({ key: 'left', in: 'card' })
  expect(tasksIn(await cardTexts(card))).toEqual(['B parser (half way)'])

  await card.key({ key: 'left', in: 'card' })
  await card.key({ key: 'left', in: 'card' })
  expect(tasksIn(await cardTexts(card))).toEqual(['F old (replaced)'])
  await card.unmount()
})

test('a short card scrolls with the keys and the footer arrows', async ($, on) => {
  world(on, { title: '101 - x' })
  await $.session.start(START)
  await openCard($)
  // Two border rows, the title and the summary leave four: the tabs, two tasks and the footer.
  const card = await $.ui.mount({ ...CARD, props: { ...CARD.props, floatRows: 8 }, surface: 'desktop' })

  expect(tasksIn(await cardTexts(card))).toEqual(['B parser (half way)', 'C ask'])
  expect(await cardTexts(card)).toContain('1–2 of 6')

  await card.key({ key: 'down', in: 'card' })
  expect(tasksIn(await cardTexts(card))).toEqual(['C ask', 'D live (paused)'])

  await card.key({ key: 'pagedown', in: 'card' })
  expect(tasksIn(await cardTexts(card))).toEqual(['E next', 'A backup'])
  expect(await cardTexts(card)).toContain('4–5 of 6')

  await card.key({ key: 'end', in: 'card' })
  expect(tasksIn(await cardTexts(card))).toEqual(['A backup', 'F old (replaced)'])

  // The footer is the last row: the up arrow at column 0, the down arrow at column 2.
  await card.pointer({ type: 'down', x: 0, y: 3, button: 'left', in: 'card' })
  expect(tasksIn(await cardTexts(card))).toEqual(['D live (paused)', 'E next'])
  await card.pointer({ type: 'down', x: 2, y: 3, button: 'left', in: 'card' })
  expect(tasksIn(await cardTexts(card))).toEqual(['A backup', 'F old (replaced)'])

  await card.key({ key: 'home', in: 'card' })
  expect(tasksIn(await cardTexts(card))).toEqual(['B parser (half way)', 'C ask'])
  await card.unmount()
})

test('with no room the card keeps its title, lists no task and never overflows', async ($, on) => {
  world(on, { title: '101 - x' })
  await $.session.start(START)
  await openCard($)

  const card = await $.ui.mount({ ...CARD, props: { ...CARD.props, floatRows: 6 }, surface: 'desktop' })

  expect((await card.findAll({ type: 'Text' })).map(t => t.text)).toContain('101 · Sample Item')
  expect(nodes(await card.drawn()).filter(node => node.type === 'Client')).toHaveLength(0)
  expect((await card.find({ type: 'Text', text: /Sample Item/ }))?.props.wrap).toBe('truncate-end')
  await card.unmount()
})

test('the card stays on the desktop and says when the item has no STATUS.md', async ($, on) => {
  const { files } = world(on, { title: '101 - x' })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine</Text>
  })
  delete files[`${DIR}/STATUS.md`]
  await $.session.start(START)
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'table' })
  await band.unmount()

  const terminal = await $.ui.mount({ ...CARD, surface: 'terminal' })
  expect((await terminal.findAll({ type: 'Text' })).map(t => t.text)).toEqual(['engine'])
  await terminal.unmount()

  const card = await $.ui.mount({ ...CARD, surface: 'desktop' })
  expect((await card.find({ type: 'Text', text: /No STATUS\.md/ }))?.text).toBe('No STATUS.md in 101 - Sample Item.')
  await card.unmount()
})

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

  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await desktop.find({ type: 'Text', text: /^102 · 0/ }))?.text).toBe('102 · 0/0')
  await desktop.unmount()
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

  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await desktop.find({ type: 'Text', text: /^101 · / }))?.text).toBe('101 · 0/0 done · 0% ░░░░░░░░░░░')
  await desktop.unmount()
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

  for (const surface of ['terminal', 'desktop'] as const) {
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
    expect(row?.props.width).toBe(surface === 'terminal' ? 80 : undefined)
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

test('the footer experiments are gone: no cell beside the prompt while the card is closed and no hint line tree', async ($, on) => {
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

test('ST.g rows outside the table are flagged in the band and in the card meter', async ($, on) => {
  const strays = ['| X early | done | v | d | u |', '| Y early | pending | v | d | u |', ''].join('\r\n')
  world(on, { title: '101 - x', files: { [`${DIR}/STATUS.md`]: strays + STATUS } })
  engineCell(on)
  await $.session.start(START)

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const flag = await band.find({ type: 'Text', text: /outside the table/ })
  expect(flag?.text).toBe(' · 2 rows outside the table')
  expect(flag?.props.color).toBe('warning')
  expect((await band.find({ type: 'Text', text: /^101 · / }))?.text).toBe('101 · 1/5 done · 20% ██░░░░░░░░░')
  await band.press({ key: 'table' })
  await band.unmount()

  const card = await $.ui.mount({ ...CARD, surface: 'desktop' })
  const meter = await card.find({ type: 'Text', text: /outside the table/ })
  expect(meter?.text).toBe(' · 2 rows outside the table')
  expect(meter?.props.color).toBe('warning')
  await card.unmount()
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

  for (const surface of ['terminal', 'desktop'] as const) {
    expect(await bandParts($, surface)).toEqual(['· $1.23', MEMORY, CPU, '· ✓ 13 tests'])
  }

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
