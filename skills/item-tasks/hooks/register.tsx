import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderElement } from 'claude-code'

import type { ItemTasksRow, ItemTasksView } from '../types'
import {
  ICON_CHECK,
  ICON_DIVIDER,
  ICON_DOLLAR,
  ICON_MEMORY,
  ICON_TABLE,
  ICON_TIMER,
  ICON_X,
} from './icons'
import {
  bandRows,
  cutAt,
  formatCountdown,
  formatHost,
  groupRows,
  hostParts,
  idFromPrompt,
  loadBetween,
  meter,
  pageCells,
  parseHost,
  parseItems,
  parseTable,
  parseTestRun,
  percentColor,
  pickItem,
  splitTask,
  strayRows,
  strayText,
  summaryParts,
} from './parse'
import type { HostSample } from './parse'

const PANE = 'item-tasks'
const REFRESH_MS = 30_000
// Rows of other plugins that the band leaves out so that this one is the only row.
const HIDDEN_ROWS = ['ponytail', 'prompt-cache-control']
// A shell command that looks like a test run: other commands may print the same words.
const TEST_COMMAND = /\b(test|tests|spec|jest|vitest|pytest|mocha|playwright)\b/i
const USAGE = 'Usage: /item-tasks [NNN | clear | root [<path> | clear]]'
const NO_ROOT = 'No items root. Set it in the mod settings or run /item-tasks root <path>.'
const NO_ITEM = 'No item for this session. Use /item-tasks NNN.'
const READ_FAIL = 'item-tasks: could not read the item folders.'
const SAVE_FAIL = 'item-tasks: could not save the setting.'
const CLOSE_FAIL = 'item-tasks: the pane could not be closed'
// How often a session reads the machine.
const HOST_CHECK_MS = 10_000
// Prints total and free physical memory in bytes, then the idle and the total processor time in
// milliseconds, each summed over the processors, then its own time. The load comes from two such
// samples. The irq time stays out of the total: on Windows the system time already holds it.
// Only the difference between two probe times is used, so that clock need not match the engine's.
const HOST_ARGV = [
  'node',
  '-e',
  "const os=require('os');let i=0,t=0;for(const {times:c} of os.cpus()){i+=c.idle;t+=c.user+c.nice+c.sys+c.idle}console.log(os.totalmem(),os.freemem(),i,t,Date.now())",
]

// Prompts the person did not type may quote item names, so none of them names the item.
const NOT_TYPED = [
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
]

// Change the tag when the view's fields change: it declines what an earlier
// version stored, which outlives a reload.
const view = atom({ plugin: 'item-tasks', key: 'view' } as const, null, { shape: 'view-2' })
const namedId = atom({ plugin: 'item-tasks', key: 'namedId' } as const, null)
// False while no root is saved or set: the pane then says how to set one.
const hasRoot = atom({ plugin: 'item-tasks', key: 'hasRoot' } as const, true)
const usage = atom({ plugin: 'item-tasks', key: 'usage' } as const, { usd: null, expiresAt: null }, { shape: 'usage-1' })
const clockNow = atom({ plugin: 'item-tasks', key: 'clockNow' } as const, 0)
const tests = atom({ plugin: 'item-tasks', key: 'tests' } as const, null, { shape: 'tests-1' })
const TABLE_START = { tab: 0, page: 0, query: '' }
const tableView = atom(
  { plugin: 'item-tasks', key: 'table' } as const,
  { ...TABLE_START, item: null as string | null },
  { shape: 'table-2' },
)
const host = atom({ plugin: 'item-tasks', key: 'host' } as const, null, { shape: 'host-1' })

// A trailing slash goes, except on the top of a drive or of the file system.
const toPath = (path: string) => path.trim().replace(/\\/g, '/').replace(/([^/:])\/+$/, '$1')

// The root saved by the command wins over the mod's setting; neither means none.
const rootOf = async ($: EngineInterface) => {
  const stored = await $.store.get('root')

  if (typeof stored === 'string' && stored !== '') {
    return stored
  }

  return rootSetting === '' ? undefined : rootSetting
}

