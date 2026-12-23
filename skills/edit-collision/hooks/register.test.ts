import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { Ledger } from './ledger'

const NOW = 10_000_000
const MIN = 60_000
const HOME = '/home/me'
const DIR = `${HOME}/.claude/mods-data/edit-collision`
const FILE = '/repo/a.ts'

const START = { cwd: '/repo', surface: 'terminal', isInteractive: true } as const
const COMMAND = {
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
} as const
const TYPED = { wait: false, origin: { kind: 'composer' } } as const

type Setup = {
  env?: Record<string, string>
  surfaces?: string[]
  // Paths `git ls-files` knows.
  tracked?: string[]
  // What the person answers; undefined dismisses the question.
  answer?: string
  title?: string
  isListBroken?: boolean
  // Paths ending with this text cannot be read.
  readFail?: string
}

// The harness may spell an absolute path its own way (a drive, backslashes).
const norm = (path: string) => path.replace(/\\/g, '/').replace(/^[A-Za-z]:(?=\/)/, '')

const other = (over: Partial<Ledger> = {}): Ledger => ({
  id: 's2',
  title: 'Billing fix',
  cwd: '/repo',
  updatedAt: NOW,
  ended: false,
  files: { [FILE]: { path: FILE, at: NOW - 5 * MIN } },
  ...over,
})

