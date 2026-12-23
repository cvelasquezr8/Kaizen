import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { ItemTasksRow, ItemTasksView } from '../types'
import {
  bandRows,
  formatCountdown,
  formatHost,
  groupRows,
  idFromPrompt,
  loadBetween,
  parseHost,
  parseItems,
  parseStoredHost,
  parseTable,
  parseTestRun,
  pickItem,
  strayRows,
  summaryParts,
} from './parse'

const PANE = 'item-tasks'
const REFRESH_MS = 30_000
// Rows of other plugins that the band leaves out so that this one is the only row.
const HIDDEN_ROWS = ['ponytail', 'prompt-cache-control']
// A shell command that looks like a test run: other commands may print the same words.
const TEST_COMMAND = /\b(test|tests|spec|jest|vitest|pytest|mocha|playwright)\b/i
const USAGE = 'Usage: /item-tasks [NNN | clear | root [<path> | clear]]'
const NO_ROOT = 'No items root. Set it in the mod settings or run /item-tasks root <path>.'
const READ_FAIL = 'item-tasks: could not read the item folders.'
const SAVE_FAIL = 'item-tasks: could not save the setting.'
// The machine reading is stored for all sessions: one of them measures when it is this old.
const HOST_FRESH_MS = 30_000
// How often a session looks at the stored reading.
const HOST_CHECK_MS = 10_000
// Prints total and available physical memory in bytes, the raw idle-time counter of the processors
// and its timestamp, space separated. The load comes from two such samples: a load asked for directly
// would mostly measure the start of this very process.
const HOST_ARGV = [
  'powershell.exe',
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  "Add-Type -AssemblyName Microsoft.VisualBasic; $m = New-Object Microsoft.VisualBasic.Devices.ComputerInfo; $s = (New-Object System.Diagnostics.PerformanceCounter('Processor', '% Processor Time', '_Total')).NextSample(); @($m.TotalPhysicalMemory, $m.AvailablePhysicalMemory, $s.RawValue, $s.TimeStamp100nSec) -join ' '",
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
const isCardOpen = atom({ plugin: 'item-tasks', key: 'isCardOpen' } as const, false)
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

const open = ($: EngineInterface, current: ItemTasksView | null) =>
  $.ui
    .open({ id: PANE, title: current === null ? 'Item tasks' : `${current.item.id} tasks` })
    .catch(() => undefined)

const CARD_WIDTH = 96
// The card body needs its tabs row, one task row and its footer.
const CARD_MIN_ROWS = 3
// shortcut: a fixed dark card that suits the dark theme; read the person's theme if a light one needs it.
const CARD_BACKGROUND = '#262626'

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

// The stored reading while it is fresh, else a new one, stored for the other sessions; null when
// the measurement fails. A time ahead of the clock is not fresh: the clock was set back.
const measureHost = async ($: EngineInterface) => {
  const now = await $.clock.now()
  const last = parseStoredHost(await $.store.get('host'))

  if (last !== null && now >= last.at && now - last.at < HOST_FRESH_MS) {
    return last
  }

  const { exitCode, stdout } = await $.process.run(HOST_ARGV, { timeoutMs: 10_000 })
  const sample = exitCode === 0 ? parseHost(stdout) : null

  if (sample === null) {
    return null
  }

  const next = { ...sample, at: now, cpu: loadBetween(last, sample) }

  // A store that fails leaves this session with its own reading.
  await stored($.store.set('host', next))

  return next
}

// Never throws: any failure clears the reading, so that a stale one is never shown.
const refreshHost = async ($: EngineInterface) => {
  if (isReadingHost) {
    return
  }

  isReadingHost = true

  let next: { totalKb: number; freeKb: number; cpu: number | null } | null = null

  try {
    isWindows ??= (await $.session.info()).platform === 'windows'

    const reading = isWindows ? await measureHost($) : null

    next = reading === null ? null : { totalKb: reading.totalKb, freeKb: reading.freeKb, cpu: reading.cpu }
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
    $.clock.every(HOST_CHECK_MS, () => {
      void refreshHost($)
    })
    await refresh($)
    await refreshUsage($)
    // Not waited for: a slow measurement must not delay the session start.
    void refreshHost($)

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
      await open($, await read($, view))
    }

    return { text }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = await read($, view)

    if (e.props.hasSurvey) {
      return next(e)
    }

    const { Box, Button, Text } = $.ui.resolve(e)
    const [head, ...rest] = summaryParts(current?.status ?? null, current?.item.id, current?.strays)
    const { usd, expiresAt } = await read($, usage)
    const run = await read($, tests)
    const reading = await read($, host)
    const machine = reading === null ? null : formatHost(reading)
    const left = expiresAt === null ? 0 : expiresAt - (await read($, clockNow))

    return (
      <Box justifyContent="center" width={e.surface === 'terminal' ? e.props.bodyColumns : undefined}>
        <Box gap={1}>
          <Box>
            <Text>{head?.text}</Text>
            {rest.map(part => (
              <Text color={part.isWarning ? 'warning' : undefined}>{` · ${part.text}`}</Text>
            ))}
          </Box>
          <Button
            key="table"
            label="Table"
            onPress={() =>
              e.surface === 'desktop' ? update($, isCardOpen, isOpen => !isOpen) : open($, current)
            }
          />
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
  })

  // One row above the message box: the other mods' rows for the cost and the cache give way to this one.
  on('ui.render', { component: 'AbovePromptList', plugin: '*' }, ($, e, next) =>
    next({ ...e, props: { ...e.props, rows: bandRows(e.props.rows, 'item-tasks', HIDDEN_ROWS) } }),
  )

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const current = await read($, view)
    const isRootSet = await read($, hasRoot)
    const { Box, Text } = $.ui.resolve(e)

    if (current === null) {
      return (
        <Box>
          <Text dimColor>{isRootSet ? 'No item for this session. Use /item-tasks NNN.' : NO_ROOT}</Text>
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

  // A cell of width 0 takes no room beside the prompt; its absolute Box floats over the chat.
  // Only the desktop opens the card, so only the desktop draws it.
  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    if (e.surface !== 'desktop' || !(await read($, isCardOpen))) {
      return next(e)
    }

    const current = await read($, view)
    const isRootSet = await read($, hasRoot)
    const { Box, Client, Text } = $.ui.resolve(e)
    const status = current?.status ?? []
    const audit = current?.audit ?? null
    const hasAudit = audit !== null && audit.length > 0
    // Two border rows, the title and the summary, then the final review line when there is one;
    // every line is cut at the edge, so each one takes exactly one row.
    const room = e.props.floatRows - 4 - (hasAudit ? 1 : 0)
    const rows = groupRows(status).flatMap(group =>
      group.rows.map(row => ({ state: group.title, label: row.note === '' ? row.task : `${row.task} (${row.note})` })),
    )
    // As tall as the longest tab needs, so switching tabs never resizes the card.
    const height = Math.min(room, 2 + Math.max(rows.length, 1))

    return (
      <Box width={0}>
        <Box
          position="absolute"
          anchor="above"
          right={0}
          width={Math.min(e.props.floatColumns, CARD_WIDTH)}
          flexDirection="column"
          paddingX={1}
          borderStyle="round"
          borderColor="subtle"
          backgroundColor={CARD_BACKGROUND}
        >
          {current === null ? (
            <Text dimColor wrap="truncate-end">
              {isRootSet ? 'No item for this session. Use /item-tasks NNN.' : NO_ROOT}
            </Text>
          ) : (
            <Box flexDirection="column">
              <Text weight="bold" wrap="truncate-end">{`${current.item.id} · ${current.item.name}`}</Text>
              <Box>
                {current.status === null ? (
                  <Text dimColor wrap="truncate-end">{`No STATUS.md in ${current.item.folder}.`}</Text>
                ) : null}
                {current.status === null ? null : summaryParts(status, '', current.strays).map((part, index) => (
                  <Text color={part.isWarning ? 'warning' : undefined} wrap="truncate-end">
                    {index === 0 ? part.text : ` · ${part.text}`}
                  </Text>
                ))}
              </Box>
              {current.status === null || room < CARD_MIN_ROWS ? null : (
                <Client key="card" module="./card.tsx" props={{ rows, height }} width="100%" height={height} />
              )}
              {!hasAudit ? null : (
                <Text wrap="truncate-end">{`Final review: ${summaryParts(audit, '').map(part => part.text).join(' · ')}`}</Text>
              )}
            </Box>
          )}
        </Box>
      </Box>
    )
  })
}