const scan = async ($: EngineInterface) => {
  const root = await rootOf($)

  if (root === undefined) {
    throw new Error('no root')
  }

  const entries = await $.fs.list(root)

  return { root, items: parseItems(entries.filter(entry => entry.kind === 'dir').map(entry => entry.name)) }
}

// The title is a file the engine keeps beside the transcript; it is not part
// of the documented API, so any problem reading it just means no title.
const customTitle = async ($: EngineInterface) => {
  try {
    const { transcriptPath } = await $.session.info()
    const file = `${transcriptPath.replace(/\.jsonl$/, '')}/custom-title.json`

    if (transcriptPath === '' || !(await $.fs.exists(file))) {
      return undefined
    }

    const { customTitle: title } = JSON.parse(await $.fs.read(file))

    return typeof title === 'string' ? title : undefined
  } catch {
    return undefined
  }
}

// A file that exists but cannot be read counts as no table, for that file alone.
const textOf = async ($: EngineInterface, file: string) => {
  try {
    return (await $.fs.exists(file)) ? await $.fs.read(file) : null
  } catch {
    return null
  }
}

const tableOf = async ($: EngineInterface, file: string) => {
  const text = await textOf($, file)

  return text === null ? null : parseTable(text)
}

// A store write that fails is reported to the caller, never thrown.
const stored = (write: Promise<unknown>) =>
  write.then(
    () => true,
    () => false,
  )

// Each session leaves its own proof that the mod ran: one `heartbeat:<session>` key in the mod's store, so another
// session's start never stands for a session that stayed silent. Keys older than two weeks are dropped to keep the store small.
const HEARTBEAT = 'heartbeat:'
const HEARTBEAT_KEEP_MS = 14 * 86_400_000

// Never throws: the heartbeat is advisory, so a store that fails leaves the session as it was.
const beat = async ($: EngineInterface) => {
  try {
    const now = await $.clock.now()

    await $.store.set(`${HEARTBEAT}${await $.session.id()}`, { time: new Date(now).toISOString() })

    for (const key of (await $.store.keys()).filter(one => one.startsWith(HEARTBEAT))) {
      const held = (await $.store.get(key)) as { time?: unknown } | undefined

      if (typeof held?.time === 'string' && Date.parse(held.time) < now - HEARTBEAT_KEEP_MS) {
        await $.store.delete(key)
      }
    }
  } catch {
    // Nothing to report: the next session start writes its own.
  }
}

// How the Table button seats the pane off the terminal: over the whole window, with the keys, gone on Escape.
const WHOLE_WINDOW = { placement: 'full', closeOnEscape: true, focus: true } as const

const open = ($: EngineInterface, current: ItemTasksView | null, seat?: typeof WHOLE_WINDOW) =>
  $.ui
    .open({ id: PANE, title: current === null ? 'Item tasks' : `${current.item.id} tasks`, ...seat })
    .catch(() => undefined)

// The table goes back to its first tab and page with no search. Never throws: a state that cannot be written stays
// as it was, and the pane opens all the same.
const startOver = async ($: EngineInterface) => {
  try {
    await update($, tableView, held => ({ ...held, ...TABLE_START }))
  } catch {
    // Nothing to report: the pane shows what it last showed.
  }
}

// Another item starts the table over: the tab, page and search used on the one before say nothing about it.
// Never throws.
const followItem = async ($: EngineInterface, id: string) => {
  try {
    if ((await read($, tableView)).item !== id) {
      await update($, tableView, () => ({ ...TABLE_START, item: id }))
    }
  } catch {
    // Nothing to report: the next refresh tries again.
  }
}

// The columns the band needs for its figures (cost, memory, tests).
const BAND_FIGURES_COLUMNS = 40

// The narrowest pane the table is drawn in.
const TABLE_MIN_COLUMNS = 64
// The card of the table pane: its widest, and the dark it paints; no border, which the desktop insets a lot.
const CARD_WIDTH = 120
// shortcut: a fixed dark card that suits the dark theme; read the person's theme if a light one needs it.
const CARD_BACKGROUND = '#1F2023'
const PAGE_ROWS = 12
// The pane cuts a row at its edge anyway: a very long name is not worth drawing whole. The search reads all of it.
const LABEL_MAX = 300
// The most the search holds of what is typed.
const QUERY_MAX = 200
const STATE_WIDTH = 14
const NEW_WIDTH = 6
const ID_MIN = 2
const ID_MAX = 8

