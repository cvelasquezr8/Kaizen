import type { EngineInterface, Register } from 'claude-code'

import {
  DEFAULT_WINDOW_MIN,
  LIVE_MS,
  ago,
  askText,
  cancelDeny,
  findCollision,
  isIgnored,
  labelOf,
  normalizePath,
  parseCommand,
  parseLedger,
  proceededKey,
  pruneFiles,
  statusText,
  titleOf,
  typedDeny,
  worktreeDeny,
} from './ledger'
import type { Counts, Ledger } from './ledger'

const BEAT_MS = 60_000
const WORKTREE = 'Move to a worktree'
const USAGE = 'Usage: /edit-collision [on | off | window <minutes>]'
const SAVE_FAIL = 'edit-collision: could not save the setting.'
const READ_FAIL = 'edit-collision: could not read the ledgers.'

// Prompts the person did not type never name the session.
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

const noCounts = (): Counts => ({ asked: 0, proceeded: 0, worktree: 0, cancelled: 0 })

// Held beside the hooks: a helper that takes $ must be declared at the top of the file.
// This session's ledger, kept in memory so a write that failed is simply written again.
let own: Ledger | undefined
let firstPrompt: string | undefined
let beat: { cancel: () => void } | undefined
// Other session id + file key -> the time of the edit the person let through.
let proceeded = new Map<string, number>()
let counts = noCounts()
// Numbers the temp files of the ledger writes.
let writes = 0

const settings = async ($: EngineInterface) => {
  try {
    const isOn = await $.store.get('enabled')
    const minutes = await $.store.get('windowMin')

    return {
      isOn: isOn !== false,
      windowMin: typeof minutes === 'number' && Number.isInteger(minutes) && minutes > 0 ? minutes : DEFAULT_WINDOW_MIN,
    }
  } catch {
    return { isOn: true, windowMin: DEFAULT_WINDOW_MIN }
  }
}

const ledgerDir = async ($: EngineInterface) => {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))

  return home ? `${home.replace(/\\/g, '/').replace(/\/+$/, '')}/.claude/mods-data/edit-collision` : undefined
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

// A store write that fails is reported to the caller, never thrown.
const stored = (write: Promise<unknown>) =>
  write.then(
    () => true,
    () => false,
  )

const savedOf = ($: EngineInterface, dir: string, id: string) =>
  $.fs.read(`${dir}/${id}.json`).then(parseLedger, () => undefined)

// The ledger on disk wins over a fresh one, so a reload keeps the recent files.
const ledgerOf = async ($: EngineInterface, dir: string, id: string, cwd: string): Promise<Ledger> => {
  if (own?.id === id) {
    return own
  }

  const saved = await savedOf($, dir, id)

  // Another edit of this session may have loaded it while this read was waiting.
  if (own?.id === id) {
    return own
  }

  own = { id, title: '', cwd, updatedAt: 0, files: {}, ...saved, ended: false }

  return own
}

// Written beside the ledger and renamed over it, so a reader never finds half of a file.
// Each write has its own temp name, so a late rename can never move another write's file.
// `isCurrent` is asked once the temp file is written: a write that is no longer wanted is dropped.
const write = async ($: EngineInterface, dir: string, ledger: Ledger, isCurrent: () => boolean = () => true) => {
  const file = `${dir}/${ledger.id}.json`
  const temp = `${file}.${++writes}.tmp`

  await $.fs.write(temp, JSON.stringify(ledger))

  if (!isCurrent()) {
    await $.fs.remove(temp).catch(() => undefined)

    return
  }

  await $.fs.rename(temp, file)
}

const startBeat = ($: EngineInterface) => {
  beat ??= $.clock.every(BEAT_MS, () => {
    void heartbeat($)
  })
}

// A write that fails is skipped: the next edit or heartbeat writes the same ledger again.
const save = async ($: EngineInterface, dir: string, ledger: Ledger, windowMin: number) => {
  try {
    const now = await $.clock.now()

    ledger.updatedAt = now
    ledger.files = pruneFiles(ledger.files, now, windowMin * 60_000)
    ledger.title = titleOf(await customTitle($), firstPrompt) || ledger.title

    // A session that ended while this save waited must keep its ended ledger.
    if (own === ledger) {
      await write($, dir, ledger, () => own === ledger)
    }
  } catch {
    // Nothing to report: the ledger is still in memory.
  }
}

const heartbeat = async ($: EngineInterface) => {
  try {
    const dir = await ledgerDir($)

    if (dir !== undefined && own?.id === (await $.session.id())) {
      await save($, dir, own, (await settings($)).windowMin)
    }
  } catch {
    // The next beat tries again.
  }
}

// The ledgers of the other sessions; a file that is old, unreadable or broken is skipped alone.
const othersOf = async ($: EngineInterface, dir: string, id: string, now: number): Promise<Ledger[]> => {
  try {
    const entries = await $.fs.list(dir)
    const read = entries
      // A file untouched for the liveness time cannot hold a live session: it is never read.
      .filter(entry => entry.kind === 'file' && entry.name.endsWith('.json') && now - entry.mtimeMs <= LIVE_MS)
      .map(entry => $.fs.read(`${dir}/${entry.name}`).then(parseLedger, () => undefined))

    return (await Promise.all(read)).filter((one): one is Ledger => one !== undefined && one.id !== id)
  } catch {
    return []
  }
}

const isTracked = async ($: EngineInterface, cwd: string, path: string) => {
  try {
    const { exitCode } = await $.process.run(['git', '-C', cwd, 'ls-files', '--error-unmatch', '--', path], {
      timeoutMs: 5000,
    })

    return exitCode === 0
  } catch {
    return false
  }
}