// Nothing sits beneath the mod: these hooks stand for the disk, the store, the git
// command, the person and the engine.
const world = (on: On, setup: Setup = {}) => {
  const files = new Map<string, string>()
  const mtimes = new Map<string, number>()
  const state = {
    id: 's1',
    surfaces: setup.surfaces ?? ['terminal'],
    isWriteBroken: false,
    isRenameBroken: false,
    // A promise the next write waits for, so a test can hold one write back.
    stall: undefined as Promise<void> | undefined,
    answer: setup.answer,
  }
  const calls = {
    writes: [] as string[],
    renames: [] as [string, string][],
    asked: [] as { question: string; header: string; options: string[] }[],
    edited: [] as string[],
    git: [] as { argv: readonly string[]; timeoutMs?: number }[],
    read: [] as string[],
    registered: [] as string[],
  }
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, setup.env ?? { USERPROFILE: HOME })
  const store = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    store.delete(e.key)
    return { value: undefined }
  })
  on('session.id', () => ({ value: state.id }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.info', () => ({ value: { transcriptPath: '/t/s1.jsonl' } }))
  on('session.surfaces', () => ({ value: state.surfaces as never }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('command.register', (_, e) => {
    calls.registered.push(e.name)
    return { value: { command: e.name } }
  })
  on('fs.list', (_, e) => {
    if (setup.isListBroken) throw new Error('EACCES')
    const dir = `${norm(e.path)}/`
    const names = [...files.keys()].filter(path => path.startsWith(dir) && !path.slice(dir.length).includes('/'))

    return {
      value: names.map(path => ({
        name: path.slice(dir.length),
        kind: 'file',
        size: 0,
        mtimeMs: mtimes.get(path) ?? NOW,
        isLink: false,
      })),
    }
  })
  on('fs.exists', (_, e) => ({ value: files.has(norm(e.path)) }))
  on('fs.read', (_, e) => {
    const path = norm(e.path)
    calls.read.push(path)
    if (setup.readFail !== undefined && path.endsWith(setup.readFail)) throw new Error('EBUSY')
    const text = files.get(path)
    if (text === undefined) throw new Error('ENOENT')

    return { value: text }
  })
  on('fs.write', async (_, e) => {
    if (state.isWriteBroken) throw new Error('EBUSY')
    const gate = state.stall
    state.stall = undefined
    await gate
    calls.writes.push(norm(e.path))
    files.set(norm(e.path), e.text)
    mtimes.set(norm(e.path), clock.now())

    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    if (!files.has(norm(e.path))) throw new Error('ENOENT')
    files.delete(norm(e.path))
    mtimes.delete(norm(e.path))

    return { value: undefined }
  })
  on('fs.rename', (_, e) => {
    if (state.isRenameBroken) throw new Error('EBUSY')
    const [from, to] = [norm(e.from), norm(e.to)]
    calls.renames.push([from, to])
    if (!files.has(from)) throw new Error('ENOENT')
    files.set(to, files.get(from) ?? '')
    mtimes.set(to, mtimes.get(from) ?? NOW)
    files.delete(from)
    mtimes.delete(from)

    return { value: undefined }
  })
  on('process.run', (_, e) => {
    calls.git.push({ argv: e.argv, timeoutMs: e.init?.timeoutMs })
    const isTracked = (setup.tracked ?? []).includes(e.argv.at(-1) ?? '')

    return {
      value: { exitCode: isTracked ? 0 : 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })
  on('tool.call', (_, e) => {
    if (e.tool === 'AskUserQuestion') {
      const [one] = (e as unknown as { questions: { question: string; header: string; options: { label: string }[] }[] })
        .questions
      if (one === undefined) throw new Error('no question')
      calls.asked.push({ question: one.question, header: one.header, options: one.options.map(option => option.label) })
      if (state.answer === undefined) throw new Error('dismissed')

      return { result: { questions: [], answers: { [one.question]: state.answer } }, text: '' } as never
    }
    const input = e as unknown as { file_path?: string; notebook_path?: string }
    calls.edited.push(input.file_path ?? input.notebook_path ?? '')

    return { result: {}, text: 'ok' } as never
  })
  if (setup.title !== undefined) {
    files.set('/t/s1/custom-title.json', JSON.stringify({ customTitle: setup.title }))
  }

  const put = (ledger: Ledger) => {
    files.set(`${DIR}/${ledger.id}.json`, JSON.stringify(ledger))
    mtimes.set(`${DIR}/${ledger.id}.json`, ledger.updatedAt)
  }
  const mine = () => JSON.parse(files.get(`${DIR}/s1.json`) ?? 'null') as Ledger | null

  return { files, calls, clock, store, state, put, mine }
}

const edit = ($: Engine, path = FILE, tool: 'Edit' | 'Write' | 'NotebookEdit' = 'Edit') =>
  $.tool.call(
    (tool === 'NotebookEdit'
      ? { tool, notebook_path: path, new_source: 'x' }
      : { tool, file_path: path, old_string: 'a', new_string: 'b' }) as never,
  )

const run = async ($: Engine, args: string) => (await $.command.run({ ...COMMAND, command: 'edit-collision', args })).text

test('an edit with nobody else around passes and the ledger records the file', async ($, on) => {
  const { calls, mine } = world(on)
  await $.session.start(START)

  const result = await edit($)

  expect(result.deny).toBeUndefined()
  expect(calls.asked).toEqual([])
  expect(calls.edited).toEqual([FILE])
  expect(mine()).toEqual({
    id: 's1',
    title: '',
    cwd: '/repo',
    updatedAt: NOW,
    ended: false,
    files: { [FILE]: { path: FILE, at: NOW } },
  })
})

test('a session that never edits leaves no ledger, not even after a heartbeat', async ($, on) => {
  const { files, clock } = world(on)
  await $.session.start(START)
  await clock.advance(5 * MIN)

  expect(files.size).toBe(0)
})

test('a live session that edited the file asks, with the agreed text and options', async ($, on) => {
  const { calls, put } = world(on, { answer: 'Proceed' })
  put(other())
  await $.session.start(START)

  await edit($)

  expect(calls.asked).toEqual([
    {
      question: 'Another open session, "Billing fix", edited a.ts 5 min ago. Edit it here too?',
      header: 'Collision',
      options: ['Proceed', 'Cancel'],
    },
  ])
})

test('Proceed lets the edit through, is remembered, and a newer edit asks again', async ($, on) => {
  const { calls, put, mine } = world(on, { answer: 'Proceed' })
  put(other())
  await $.session.start(START)

  expect((await edit($)).deny).toBeUndefined()
  expect(calls.edited).toEqual([FILE])
  expect(mine()?.files[FILE]?.at).toBe(NOW)

  await edit($)
  expect(calls.asked).toHaveLength(1)
  expect(calls.edited).toEqual([FILE, FILE])

  put(other({ files: { [FILE]: { path: FILE, at: NOW - MIN } } }))
  await edit($)
  expect(calls.asked).toHaveLength(2)
  expect(calls.asked[1]?.question).toMatch(/edited a\.ts 1 min ago/)
})

test('Cancel denies with the cancel text, edits nothing and records nothing', async ($, on) => {
  const { calls, put, mine } = world(on, { answer: 'Cancel' })
  put(other())
  await $.session.start(START)

  const result = await edit($)

  expect(result.deny).toBe(
    'Not edited: another open session ("Billing fix") edited /repo/a.ts 5 min ago, and the person cancelled this edit. Do not change this file again; tell the person what you were about to change and ask how to go on.',
  )
  expect(calls.edited).toEqual([])
  expect(mine()).toBeNull()
})

test('a dismissed question counts as a cancel', async ($, on) => {
  const { put } = world(on)
  put(other())
  await $.session.start(START)

  expect((await edit($)).deny).toMatch(/the person cancelled this edit/)
})

test('a worktree is offered only for a tracked file, with git asked for five seconds at most', async ($, on) => {
  const { calls, put } = world(on, { answer: 'Proceed', tracked: [FILE] })
  put(other({ files: { [FILE]: { path: FILE, at: NOW - 5 * MIN }, '/repo/new.ts': { path: '/repo/new.ts', at: NOW } } }))
  await $.session.start(START)

  await edit($)
  await edit($, '/repo/new.ts')

  expect(calls.asked.map(one => one.options)).toEqual([
    ['Proceed', 'Move to a worktree', 'Cancel'],
    ['Proceed', 'Cancel'],
  ])
  expect(calls.git[0]).toEqual({
    argv: ['git', '-C', '/repo', 'ls-files', '--error-unmatch', '--', FILE],
    timeoutMs: 5000,
  })
})

test('Move to a worktree denies with the worktree text', async ($, on) => {
  const { calls, put } = world(on, { answer: 'Move to a worktree', tracked: [FILE] })
  put(other())
  await $.session.start(START)

  const result = await edit($)

  expect(result.deny).toBe(
    'Not edited: another open session ("Billing fix") edited /repo/a.ts 5 min ago. The person wants this session\'s work moved into a git worktree so the two sessions stop changing the same files. First list the files you already changed in this checkout (they stay here), then use the EnterWorktree tool and make this change inside the worktree.',
  )
  expect(calls.edited).toEqual([])
})

test('text typed under Other denies and quotes it', async ($, on) => {
  const { put } = world(on, { answer: 'wait until I am done' })
  put(other())
  await $.session.start(START)

  expect((await edit($)).deny).toBe(
    'Not edited: another open session ("Billing fix") edited /repo/a.ts 5 min ago. The person answered: "wait until I am done". Follow that before touching this file again.',
  )
})

test('an edit made a moment ago reads just now', async ($, on) => {
  const { calls, put } = world(on, { answer: 'Proceed' })
  put(other({ files: { [FILE]: { path: FILE, at: NOW - 10_000 } } }))
  await $.session.start(START)

  await edit($)

  expect(calls.asked[0]?.question).toMatch(/edited a\.ts just now\. Edit/)
})

const QUIET: [string, Partial<Ledger>][] = [
  ['another session that ended', { ended: true }],
  ['another session whose heartbeat is older than 3 minutes', { updatedAt: NOW - 3 * MIN - 1 }],
  ['an edit older than the window', { files: { [FILE]: { path: FILE, at: NOW - 31 * MIN } } }],
  ['an edit to another file', { files: { '/repo/b.ts': { path: '/repo/b.ts', at: NOW } } }],
]

for (const [name, over] of QUIET) {
  test(`${name} asks nothing`, async ($, on) => {
    const { calls, put } = world(on, { answer: 'Cancel' })
    put(other(over))
    await $.session.start(START)

    expect((await edit($)).deny).toBeUndefined()
    expect(calls.asked).toEqual([])
  })
}

test('a session that was killed without ending asks nothing 3 minutes after its last heartbeat', async ($, on) => {
  const { calls, put } = world(on, { answer: 'Cancel' })
  put(other({ ended: false, updatedAt: NOW - 3 * MIN - 1, files: { [FILE]: { path: FILE, at: NOW - 5 * MIN } } }))
  await $.session.start(START)

  expect((await edit($)).deny).toBeUndefined()
  expect(calls.asked).toEqual([])
})

test('a session whose last heartbeat is exactly 3 minutes old still asks', async ($, on) => {
  const { calls, put } = world(on, { answer: 'Cancel' })
  put(other({ ended: false, updatedAt: NOW - 3 * MIN, files: { [FILE]: { path: FILE, at: NOW - 5 * MIN } } }))
  await $.session.start(START)

  expect((await edit($)).deny).toMatch(/the person cancelled this edit/)
  expect(calls.asked).toHaveLength(1)
})

test('a ledger file untouched for over 3 minutes is not even read', async ($, on) => {
  const { calls, put } = world(on, { answer: 'Cancel' })
  put(other({ updatedAt: NOW - 3 * MIN - 1 }))
  await $.session.start(START)

  await edit($)

  expect(calls.read).not.toContain(`${DIR}/s2.json`)
})

test('with no surface to ask on, the edit goes through and is still recorded', async ($, on) => {
  const { calls, put, mine } = world(on, { surfaces: [], answer: 'Cancel' })
  put(other())
  await $.session.start(START)

  expect((await edit($)).deny).toBeUndefined()
  expect(calls.asked).toEqual([])
  expect(mine()?.files[FILE]?.at).toBe(NOW)
})

test('memory and mod data paths are never asked about nor recorded', async ($, on) => {
  const { calls, put, mine } = world(on, { answer: 'Cancel' })
  const memory = `${HOME}/.claude/projects/p1/memory/note.md`
  const data = `${DIR}/s9.json`
  put(other({ files: { [memory]: { path: memory, at: NOW }, [data]: { path: data, at: NOW } } }))
  await $.session.start(START)

  expect((await edit($, memory)).deny).toBeUndefined()
  expect((await edit($, data, 'Write')).deny).toBeUndefined()
  expect(calls.asked).toEqual([])
  expect(calls.edited).toEqual([memory, data])
  expect(mine()).toBeNull()
})

test('every other path is watched, a Write and a notebook edit too', async ($, on) => {
  const { calls, put } = world(on, { answer: 'Proceed' })
  put(
    other({
      files: {
        '/repo/w.ts': { path: '/repo/w.ts', at: NOW - MIN },
        '/repo/n.ipynb': { path: '/repo/n.ipynb', at: NOW - MIN },
        '/repo/notes/docs/x.md': { path: '/repo/notes/docs/x.md', at: NOW - MIN },
      },
    }),
  )
  await $.session.start(START)

  await edit($, '/repo/w.ts', 'Write')
  await edit($, '/repo/n.ipynb', 'NotebookEdit')
  await edit($, '/repo/notes/docs/x.md')

  expect(calls.asked).toHaveLength(3)
})

test('a shell command is not watched', async ($, on) => {
  const { files } = world(on)
  await $.session.start(START)

  await $.tool.call({ tool: 'Bash', command: 'echo hi > a.ts' } as never)

  expect(files.size).toBe(0)
})

// Built apart so the file holds no drive-letter path.
const DRIVE = `${'C'}:`
const LOWER = DRIVE.toLowerCase()

test('a path is compared after backslashes, drive case and relative parts are normalized', async ($, on) => {
  const { calls, put } = world(on, { answer: 'Proceed' })
  put(
    other({
      files: {
        [`${LOWER}/repo/win.ts`]: { path: `${DRIVE}\\Repo\\win.ts`, at: NOW - MIN },
        '/repo/a.ts': { path: '/repo/a.ts', at: NOW - MIN },
      },
    }),
  )
  await $.session.start(START)

  await edit($, `${DRIVE}\\Repo\\WIN.ts`)
  await edit($, 'a.ts')
  await edit($, '/repo/sub/../a.ts')

  expect(calls.asked).toHaveLength(2)
  expect(calls.asked[0]?.question).toMatch(/edited WIN\.ts/)
})

test('off turns the check off for good and on brings it back', async ($, on) => {
  const { calls, put, store, files } = world(on, { answer: 'Cancel' })
  put(other())
  await $.session.start(START)

  expect(await run($, 'off')).toMatch(/off/)
  expect(store.get('enabled')).toBe(false)
  expect((await edit($)).deny).toBeUndefined()
  expect(calls.asked).toEqual([])
  expect(files.has(`${DIR}/s1.json`)).toBe(false)

  expect(await run($, 'on')).toMatch(/on/)
  expect((await edit($)).deny).toBeDefined()
})

test('window changes how long an edit counts, and is kept', async ($, on) => {
  const { calls, put, store } = world(on, { answer: 'Proceed' })
  put(other({ files: { [FILE]: { path: FILE, at: NOW - 45 * MIN } } }))
  await $.session.start(START)

  await edit($)
  expect(calls.asked).toEqual([])

  expect(await run($, 'window 60')).toMatch(/60/)
  expect(store.get('windowMin')).toBe(60)
  await edit($)
  expect(calls.asked).toHaveLength(1)
})

test('window refuses what is not a positive whole number', async ($, on) => {
  const { store } = world(on)
  await $.session.start(START)

  for (const args of ['window', 'window 0', 'window x', 'window 1.5', 'nope']) {
    expect(await run($, args)).toMatch(/^Usage: /)
  }
  expect(store.has('windowMin')).toBe(false)
})

test('the command is registered when the session starts', async ($, on) => {
  const { calls } = world(on)
  await $.session.start(START)

  expect(calls.registered).toEqual(['edit-collision'])
})

test('status shows the setting, other sessions, this session files and the counts', async ($, on) => {
  const { put, state } = world(on)
  put(other({ files: { [FILE]: { path: FILE, at: NOW - 5 * MIN }, '/repo/b.ts': { path: '/repo/b.ts', at: NOW - 2 * MIN } } }))
  await $.session.start(START)
  state.answer = 'Proceed'
  await edit($)
  state.answer = 'Cancel'
  await edit($, '/repo/b.ts')

  expect(await run($, '')).toBe(
    [
      'edit-collision: on, window 30 min',
      'Other open sessions with recent edits:',
      '  Billing fix: 2 files, last edit 2 min ago',
      'This session recent files:',
      '  /repo/a.ts just now',
      'This session: asked 2, proceeded 1, worktree 0, cancelled 1',
    ].join('\n'),
  )
})

test('the heartbeat rewrites updatedAt every minute and keeps the files', async ($, on) => {
  const { clock, mine } = world(on)
  await $.session.start(START)
  await edit($)

  await clock.advance(MIN)
  expect(mine()?.updatedAt).toBe(NOW + MIN)
  await clock.advance(MIN)
  expect(mine()?.updatedAt).toBe(NOW + 2 * MIN)
  expect(mine()?.files[FILE]?.at).toBe(NOW)
})

test('two failed heartbeats in a row still leave the ledger inside the liveness time', async ($, on) => {
  const { clock, mine, state } = world(on)
  await $.session.start(START)
  await edit($)
  state.isRenameBroken = true
  await clock.advance(2 * MIN)
  state.isRenameBroken = false
  await clock.advance(MIN)
  expect(mine()?.updatedAt).toBe(NOW + 3 * MIN)
})

test('a resumed session refreshes its stale ledger at session start', async ($, on) => {
  const { put, mine } = world(on)
  put({ id: 's1', title: 'Kept', cwd: '/repo', updatedAt: NOW - 10 * MIN, ended: false, files: { [FILE]: { path: FILE, at: NOW - 12 * MIN } } })
  await $.session.start(START)
  expect(mine()?.updatedAt).toBe(NOW)
})

test('the heartbeat drops own entries older than twice the window', async ($, on) => {
  const { clock, mine } = world(on)
  await $.session.start(START)
  await edit($)

  await clock.advance(61 * MIN)

  expect(mine()?.files).toEqual({})
})

test('ending the session writes ended with no files, and the heartbeat stops', async ($, on) => {
  const { clock, mine } = world(on)
  await $.session.start(START)
  await edit($)

  await $.session.end({ reason: 'other', sessionId: 's1', resume: {} } as never)
  const ended = mine()

  expect(ended?.ended).toBe(true)
  expect(ended?.files).toEqual({})
  await clock.advance(5 * MIN)
  expect(mine()).toEqual(ended)
})

test('ending a session that never edited writes nothing', async ($, on) => {
  const { files } = world(on)
  await $.session.start(START)

  await $.session.end({ reason: 'other', sessionId: 's1', resume: {} } as never)

  expect(files.size).toBe(0)
})

test('after a clear the next edit opens a ledger for the new session', async ($, on) => {
  const { files, state } = world(on)
  await $.session.start(START)
  await edit($)

  await $.session.end({ reason: 'clear', sessionId: 's1', resume: {} } as never)
  state.id = 's5'
  await edit($, '/repo/b.ts')

  expect(JSON.parse(files.get(`${DIR}/s1.json`) ?? 'null').ended).toBe(true)
  expect(Object.keys(JSON.parse(files.get(`${DIR}/s5.json`) ?? 'null').files)).toEqual(['/repo/b.ts'])
})

test('the title is the custom title file when there is one', async ($, on) => {
  const { mine } = world(on, { title: 'Billing fix' })
  await $.session.start(START)
  await $.prompt.submit({ ...TYPED, text: 'first prompt' })

  await edit($)

  expect(mine()?.title).toBe('Billing fix')
})

test('without a title file the first typed prompt is the title, clipped to 80 characters', async ($, on) => {
  const { mine } = world(on)
  await $.session.start(START)
  await $.prompt.submit({ ...TYPED, text: 'x'.repeat(100) })
  await $.prompt.submit({ ...TYPED, text: 'second prompt' })

  await edit($)

  expect(mine()?.title).toBe('x'.repeat(80))
})

test('prompts the person did not type never become the title', async ($, on) => {
  const { mine } = world(on)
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
    await $.prompt.submit({ wait: false, origin: { kind }, text: 'worker done' } as never)
  }
  await $.prompt.submit({ ...TYPED, text: 'see this', isMeta: true } as never)
  await edit($)
  expect(mine()?.title).toBe('')

  await $.prompt.submit({ wait: false, origin: { kind: 'sdk' }, text: 'typed by the sdk' } as never)
  await edit($, '/repo/b.ts')
  expect(mine()?.title).toBe('typed by the sdk')
})

test('a title file that is broken counts as no title', async ($, on) => {
  const { files, mine } = world(on)
  files.set('/t/s1/custom-title.json', '{nope')
  await $.session.start(START)
  await $.prompt.submit({ ...TYPED, text: 'fallback title' })

  await edit($)

  expect(mine()?.title).toBe('fallback title')
})

test('a session with no title is named by the start of its id', async ($, on) => {
  const { calls, put } = world(on, { answer: 'Proceed' })
  put(other({ id: 'abcdef123456', title: '' }))
  await $.session.start(START)

  await edit($)

  expect(calls.asked[0]?.question).toMatch(/^Another open session, "session abcdef12", edited/)
})

test('a write that fails lets the edit through and is written again by the next edit', async ($, on) => {
  const { state, mine } = world(on)
  await $.session.start(START)
  state.isWriteBroken = true

  expect((await edit($)).deny).toBeUndefined()
  expect(mine()).toBeNull()

  state.isWriteBroken = false
  await edit($, '/repo/b.ts')
  expect(Object.keys(mine()?.files ?? {}).sort()).toEqual([FILE, '/repo/b.ts'])
})

test('a write that fails is written again by the heartbeat', async ($, on) => {
  const { state, mine, clock } = world(on)
  await $.session.start(START)
  state.isWriteBroken = true
  await edit($)

  state.isWriteBroken = false
  await clock.advance(MIN)

  expect(mine()?.files[FILE]?.at).toBe(NOW)
})

test('a folder that cannot be listed or a ledger that cannot be read lets the edit through', async ($, on) => {
  const broken = world(on, { isListBroken: true, answer: 'Cancel' })
  await $.session.start(START)
  expect((await edit($)).deny).toBeUndefined()
  expect(broken.calls.asked).toEqual([])
})

test('one ledger that cannot be read does not hide the others', async ($, on) => {
  const { calls, put } = world(on, { answer: 'Proceed', readFail: 's3.json' })
  put(other({ id: 's3', title: 'Unreadable' }))
  put(other())
  await $.session.start(START)

  await edit($)

  expect(calls.asked).toHaveLength(1)
  expect(calls.asked[0]?.question).toMatch(/"Billing fix"/)
})

test('a ledger holding broken JSON is skipped', async ($, on) => {
  const { files, calls } = world(on, { answer: 'Cancel' })
  files.set(`${DIR}/s3.json`, '{nope')
  await $.session.start(START)

  expect((await edit($)).deny).toBeUndefined()
  expect(calls.asked).toEqual([])
})

test('the ledger lives under HOME when USERPROFILE is not set', async ($, on) => {
  const { files } = world(on, { env: { HOME } })
  await $.session.start(START)

  await edit($)

  expect(files.has(`${DIR}/s1.json`)).toBe(true)
})

test('with no home folder known the edit goes through and nothing is written', async ($, on) => {
  const { files, calls } = world(on, { env: {}, answer: 'Cancel' })
  await $.session.start(START)

  expect((await edit($)).deny).toBeUndefined()
  expect(files.size).toBe(0)
  expect(calls.edited).toEqual([FILE])
})

// Lets a test replace one of the world hooks (the harness refuses a second registration).
const without = (on: On, names: string[]) =>
  ((name: string, ...rest: unknown[]) =>
    names.includes(name) ? undefined : (on as unknown as (...args: unknown[]) => unknown)(name, ...rest)) as unknown as On

test('after a reload the session start restarts the heartbeat of a ledger already on disk', async ($, on) => {
  const { put, mine, clock } = world(on)
  put({ id: 's1', title: 'Kept', cwd: '/repo', updatedAt: NOW, ended: false, files: { [FILE]: { path: FILE, at: NOW } } })
  await $.session.start(START)

  await clock.advance(2 * MIN)

  expect(mine()?.updatedAt).toBe(NOW + 2 * MIN)
  expect(mine()?.title).toBe('Kept')
  expect(Object.keys(mine()?.files ?? {})).toEqual([FILE])
})

test('the session start leaves an ended ledger alone', async ($, on) => {
  const { put, mine, clock } = world(on)
  put({ id: 's1', title: 'Old', cwd: '/repo', updatedAt: NOW, ended: true, files: {} })
  await $.session.start(START)

  await clock.advance(2 * MIN)

  expect(mine()?.ended).toBe(true)
  expect(mine()?.updatedAt).toBe(NOW)
})

test('an edit allowed after a long dialog is recorded when it went through', async ($, on) => {
  const w = world(without(on, ['tool.call']))
  on('tool.call', async (_, e) => {
    if (e.tool === 'AskUserQuestion') {
      const [one] = (e as unknown as { questions: { question: string }[] }).questions
      if (one === undefined) throw new Error('no question')
      w.calls.asked.push({ question: one.question, header: '', options: [] })
      await w.clock.sleep(31 * MIN)

      return { result: { questions: [], answers: { [one.question]: 'Proceed' } }, text: '' } as never
    }
    w.calls.edited.push((e as unknown as { file_path: string }).file_path)

    return { result: {}, text: 'ok' } as never
  })
  w.put(other())
  await $.session.start(START)

  const pending = edit($)
  await w.clock.settle()
  await w.clock.advance(31 * MIN)
  await pending

  expect(w.calls.edited).toEqual([FILE])
  expect(w.mine()?.files[FILE]?.at).toBe(NOW + 31 * MIN)
})

test('two overlapping first edits of one session are both recorded', async ($, on) => {
  const { mine } = world(on)
  await $.session.start(START)

  await Promise.all([edit($, '/repo/a.ts'), edit($, '/repo/b.ts')])

  expect(Object.keys(mine()?.files ?? {}).sort()).toEqual(['/repo/a.ts', '/repo/b.ts'])
})

test('a heartbeat in flight when the session ends does not bring the ledger back', async ($, on) => {
  let release = () => {}
  let isSlow = false
  const w = world(without(on, ['session.info']))
  on('session.info', async () => {
    if (isSlow) {
      await new Promise<void>(resolve => {
        release = resolve
      })
    }

    return { value: { transcriptPath: '/t/s1.jsonl' } } as never
  })
  await $.session.start(START)
  await edit($)
  isSlow = true
  await w.clock.advance(MIN)

  await $.session.end({ reason: 'other', sessionId: 's1', resume: {} } as never)
  expect(w.mine()?.ended).toBe(true)
  release()
  await w.clock.settle()

  expect(w.mine()?.ended).toBe(true)
  expect(w.mine()?.files).toEqual({})
})

test('a ledger is written to a temp name and renamed, so a reader never sees half of it', async ($, on) => {
  const { calls, files } = world(on)
  await $.session.start(START)

  await edit($)

  expect(calls.writes).toEqual([`${DIR}/s1.json.1.tmp`])
  expect(calls.renames).toEqual([[`${DIR}/s1.json.1.tmp`, `${DIR}/s1.json`]])
  expect([...files.keys()].filter(path => path.startsWith(DIR))).toEqual([`${DIR}/s1.json`])
})

test('the ended ledger is renamed into place too', async ($, on) => {
  const { calls } = world(on)
  await $.session.start(START)
  await edit($)

  await $.session.end({ reason: 'other', sessionId: 's1', resume: {} } as never)

  expect(calls.writes.at(-1)).toBe(`${DIR}/s1.json.2.tmp`)
  expect(calls.renames.at(-1)).toEqual([`${DIR}/s1.json.2.tmp`, `${DIR}/s1.json`])
})

test('a rename that fails lets the edit through and the next edit writes the ledger again', async ($, on) => {
  const { state, mine } = world(on)
  await $.session.start(START)
  state.isRenameBroken = true

  expect((await edit($)).deny).toBeUndefined()
  expect(mine()).toBeNull()

  state.isRenameBroken = false
  await edit($, '/repo/b.ts')
  expect(Object.keys(mine()?.files ?? {}).sort()).toEqual([FILE, '/repo/b.ts'])
})

test('a leftover temp file is never read as a ledger', async ($, on) => {
  const { files, calls } = world(on, { answer: 'Cancel' })
  files.set(`${DIR}/s2.json.tmp`, JSON.stringify(other()))
  await $.session.start(START)

  expect((await edit($)).deny).toBeUndefined()
  expect(calls.asked).toEqual([])
  expect(calls.read).not.toContain(`${DIR}/s2.json.tmp`)
})

test('a slash command is never the title, whether the engine marks it or not', async ($, on) => {
  const { mine } = world(on)
  await $.session.start(START)
  await $.prompt.submit({ ...TYPED, text: '/edit-collision' })
  await $.prompt.submit({ ...TYPED, text: 'review the plan', command: { name: 'review' } } as never)
  await edit($)
  expect(mine()?.title).toBe('')

  await $.prompt.submit({ ...TYPED, text: 'real work' })
  await edit($, '/repo/b.ts')
  expect(mine()?.title).toBe('real work')
})

test('a call with no path is skipped and records nothing', async ($, on) => {
  const { files, calls } = world(on, { answer: 'Cancel' })
  await $.session.start(START)

  expect((await $.tool.call({ tool: 'NotebookEdit', new_source: 'x' } as never)).deny).toBeUndefined()
  expect((await $.tool.call({ tool: 'Edit', old_string: 'a', new_string: 'b' } as never)).deny).toBeUndefined()
  expect((await $.tool.call({ tool: 'Write', file_path: '  ', content: 'x' } as never)).deny).toBeUndefined()

  expect(files.size).toBe(0)
  expect(calls.asked).toEqual([])
})

test('a part-written ledger is skipped and does not hide a good one', async ($, on) => {
  const { files, calls, put } = world(on, { answer: 'Proceed' })
  files.set(`${DIR}/s3.json`, '{"id":"s3","title":"Half","updatedAt":')
  put(other())
  await $.session.start(START)

  await edit($)

  expect(calls.asked).toHaveLength(1)
  expect(calls.asked[0]?.question).toMatch(/"Billing fix"/)
})

test('a ledger with wrong field types or no ended flag is skipped', async ($, on) => {
  const { files, calls } = world(on, { answer: 'Cancel' })
  const { ended: _ended, ...noFlag } = other({ id: 's6' })
  files.set(`${DIR}/s3.json`, JSON.stringify({ ...other({ id: 's3' }), updatedAt: String(NOW) }))
  files.set(`${DIR}/s4.json`, JSON.stringify({ ...other({ id: 's4' }), ended: 'false' }))
  files.set(`${DIR}/s5.json`, JSON.stringify([other({ id: 's5' })]))
  files.set(`${DIR}/s6.json`, JSON.stringify(noFlag))
  await $.session.start(START)

  expect((await edit($)).deny).toBeUndefined()
  expect(calls.asked).toEqual([])
})

test('a memory or mod data path with backslashes and mixed case is ignored', async ($, on) => {
  const { calls, mine } = world(on, { answer: 'Cancel' })
  await $.session.start(START)

  await edit($, `${DRIVE}\\Users\\Me\\.Claude\\Projects\\p\\memory\\a.md`)
  await edit($, `${DRIVE}\\Users\\Me\\.claude\\mods-data\\x\\s9.json`, 'Write')

  expect(calls.asked).toEqual([])
  expect(mine()).toBeNull()
})

test('a blank typed answer counts as a cancel', async ($, on) => {
  const { put } = world(on, { answer: '   ' })
  put(other())
  await $.session.start(START)

  expect((await edit($)).deny).toMatch(/the person cancelled this edit/)
})

test('typing the worktree label on an untracked file is a typed answer', async ($, on) => {
  const { put } = world(on, { answer: 'Move to a worktree' })
  put(other())
  await $.session.start(START)

  expect((await edit($)).deny).toMatch(/The person answered: "Move to a worktree"/)
})

test('a session whose ledger says ended is live again after an edit and keeps its title', async ($, on) => {
  const { put, mine } = world(on)
  put({ id: 's1', title: 'Old', cwd: '/repo', updatedAt: NOW - MIN, ended: true, files: {} })
  await $.session.start(START)

  await edit($)

  expect(mine()?.ended).toBe(false)
  expect(mine()?.title).toBe('Old')
})

test('a session.end whose write fails does not throw', async ($, on) => {
  const { state } = world(on)
  await $.session.start(START)
  await edit($)
  state.isWriteBroken = true

  const result = await $.session.end({ reason: 'other', sessionId: 's1', resume: {} } as never)

  expect(result.sessionId).toBe('s1')
})

test('a session folder that cannot be read lets the edit through', async ($, on) => {
  const { calls, put } = world(without(on, ['session.cwd']), { answer: 'Cancel' })
  on('session.cwd', () => {
    throw new Error('cwd refused')
  })
  put(other())
  await $.session.start(START)

  expect((await edit($)).deny).toBeUndefined()
  expect(calls.edited).toEqual([FILE])
})

test('after a clear the old first prompt does not name the new session', async ($, on) => {
  const { files, state } = world(on)
  await $.session.start(START)
  await $.prompt.submit({ ...TYPED, text: 'old work' })
  await edit($)

  await $.session.end({ reason: 'clear', sessionId: 's1', resume: {} } as never)
  state.id = 's5'
  await edit($, '/repo/b.ts')

  expect(JSON.parse(files.get(`${DIR}/s5.json`) ?? 'null').title).toBe('')
})

test('after a clear an earlier Proceed is asked again', async ($, on) => {
  const { calls, put, state } = world(on, { answer: 'Proceed' })
  put(other())
  await $.session.start(START)
  await edit($)

  await $.session.end({ reason: 'clear', sessionId: 's1', resume: {} } as never)
  state.id = 's5'
  await edit($)

  expect(calls.asked).toHaveLength(2)
})

test('a heartbeat whose temp write lands after the session ended does not bring the ledger back', async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  await edit($)
  let release = () => {}
  w.state.stall = new Promise<void>(resolve => {
    release = resolve
  })
  await w.clock.advance(MIN)

  await $.session.end({ reason: 'other', sessionId: 's1', resume: {} } as never)
  expect(w.mine()?.ended).toBe(true)
  release()
  await w.clock.settle()

  expect(w.mine()?.ended).toBe(true)
  expect(w.mine()?.files).toEqual({})
  expect([...w.files.keys()].filter(path => path.endsWith('.tmp'))).toEqual([])
})

test('every write has its own temp name', async ($, on) => {
  const { calls, clock } = world(on)
  await $.session.start(START)
  await edit($)
  await clock.advance(MIN)

  expect(new Set(calls.writes).size).toBe(calls.writes.length)
  expect(calls.writes.every(path => path.endsWith('.tmp') && !path.endsWith('.json'))).toBe(true)
})