// Each tab names the row states it shows; an empty list shows them all.
const TABS: [string, string[]][] = [
  ['All', []],
  ['In progress', ['In progress']],
  ['Pending', ['Question', 'Blocked', 'Pending', 'Other']],
  ['Done', ['Done']],
  ['Dropped', ['Dropped']],
]

// The text color and the fill of a state badge.
type Badge = [string, string]
const NEUTRAL: Badge = ['#9CA3AF', '#1E212B']
const AMBER: Badge = ['#F59E0B', '#352A19']
const BADGES: Record<string, Badge> = {
  'In progress': ['#60A5FA', '#1F2B3C'],
  'Question': AMBER,
  'Blocked': AMBER,
  'Done': ['#4ADE80', '#1A2E26'],
  'Dropped': ['#6B7280', '#1A1C22'],
}

// The rows of the table pane, in the order of the grouped list.
const tableRows = (rows: ItemTasksRow[]) =>
  groupRows(rows).flatMap(group =>
    group.rows.map(row => {
      const { isNew, id, name } = splitTask(row.task)
      const label = row.note === '' ? name : `${name} (${row.note})`

      return { state: group.title, isNew, id, label }
    }),
  )

// Held beside the hooks: a helper that takes $ must be declared at the top of the file.
let startTitle: string | undefined
// The mod's own setting, read when the module loads.
let rootSetting = ''
// Counts refreshes: a slow one that a newer one overtook must not draw its stale result.
let generation = 0
// Counts the cache down once a second, only while the cache is warm.
let ticker: { cancel: () => void } | undefined
// Asked once: the operating system does not change under a session.
let isWindows: boolean | undefined
// True while a host reading is under way: a slow one is not started again.
let isReadingHost = false
// The last host sample read: the next load is counted from it.
let lastSample: HostSample | undefined

const load = async ($: EngineInterface): Promise<ItemTasksView | null> => {
  try {
    const { root, items } = await scan($)
    const pin = await $.store.get(`pin:${await $.session.id()}`)
    const item = pickItem(items, {
      pin: typeof pin === 'string' ? pin : undefined,
      title: (await customTitle($)) ?? startTitle,
      named: await read($, namedId),
    })

    if (item === undefined) {
      return null
    }

    const dir = `${root.replace(/\/$/, '')}/${item.folder}`
    const status = await textOf($, `${dir}/STATUS.md`)

    return {
      item,
      status: status === null ? null : parseTable(status),
      strays: status === null ? 0 : strayRows(status).count,
      audit: await tableOf($, `${dir}/AUDIT.md`),
    }
  } catch {
    return null
  }
}

// Never throws: a failed read draws the empty meter, a failed write leaves the drawing as it was.
const refresh = async ($: EngineInterface) => {
  const mine = ++generation

  try {
    const next = await load($)
    const isRootSet = (await rootOf($).catch(() => undefined)) !== undefined

    if (mine !== generation) {
      return
    }

    if (isRootSet !== (await read($, hasRoot))) {
      await update($, hasRoot, () => isRootSet)
    }

    // Ahead of the view, so that no drawing shows a new item under what was chosen for the one before.
    if (next !== null) {
      await followItem($, next.item.id)
    }

    if (JSON.stringify(next) !== JSON.stringify(await read($, view))) {
      await update($, view, () => next)
    }
  } catch {
    // Nothing to report: the next refresh tries again.
  }
}

// Never throws: a tick that fails is simply followed by the next one.
const tick = async ($: EngineInterface) => {
  try {
    const now = await $.clock.now()

    await update($, clockNow, () => now)

    const { expiresAt } = await read($, usage)

    if (expiresAt === null || expiresAt <= now) {
      ticker?.cancel()
      ticker = undefined
    }
  } catch {
    // The countdown stays where it was until a tick gets through.
  }
}

