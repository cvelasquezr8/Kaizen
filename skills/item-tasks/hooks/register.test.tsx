import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

const ROOT = '/items'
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
  }
  const clock = mock.clock(on)
  // Holds the next read of the main table until the test lets it go.
  const gate = { isHeld: false, wait: Promise.resolve() }
  const store = new Map<string, unknown>()
  if (setup.root !== null) {
    store.set('root', setup.root ?? ROOT)
  }
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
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
  on('session.id', () => ({ value: 's1' }))
  on('session.info', () => ({
    value: { transcriptPath: '/t/s1.jsonl' },
  }))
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

  return { files, calls, clock, store, gate }
}

const START = { cwd: '/', surface: 'terminal', isInteractive: true } as const

const COMMAND = {
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
} as const

const TYPED = { wait: false, origin: { kind: 'composer' } } as const

test('the band shows counts, percent and the first in-progress task', async ($, on) => {
  world(on, { title: '101 - Sample Item (Phase A)' })
  await $.session.start(START)

  for (const surface of ['terminal', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const line = await ui.find({ type: 'Text', text: /^101 · 1\/5 done · 20% ██░░░░░░░░░/ })
    expect(line?.text).toBe('101 · 1/5 done · 20% ██░░░░░░░░░')
    expect((await ui.find({ type: 'Text', text: /1 in progress/ }))?.text).toBe(' · 1 in progress')
    const question = await ui.find({ type: 'Text', text: /1 question/ })
    expect(question?.props.color).toBe('warning')
    const blocked = await ui.find({ type: 'Text', text: /1 blocked/ })
    expect(blocked?.props.color).toBe('warning')
    expect((await ui.find({ type: 'Text', text: /B parser/ }))?.text).toContain('B parser')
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

  const beside = await $.ui.mount({ ...BESIDE, surface: 'desktop' })
  expect((await beside.find({ type: 'Text', in: 'meter' }))?.text).toBe('102 · 0/0')
  await beside.unmount()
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

  const beside = await $.ui.mount({ ...BESIDE, surface: 'desktop' })
  expect((await beside.find({ type: 'Text', in: 'meter' }))?.text).toBe('101 · 0/0 · 0% ▱▱▱▱')
  await beside.unmount()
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

const BESIDE = {
  plugin: 'item-tasks',
  component: 'BesidePrompt',
  props: { maxColumns: 60, floatRows: 0, floatColumns: 0, isWorking: false, view: {} },
} as const

const engineCell = (on: On) =>
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine</Text>
  })

test('on the desktop the progress sits beside the prompt, not above it', async ($, on) => {
  world(on, { title: '101 - x' })
  engineCell(on)
  await $.session.start(START)

  const beside = await $.ui.mount({ ...BESIDE, surface: 'desktop' })
  const meter = await beside.find({ type: 'Client', key: 'meter' })
  expect(meter?.props.module).toBe('hooks/meter-client.tsx')
  const line = await beside.find({ type: 'Text', text: /^101 · 1\/5 · 20% ▰▱▱▱/, in: 'meter' })
  expect(line?.text).toBe('101 · 1/5 · 20% ▰▱▱▱')
  const question = await beside.find({ type: 'Text', text: /1 question/, in: 'meter' })
  expect(question?.props.color).toBe('warning')
  await beside.unmount()

  const above = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await above.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  expect(await above.find({ type: 'Button' })).toBeUndefined()
  expect(await above.find({ type: 'Text', text: /1\/5 done/ })).toBeUndefined()
  await above.unmount()

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Button' }))?.props.label).toBe('Table')
  await band.unmount()
})

test('the cell beside the prompt is drawn on the desktop alone, 0/0 with no item', async ($, on) => {
  world(on, { title: '101 - x' })
  engineCell(on)
  await $.session.start(START)

  const terminal = await $.ui.mount({ ...BESIDE, surface: 'terminal' })
  expect(await terminal.find({ type: 'Client' })).toBeUndefined()
  await terminal.unmount()

  await $.command.run({ ...COMMAND, command: 'item-tasks', args: 'root /nowhere' })
  const none = await $.ui.mount({ ...BESIDE, surface: 'desktop' })
  expect((await none.find({ type: 'Text', in: 'meter' }))?.text).toBe('0/0')
  await none.unmount()

  const tight = await $.ui.mount({
    ...BESIDE,
    surface: 'desktop',
    props: { ...BESIDE.props, maxColumns: 2 },
  })
  expect(await tight.find({ type: 'Client' })).toBeUndefined()
  await tight.unmount()
})

test('the cell shortens to the room it has, and leaves when none is left', async ($, on) => {
  world(on, { title: '101 - x' })
  engineCell(on)
  await $.session.start(START)

  const narrow = await $.ui.mount({
    ...BESIDE,
    surface: 'desktop',
    props: { ...BESIDE.props, maxColumns: 9 },
  })
  expect((await narrow.find({ type: 'Text', in: 'meter' }))?.text).toBe('101 · 20%')
  await narrow.unmount()

  const none = await $.ui.mount({
    ...BESIDE,
    surface: 'desktop',
    props: { ...BESIDE.props, maxColumns: 4 },
  })
  expect(await none.find({ type: 'Client' })).toBeUndefined()
  await none.unmount()
})

test('a click on the cell opens the pane, other pointer events do not', async ($, on) => {
  const { calls } = world(on, { title: '101 - x' })
  engineCell(on)
  await $.session.start(START)
  const ui = await $.ui.mount({ ...BESIDE, surface: 'desktop' })

  await ui.pointer({ type: 'move', x: 1, y: 0, in: 'meter' })
  await ui.pointer({ type: 'down', x: 1, y: 0, button: 'right', in: 'meter' })
  expect(calls.opened).toEqual([])

  await ui.pointer({ type: 'down', x: 1, y: 0, button: 'left', in: 'meter' })
  expect(calls.opened).toEqual(['item-tasks|101 tasks'])
  await ui.unmount()
})

test('a post from the cell opens the pane, any other post is ignored', async ($, on) => {
  const { calls } = world(on, { title: '101 - x' })
  engineCell(on)
  await $.session.start(START)
  const ui = await $.ui.mount({ ...BESIDE, surface: 'desktop' })

  await ui.post({ open: false }, { in: 'meter' })
  await ui.post('open', { in: 'meter' })
  expect(calls.opened).toEqual([])

  await ui.post({ open: true }, { in: 'meter' })
  expect(calls.opened).toEqual(['item-tasks|101 tasks'])
  await ui.unmount()
})

test('one click opens the pane once, however often the cell was drawn again', async ($, on) => {
  const { calls } = world(on, { title: '101 - x' })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...BESIDE, surface: 'desktop' })

  for (const maxColumns of [50, 40, 30]) {
    await ui.redraw({ ...BESIDE.props, maxColumns })
  }
  await ui.pointer({ type: 'down', x: 1, y: 0, button: 'left', in: 'meter' })

  expect(calls.opened).toEqual(['item-tasks|101 tasks'])
  await ui.unmount()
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