// Asks the person; a string is the reason to refuse the edit, nothing lets it through.
const decide = async ($: EngineInterface, other: Ledger, at: number, now: number, path: string, key: string, cwd: string) => {
  const title = labelOf(other)
  const when = ago(now - at)
  const isTracking = await isTracked($, cwd, path)
  const options = isTracking ? ['Proceed', WORKTREE, 'Cancel'] : ['Proceed', 'Cancel']

  counts.asked++

  const answer = await $.ui
    .ask(askText(title, path.replace(/\\/g, '/').split('/').pop() ?? path, when), { header: 'Collision', options })
    .catch(() => 'Cancel')

  if (answer === 'Proceed') {
    counts.proceeded++
    proceeded.set(proceededKey(other.id, key), at)

    return undefined
  }

  if (answer === WORKTREE && isTracking) {
    counts.worktree++

    return worktreeDeny(title, path, when)
  }

  counts.cancelled++

  return answer === 'Cancel' || answer.trim() === '' ? cancelDeny(title, path, when) : typedDeny(title, path, when, answer)
}

const guard = async ($: EngineInterface, path: string) => {
  if (path.trim() === '') {
    return undefined
  }

  const { isOn, windowMin } = await settings($)
  const dir = await ledgerDir($)
  const cwd = await $.session.cwd()
  const key = normalizePath(path, cwd)

  if (!isOn || dir === undefined || isIgnored(key)) {
    return undefined
  }

  const id = await $.session.id()
  const now = await $.clock.now()

  // With nobody to ask (a -p run) the edit goes through.
  if ((await $.session.surfaces()).length > 0) {
    const hit = findCollision(await othersOf($, dir, id, now), key, now, windowMin * 60_000, proceeded)
    const refusal = hit && (await decide($, hit.other, hit.at, now, path, key, cwd))

    if (refusal !== undefined) {
      return refusal
    }
  }

  const ledger = await ledgerOf($, dir, id, cwd)

  ledger.cwd = cwd
  // Taken now, not before the question: the person may have taken minutes to answer.
  ledger.files[key] = { path, at: await $.clock.now() }
  await save($, dir, ledger, windowMin)
  startBeat($)

  return undefined
}

const status = async ($: EngineInterface) => {
  const dir = await ledgerDir($)
  const id = await $.session.id()

  return statusText({
    ...(await settings($)),
    now: await $.clock.now(),
    others: dir === undefined ? [] : await othersOf($, dir, id, await $.clock.now()),
    mine: own?.id === id ? own : undefined,
    counts,
  })
}

const act = async ($: EngineInterface, args: string) => {
  const command = parseCommand(args)

  switch (command.kind) {
    case 'status':
      return status($)
    case 'on':
    case 'off':
      return (await stored($.store.set('enabled', command.kind === 'on'))) ? `edit-collision is ${command.kind}.` : SAVE_FAIL
    case 'window':
      return (await stored($.store.set('windowMin', command.minutes)))
        ? `Window set to ${command.minutes} min.`
        : SAVE_FAIL
    default:
      return USAGE
  }
}

export const register: Register = on => {
  own = undefined
  firstPrompt = undefined
  beat = undefined
  proceeded = new Map()
  counts = noCounts()
  writes = 0

  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: 'edit-collision',
        description: 'Show or change the check for files another open session edited',
        argumentHint: '[on | off | window <minutes>]',
      })
    } catch (error) {
      const why = error instanceof Error ? error.message : 'refused'

      $.ui.toast(`edit-collision: /edit-collision was not registered (${why})`)
    }

    // After a reload or a resume this runs with a ledger already on disk: keep it alive without waiting for an
    // edit, and rewrite it at once, as it may already be older than the liveness time.
    try {
      const dir = await ledgerDir($)
      const id = await $.session.id()
      const saved = dir === undefined ? undefined : await savedOf($, dir, id)

      if (dir !== undefined && saved !== undefined && !saved.ended) {
        const ledger = await ledgerOf($, dir, id, await $.session.cwd())

        startBeat($)
        await save($, dir, ledger, (await settings($)).windowMin)
      }
    } catch {
      // The next edit opens the ledger and the heartbeat.
    }

    return next(e)
  })

  on('prompt.submit', ($, e, next) => {
    // A slash command line says what to run, not what the session is about.
    const isCommand = e.command !== undefined || e.text.trimStart().startsWith('/')

    if (firstPrompt === undefined && !isCommand && !e.isMeta && !NOT_TYPED.includes(e.origin.kind) && e.text.trim() !== '') {
      firstPrompt = e.text
    }

    return next(e)
  })

  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    try {
      const refusal = await guard($, String((e.tool === 'NotebookEdit' ? e.notebook_path : e.file_path) ?? ''))

      if (refusal !== undefined) {
        return { deny: refusal }
      }
    } catch {
      // A failure here never blocks the edit.
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    // Cleared first: a heartbeat still in flight sees it is no longer this session's ledger and writes nothing.
    const last = own?.id === e.sessionId ? own : undefined

    own = undefined
    beat?.cancel()
    beat = undefined

    try {
      const dir = await ledgerDir($)

      // A session that never edited has no ledger, and gets none now.
      if (dir !== undefined && (last !== undefined || (await $.fs.exists(`${dir}/${e.sessionId}.json`)))) {
        await write($, dir, {
          id: e.sessionId,
          title: last?.title ?? '',
          cwd: last?.cwd ?? '',
          updatedAt: await $.clock.now(),
          ended: true,
          files: {},
        })
      }
    } catch {
      // The ledger goes stale after the liveness time instead.
    }

    firstPrompt = undefined
    proceeded = new Map()
    counts = noCounts()

    return next(e)
  })

  on('command.run', { command: 'edit-collision' }, async ($, e) => ({
    text: await act($, e.args.trim()).catch(() => READ_FAIL),
  }))
}