// Never throws: without a reading the cost and the countdown simply do not show.
const refreshUsage = async ($: EngineInterface) => {
  try {
    const { cost, promptCache } = await $.session.usage()
    const now = await $.clock.now()
    const isWarm = promptCache?.isWarm === true && (promptCache.expiresAt ?? 0) > now
    const expiresAt = isWarm ? (promptCache?.expiresAt ?? null) : null

    await update($, clockNow, () => now)
    await update($, usage, () => ({ usd: cost?.usd ?? null, expiresAt }))

    if (expiresAt === null) {
      ticker?.cancel()
      ticker = undefined
    } else if (ticker === undefined) {
      ticker = $.clock.every(1000, () => {
        void tick($)
      })
    }
  } catch {
    // Nothing to report: the next measurement tries again.
  }
}

// The memory and the load now; null when the reading fails, which keeps the last sample.
const measureHost = async ($: EngineInterface) => {
  const { exitCode, stdout } = await $.process.run(HOST_ARGV, { timeoutMs: 5000 })
  const sample = exitCode === 0 ? parseHost(stdout) : null

  if (sample === null) {
    return null
  }

  const cpu = loadBetween(lastSample, sample)

  lastSample = sample

  return { totalKb: sample.totalKb, freeKb: sample.freeKb, cpu }
}

// Never throws: any failure clears the reading, so that a stale one is never shown.
const refreshHost = async ($: EngineInterface) => {
  if (isReadingHost) {
    return
  }

  isReadingHost = true

  let next: Awaited<ReturnType<typeof measureHost>> = null

  try {
    isWindows ??= (await $.session.info()).platform === 'windows'
    next = isWindows ? await measureHost($) : null
  } catch {
    // The reading stays null.
  }

  try {
    if (JSON.stringify(next) !== JSON.stringify(await read($, host))) {
      await update($, host, () => next)
    }
  } catch {
    // Nothing to report: the next reading tries again.
  }

  isReadingHost = false
}

const act = async ($: EngineInterface, args: string) => {
  const session = await $.session.id()
  const root = /^root(?:\s+(.+))?$/.exec(args)

  if (root !== null) {
    if (root[1] === undefined) {
      return `Root: ${(await rootOf($)) ?? 'none'}`
    }

    if (root[1] === 'clear') {
      return (await stored($.store.delete('root'))) ? 'Saved root cleared.' : SAVE_FAIL
    }

    return (await stored($.store.set('root', toPath(root[1]))))
      ? `Root set to ${toPath(root[1])}.`
      : SAVE_FAIL
  }

  if (args === 'clear') {
    return (await stored($.store.delete(`pin:${session}`))) ? 'Pin cleared.' : SAVE_FAIL
  }

  if (/^\d{3}$/.test(args)) {
    if ((await rootOf($)) === undefined) {
      return NO_ROOT
    }

    const { root: dir, items } = await scan($)
    const item = items.find(one => one.id === args)

    if (item === undefined) {
      return `No item ${args} in ${dir}.`
    }

    return (await stored($.store.set(`pin:${session}`, args))) ? `Pinned ${item.folder}.` : SAVE_FAIL
  }

  return args === '' ? 'Item tasks pane opened.' : USAGE
}

export const register: Register = (on, options) => {
  rootSetting = typeof options.root === 'string' ? toPath(options.root) : ''

  on('classic.SessionStart', ($, e, next) => {
    startTitle = e.session_title

    return next(e)
  })

  on('session.start', async ($, e, next) => {
    await beat($)

    try {
      await $.command.register({
        name: 'item-tasks',
        description: 'Show the task table of the current item',
        argumentHint: '[NNN | clear | root <path>]',
      })
    } catch (error) {
      const why = error instanceof Error ? error.message : 'refused'

      $.ui.toast(`item-tasks: /item-tasks was not registered (${why})`)
    }

    $.clock.every(REFRESH_MS, () => {
      void refresh($)
    })
    // The first reading and its timer start together, before the waits below: a slow refresh
    // leaves the first two readings one check apart. Not waited for: a slow reading must not
    // delay the session start.
    $.clock.every(HOST_CHECK_MS, () => {
      void refreshHost($)
    })
    void refreshHost($)
    await refresh($)
    await refreshUsage($)

    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    await refreshUsage($)

    return next(e)
  })

  // The last finished shell call that runs tests, a subagent's too, sets the tests part from its totals.
  on('tool.call', { tool: ['Bash', 'PowerShell'] }, async ($, e, next) => {
    const ran = await next(e)

    try {
      const run = TEST_COMMAND.test(String(e.command ?? '')) ? parseTestRun(ran.text ?? '') : null

      if (run !== null) {
        await update($, tests, () => run)
      }
    } catch {
      // The tool call itself is already done: its result goes on untouched.
    }

    return ran
  })

  on('turn.complete', async ($, e, next) => {
    await refresh($)

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    try {
      const id =
        e.isMeta || NOT_TYPED.includes(e.origin.kind)
          ? undefined
          : idFromPrompt(e.text, (await scan($)).items)

      if (id !== undefined) {
        await update($, namedId, () => id)
      }
    } catch {
      // No folder to match against: the prompt names nothing.
    }

    await refresh($)

    return next(e)
  })

  on('command.run', { command: 'item-tasks' }, async ($, e) => {
    const args = e.args.trim()
    const text = await act($, args).catch(() => READ_FAIL)

    await refresh($)

    if (args === '') {
      await startOver($)
      await open($, await read($, view))
    }

    return { text }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = await read($, view)

    if (e.props.hasSurvey) {
      return next(e)
    }

    const { usd, expiresAt } = await read($, usage)
    const run = await read($, tests)
    const reading = await read($, host)
    const left = expiresAt === null ? 0 : expiresAt - (await read($, clockNow))
    // Off the terminal the table starts over each time the button opens the pane; the terminal draws no table.
    const press = async () => {
      if (e.surface === 'terminal') {
        return open($, current)
      }

      await startOver($)

      return open($, current, WHOLE_WINDOW)
    }

    // The terminal draws no pictures: it keeps the one-line text meter.
    if (e.surface === 'terminal') {
      const { Box, Button, Text } = $.ui.resolve(e)
      const [head, ...rest] = summaryParts(current?.status ?? null, current?.item.id, current?.strays)
      const machine = reading === null ? null : formatHost(reading)

      return (
        <Box justifyContent="center" width={e.props.bodyColumns}>
          <Box gap={1}>
            <Box>
              <Text>{head?.text}</Text>
              {rest.map(part => (
                <Text color={part.isWarning ? 'warning' : undefined}>{` · ${part.text}`}</Text>
              ))}
            </Box>
            <Button key="table" label="Table" onPress={press} />
            {usd === null ? null : <Text dimColor>{`· $${usd.toFixed(2)}`}</Text>}
            {machine === null ? null : <Text dimColor>{`· ${machine.memory}`}</Text>}
            {machine === null || machine.cpu === null ? null : <Text dimColor>{`· ${machine.cpu}`}</Text>}
            {run === null ? null : run.failed === 0 ? (
              <Text color="success">{`· ✓ ${run.passed} tests`}</Text>
            ) : (
              <Text color="error">{`· ✗ ${run.failed} failed`}</Text>
            )}
            {left > 0 ? <Text color="success">{`· ${formatCountdown(left)}`}</Text> : null}
          </Box>
        </Box>
      )
    }

    const { Box, Button, Svg, Text } = $.ui.resolve(e)
    const id = current?.item.id
    const { done, base, percent } = meter(current?.status ?? null)
    const machine = reading === null ? null : hostParts(reading)
    // The band stays one row: when narrow it leaves the figures out.
    const hasFigures = e.props.bodyColumns >= BAND_FIGURES_COLUMNS

    const value = (text: string, color = '#FFFFFF') => (
      <Text size="footnote" tabular weight="semibold" color={color}>
        {text}
      </Text>
    )
    const figure = (picture: string, alt: string, text: string, color?: string) => (
      <Box alignItems="center" gap="xs">
        <Svg source={picture} alt={alt} width={16} height={16} />
        {value(text, color)}
      </Box>
    )

    // The desktop insets a bordered box a lot, which makes the band tall: no box here has a border.
    const progress = (
      <Box alignItems="center" gap={1} flexShrink={0}>
        {id === undefined ? null : (
          <Box>
            <Text color="#6B7280">#</Text>
            <Text mono tabular weight="semibold" color="#FFFFFF">{` ${id}`}</Text>
          </Box>
        )}
        <Text size="footnote" tabular weight="semibold" color="#FFFFFF" wrap="truncate-end">{`${done} / ${base} Tasks`}</Text>
        <Text size="footnote" color="#6B7280">
          ·
        </Text>
        <Text tabular weight="semibold" color={percentColor(percent)}>{`${percent}%`}</Text>
      </Box>
    )
    // A card button: the label names it, the box and the picture are what shows.
    const table = (
      <Box flexShrink={0}>
        <Button key="table" label="Table" plain onPress={press}>
          <Box backgroundColor="#242834" paddingX={1} gap="xs" alignItems="center" flexShrink={0}>
            <Svg source={ICON_TABLE} alt="" width={14} height={14} />
            <Text size="footnote" weight="medium" color="#FFFFFF">
              Table
            </Text>
          </Box>
        </Button>
      </Box>
    )
    const metrics = [
      usd === null ? null : figure(ICON_DOLLAR, 'cost', `$${usd.toFixed(2)}`),
      machine === null ? null : figure(ICON_MEMORY, '', machine.memory, machine.color),
      run === null
        ? null
        : run.failed === 0
          ? figure(ICON_CHECK, 'tests', `${run.passed} tests`, '#4ADE80')
          : figure(ICON_X, 'tests', `${run.failed} failed`, '#F87171'),
    ].filter(one => one !== null)
    const timer =
      left > 0 ? (
        <Box alignItems="center" gap="xs" flexShrink={0}>
          <Svg source={ICON_TIMER} alt="cache" width={16} height={16} />
          {value(formatCountdown(left), '#4ADE80')}
        </Box>
      ) : null
    const blocks = [
      progress,
      table,
      !hasFigures || metrics.length === 0 ? null : (
        <Box alignItems="center" gap={2} flexShrink={0}>
          {metrics}
        </Box>
      ),
      timer,
    ].filter(block => block !== null)

    return (
      <Box justifyContent="center" width="100%">
        <Box
          width="100%"
          justifyContent="center"
          paddingX={1}
          alignItems="center"
          gap={2}
          flexWrap="nowrap"
          minWidth={0}
          flexShrink={1}
        >
          {blocks.flatMap((block, at) =>
            at === 0 ? [block] : [<Svg source={ICON_DIVIDER} alt="|" width={1} height={24} />, block],
          )}
        </Box>
      </Box>
    )
  })

  // One row above the message box: the other mods' rows for the cost and the cache give way to this one.
  on('ui.render', { component: 'AbovePromptList', plugin: '*' }, ($, e, next) =>
    next({ ...e, props: { ...e.props, rows: bandRows(e.props.rows, 'item-tasks', HIDDEN_ROWS) } }),
  )

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const current = await read($, view)
    const isRootSet = await read($, hasRoot)
    const noItem = isRootSet ? NO_ITEM : NO_ROOT

    // Off the terminal the pane is a table on a card: header, meter, tabs and search, a page of rows, pager. The
    // table needs room: the small seat and a narrow pane list the groups as the terminal does, where names wrap.
    if (e.surface !== 'terminal' && e.props.placement !== 'widget' && e.props.bodyColumns >= TABLE_MIN_COLUMNS) {
      const { Box, Button, Input, Text } = $.ui.resolve(e)
      const held = await read($, tableView)
      const { query } = held
      const tab = Math.max(0, Math.min(held.tab, TABS.length - 1))
      const status = current?.status ?? null
      const rows = tableRows(status ?? [])
      const rowsOn = (index: number) => {
        const states = TABS[index]?.[1] ?? []

        return rows.filter(row => states.length === 0 || states.includes(row.state))
      }
      const wanted = query.trim().toLowerCase()
      const found = rowsOn(tab).filter(row => `${row.id} ${row.label}`.toLowerCase().includes(wanted))
      // With no rows there is still one page.
      const pages = Math.max(1, Math.ceil(found.length / PAGE_ROWS))
      const page = Math.max(0, Math.min(held.page, pages - 1))
      const shown = found.slice(page * PAGE_ROWS, (page + 1) * PAGE_ROWS)
      // Counted over all the rows, so that the columns stay put from tab to tab.
      // Not spread into one call: a table may hold more rows than a call takes arguments.
      const longestId = rows.reduce((longest, row) => Math.max(longest, row.id.length), 0)
      const idWidth = longestId === 0 ? 0 : Math.min(ID_MAX, Math.max(ID_MIN, longestId))
      const hasNew = rows.some(row => row.isNew)

      // Only what was pressed is written: the rest may have changed since this drawing.
      const show = (to: { tab?: number; page: number }) => update($, tableView, now => ({ ...now, ...to }))
      // Counts from the page shown, which may be short of the one held when the list shrank under it.
      const turn = (step: number) =>
        update($, tableView, now => ({
          ...now,
          page: Math.max(0, Math.min(pages - 1, Math.min(now.page, pages - 1) + step)),
        }))
      const search = (value: string) => {
        const typed = cutAt(value, QUERY_MAX)

        return update($, tableView, now => (now.query === typed ? now : { ...now, query: typed, page: 0 }))
      }

      const said = (text: string, color: string) => <Text color={color}>{text}</Text>
      // The counts of the tasks that wait on someone, the zero ones left out.
      const waiting = ({ question, blocked }: ReturnType<typeof meter>['counts']) => [
        question > 0 ? said(`${question} question`, '#F59E0B') : null,
        blocked > 0 ? said(`${blocked} blocked`, '#F59E0B') : null,
      ]
      const header = (
        <Box justifyContent="space-between" alignItems="center">
          <Text size="title" weight="bold">
            {current === null ? 'Item tasks' : `${current.item.id} · ${current.item.name}`}
          </Text>
          <Button
            key="close"
            role="dismiss"
            label="Close"
            onPress={() => $.ui.close({ id: PANE }).catch(() => $.ui.toast(CLOSE_FAIL))}
          />
        </Box>
      )
      const meterRow = () => {
        const { done, base, percent, counts } = meter(status)
        const strays = current?.strays ?? 0

        return (
          <Box gap={2} alignItems="center">
            {said(`${done} / ${base} done`, '#9CA3AF')}
            <Text weight="semibold" color={percentColor(percent)}>{`${percent}%`}</Text>
            {counts['in progress'] > 0 ? said(`${counts['in progress']} in progress`, '#60A5FA') : null}
            {waiting(counts)}
            {strays > 0 ? said(strayText(strays), '#F59E0B') : null}
          </Box>
        )
      }
      const controls = (
        <Box justifyContent="space-between" alignItems="center">
          <Box gap={1}>
            {TABS.map(([name], index) => (
              <Button
                key={`tab-${index}`}
                label={`${name} ${rowsOn(index).length}`}
                variant={index === tab ? 'primary' : 'secondary'}
                onPress={() => show({ tab: index, page: 0 })}
              />
            ))}
          </Box>
          <Input key="search" placeholder="Search" value={query} onInput={search} onSubmit={search} />
        </Box>
      )
      // The state, new, code and name columns, the same for the header and for each row.
      type Cell = RenderElement | null
      const columns = (state: RenderElement, mark: Cell, id: Cell, name: RenderElement) => [
        <Box width={STATE_WIDTH} flexShrink={0}>
          {state}
        </Box>,
        hasNew ? (
          <Box width={NEW_WIDTH} flexShrink={0}>
            {mark}
          </Box>
        ) : null,
        idWidth === 0 ? null : (
          <Box width={idWidth} flexShrink={0}>
            {id}
          </Box>
        ),
        name,
      ]
      const heading = (text: string) => (
        <Text size="footnote" weight="semibold" color="#6B7280">
          {text}
        </Text>
      )
      const badge = (text: string, [color, fill]: Badge, weight?: 'bold') => (
        <Box backgroundColor={fill} paddingX={1}>
          <Text size="footnote" weight={weight} color={color}>
            {text}
          </Text>
        </Box>
      )
      const hairline = () => <Box height={0.1} backgroundColor="#262A33" />
      const taskRow = (row: (typeof rows)[number]) => (
        <Box gap={2} alignItems="center" paddingY={1}>
          {columns(
            badge(row.state, BADGES[row.state] ?? NEUTRAL),
            row.isNew ? badge('NEW', ['#2DD4BF', '#173234'], 'bold') : null,
            row.id === '' ? null : (
              <Text mono color="#C9CED8">
                {row.id}
              </Text>
            ),
            <Text wrap="truncate-end">{cutAt(row.label, LABEL_MAX)}</Text>,
          )}
        </Box>
      )
      const pagerRow = () => (
        <Box justifyContent="center" alignItems="center" gap={1}>
          <Button key="page-prev" label="‹" onPress={() => turn(-1)} />
          {pageCells(pages, page).map(at =>
            at === null ? (
              said('…', '#6B7280')
            ) : (
              <Button
                key={`page-${at}`}
                label={`${at + 1}`}
                variant={at === page ? 'primary' : 'secondary'}
                onPress={() => show({ page: at })}
              />
            ),
          )}
          <Button key="page-next" label="›" onPress={() => turn(1)} />
        </Box>
      )
      // One block with no gap of its own, so that each hairline touches the rows around it.
      const tableBlock = () => (
        <Box flexDirection="column">
          <Box gap={2} paddingY={1}>
            {columns(heading('State'), heading('New'), heading('ID'), heading('Task'))}
          </Box>
          {hairline()}
          {shown.length === 0 ? said('No tasks', '#6B7280') : shown.flatMap(row => [taskRow(row), hairline()])}
        </Box>
      )
      const reviewRow = () => {
        const audit = current?.audit ?? null

        if (audit === null || audit.length === 0) {
          return null
        }

        const { done, base, percent, counts } = meter(audit)

        return (
          <Box gap={2}>
            {said(`Final review: ${done} / ${base} done · ${percent}%`, '#9CA3AF')}
            {waiting(counts)}
          </Box>
        )
      }
      const message = current === null ? noItem : status === null ? `No STATUS.md in ${current.item.folder}.` : null

      return (
        <Box width="100%" justifyContent="center">
          <Box
            flexDirection="column"
            gap={1}
            width={Math.min(e.props.bodyColumns, CARD_WIDTH)}
            paddingX={3}
            paddingY={2}
            backgroundColor={CARD_BACKGROUND}
          >
            {header}
            {message === null ? [meterRow(), controls, tableBlock()] : <Text dimColor>{message}</Text>}
            {reviewRow()}
            {message === null ? pagerRow() : null}
          </Box>
        </Box>
      )
    }

    const { Box, Text } = $.ui.resolve(e)

    if (current === null) {
      return (
        <Box>
          <Text dimColor>{noItem}</Text>
        </Box>
      )
    }

    // The engine scrolls a tree taller than the pane, so rows are never clipped.
    const section = (title: string, rows: ItemTasksRow[], label = '') => (
      <Box flexDirection="column" marginBottom={1}>
        <Text weight="bold">{title}</Text>
        <Box>
          {summaryParts(rows, label).map((part, index) => (
            <Text color={part.isWarning ? 'warning' : undefined}>
              {index === 0 ? part.text : ` · ${part.text}`}
            </Text>
          ))}
        </Box>
        {groupRows(rows).map(group => (
          <Box flexDirection="column" marginTop={1}>
            <Text weight="semibold">{`${group.title} (${group.rows.length})`}</Text>
            {group.rows.map(row => (
              <Box paddingLeft={2}>
                <Text>
                  {row.task}
                  {row.note === '' ? null : <Text dimColor>{` (${row.note})`}</Text>}
                </Text>
              </Box>
            ))}
          </Box>
        ))}
      </Box>
    )

    return (
      <Box flexDirection="column">
        {current.status === null ? (
          <Text dimColor>{`No STATUS.md in ${current.item.folder}.`}</Text>
        ) : (
          section(`${current.item.id} · ${current.item.name}`, current.status)
        )}
        {current.audit === null ? null : section('Final review (AUDIT.md)', current.audit)}
      </Box>
    )
  })
}
