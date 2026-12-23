import { expect, test } from 'claude-code/testing'

import {
  ago,
  askText,
  cancelDeny,
  findCollision,
  isIgnored,
  isLive,
  labelOf,
  normalizePath,
  parseCommand,
  parseLedger,
  proceededKey,
  pruneFiles,
  recentFiles,
  statusText,
  titleOf,
  typedDeny,
  worktreeDeny,
} from './ledger'
import type { Ledger } from './ledger'

const NOW = 10_000_000
const MIN = 60_000

const ledger = (over: Partial<Ledger> = {}): Ledger => ({
  id: 's2',
  title: 'Billing fix',
  cwd: '/repo',
  updatedAt: NOW,
  ended: false,
  files: { '/repo/a.ts': { path: '/repo/a.ts', at: NOW - 5 * MIN } },
  ...over,
})

// Built apart so the file holds no drive-letter path.
const DRIVE = `${'C'}:`

test('normalizePath turns backslashes into slashes and drops dot segments', () => {
  expect(normalizePath('/repo/./src//a.ts', '/x')).toBe('/repo/src/a.ts')
  expect(normalizePath('/repo/src/../a.ts', '/x')).toBe('/repo/a.ts')
  expect(normalizePath('\\repo\\a.ts', '/x')).toBe('/repo/a.ts')
})

test('normalizePath lowercases the whole path when it starts with a drive', () => {
  expect(normalizePath(`${DRIVE}\\Repo\\Src\\A.ts`, '/x')).toBe(`${DRIVE.toLowerCase()}/repo/src/a.ts`)
  expect(normalizePath(`${DRIVE.toLowerCase()}/repo/src/a.ts`, '/x')).toBe(`${DRIVE.toLowerCase()}/repo/src/a.ts`)
  expect(normalizePath('/Repo/A.ts', '/x')).toBe('/Repo/A.ts')
})

test('normalizePath resolves a relative path against the session folder', () => {
  expect(normalizePath('src/a.ts', '/repo')).toBe('/repo/src/a.ts')
  expect(normalizePath('../b.ts', '/repo/sub/')).toBe('/repo/b.ts')
  expect(normalizePath('Src\\A.ts', `${DRIVE}\\Repo`)).toBe(`${DRIVE.toLowerCase()}/repo/src/a.ts`)
})

test('isIgnored matches memory and mod data folders only', () => {
  expect(isIgnored('/home/me/.claude/projects/x/memory/a.md')).toBe(true)
  expect(isIgnored('/home/me/.claude/mods-data/edit-collision/s1.json')).toBe(true)
  expect(isIgnored('/repo/a.ts')).toBe(false)
  expect(isIgnored('/home/me/.claude/settings.json')).toBe(false)
})

test('parseLedger reads a good file and refuses a broken one', () => {
  expect(parseLedger(JSON.stringify(ledger()))).toEqual(ledger())
  expect(parseLedger('{nope')).toBeUndefined()
  expect(parseLedger('null')).toBeUndefined()
  expect(parseLedger(JSON.stringify({ id: 's2' }))).toBeUndefined()
  expect(parseLedger(JSON.stringify({ ...ledger(), files: [] }))).toBeUndefined()
})

test('parseLedger drops file entries without a time and defaults a missing title', () => {
  const raw = { ...ledger(), title: undefined, files: { '/a': { path: '/a', at: 'x' }, '/b': { path: '/b', at: 1 } } }
  expect(parseLedger(JSON.stringify(raw))).toEqual({ ...ledger(), title: '', files: { '/b': { path: '/b', at: 1 } } })
})

test('isLive wants a session that is not ended and beat in the last 3 minutes', () => {
  expect(isLive(ledger(), NOW)).toBe(true)
  expect(isLive(ledger({ updatedAt: NOW - 3 * MIN }), NOW)).toBe(true)
  expect(isLive(ledger({ updatedAt: NOW - 3 * MIN - 1 }), NOW)).toBe(false)
  expect(isLive(ledger({ ended: true }), NOW)).toBe(false)
})

test('recentFiles keeps the edits inside the window, newest first', () => {
  const files = {
    '/old': { path: '/old', at: NOW - 31 * MIN },
    '/a': { path: '/a', at: NOW - 10 * MIN },
    '/b': { path: '/b', at: NOW - 2 * MIN },
    '/edge': { path: '/edge', at: NOW - 30 * MIN },
  }
  expect(recentFiles(ledger({ files }), NOW, 30 * MIN).map(one => one.path)).toEqual(['/b', '/a', '/edge'])
})

test('pruneFiles drops entries older than twice the window', () => {
  const files = {
    '/gone': { path: '/gone', at: NOW - 60 * MIN - 1 },
    '/kept': { path: '/kept', at: NOW - 60 * MIN },
  }
  expect(Object.keys(pruneFiles(files, NOW, 30 * MIN))).toEqual(['/kept'])
})

test('findCollision picks a live session that edited the file inside the window', () => {
  const found = findCollision([ledger()], '/repo/a.ts', NOW, 30 * MIN, new Map())
  expect(found?.other.id).toBe('s2')
  expect(found?.at).toBe(NOW - 5 * MIN)
})

test('findCollision ignores ended, stale and old edits and other files', () => {
  const none = (one: Ledger, key = '/repo/a.ts') => findCollision([one], key, NOW, 30 * MIN, new Map())
  expect(none(ledger({ ended: true }))).toBeUndefined()
  expect(none(ledger({ updatedAt: NOW - 3 * MIN - 1 }))).toBeUndefined()
  expect(none(ledger({ files: { '/repo/a.ts': { path: '/repo/a.ts', at: NOW - 31 * MIN } } }))).toBeUndefined()
  expect(none(ledger(), '/repo/b.ts')).toBeUndefined()
})

test('findCollision skips an edit the person already allowed, and shows a newer one', () => {
  const proceeded = new Map([[proceededKey('s2', '/repo/a.ts'), NOW - 5 * MIN]])
  expect(findCollision([ledger()], '/repo/a.ts', NOW, 30 * MIN, proceeded)).toBeUndefined()
  const newer = ledger({ files: { '/repo/a.ts': { path: '/repo/a.ts', at: NOW - MIN } } })
  expect(findCollision([newer], '/repo/a.ts', NOW, 30 * MIN, proceeded)?.at).toBe(NOW - MIN)
})

test('findCollision takes the most recent edit among several sessions', () => {
  const other = ledger({ id: 's3', files: { '/repo/a.ts': { path: '/repo/a.ts', at: NOW - MIN } } })
  expect(findCollision([ledger(), other], '/repo/a.ts', NOW, 30 * MIN, new Map())?.other.id).toBe('s3')
})

test('ago says just now under a minute, else whole minutes', () => {
  expect(ago(0)).toBe('just now')
  expect(ago(59_999)).toBe('just now')
  expect(ago(MIN)).toBe('1 min ago')
  expect(ago(5 * MIN + 30_000)).toBe('5 min ago')
})

test('titleOf prefers the custom title, clips to 80 characters and joins lines', () => {
  expect(titleOf('Billing fix', 'first prompt')).toBe('Billing fix')
  expect(titleOf(undefined, 'first   prompt\nsecond line')).toBe('first prompt second line')
  expect(titleOf(undefined, 'x'.repeat(100))).toBe('x'.repeat(80))
  expect(titleOf('  ', undefined)).toBe('')
  expect(titleOf(undefined, undefined)).toBe('')
})

test('labelOf falls back to the start of the id', () => {
  expect(labelOf({ id: 'abcdef123456', title: '' })).toBe('session abcdef12')
  expect(labelOf({ id: 'abcdef123456', title: 'Billing fix' })).toBe('Billing fix')
})

test('the question and the deny texts follow the agreed wording', () => {
  expect(askText('Billing fix', 'a.ts', '5 min ago')).toBe(
    'Another open session, "Billing fix", edited a.ts 5 min ago. Edit it here too?',
  )
  expect(cancelDeny('Billing fix', '/repo/a.ts', 'just now')).toBe(
    'Not edited: another open session ("Billing fix") edited /repo/a.ts just now, and the person cancelled this edit. Do not change this file again; tell the person what you were about to change and ask how to go on.',
  )
  expect(typedDeny('Billing fix', '/repo/a.ts', '5 min ago', 'wait for me')).toBe(
    'Not edited: another open session ("Billing fix") edited /repo/a.ts 5 min ago. The person answered: "wait for me". Follow that before touching this file again.',
  )
  expect(worktreeDeny('Billing fix', '/repo/a.ts', '5 min ago')).toBe(
    'Not edited: another open session ("Billing fix") edited /repo/a.ts 5 min ago. The person wants this session\'s work moved into a git worktree so the two sessions stop changing the same files. First list the files you already changed in this checkout (they stay here), then use the EnterWorktree tool and make this change inside the worktree.',
  )
})

test('parseCommand reads status, on, off and window', () => {
  expect(parseCommand('')).toEqual({ kind: 'status' })
  expect(parseCommand('on')).toEqual({ kind: 'on' })
  expect(parseCommand('off')).toEqual({ kind: 'off' })
  expect(parseCommand('window 60')).toEqual({ kind: 'window', minutes: 60 })
  for (const bad of ['window', 'window 0', 'window -5', 'window 1.5', 'window x', 'nope']) {
    expect(parseCommand(bad)).toEqual({ kind: 'usage' })
  }
})

test('statusText lists live sessions with recent edits, recent files and the counts', () => {
  const text = statusText({
    isOn: true,
    windowMin: 30,
    now: NOW,
    others: [
      ledger({
        files: {
          '/repo/a.ts': { path: '/repo/a.ts', at: NOW - 5 * MIN },
          '/repo/b.ts': { path: '/repo/b.ts', at: NOW - 2 * MIN },
        },
      }),
      ledger({ id: 's3', title: 'Ended one', ended: true }),
      ledger({ id: 's4', title: 'Idle one', files: {} }),
    ],
    mine: ledger({ id: 's1', files: { '/repo/c.ts': { path: '/repo/c.ts', at: NOW - 3 * MIN } } }),
    counts: { asked: 3, proceeded: 1, worktree: 1, cancelled: 1 },
  })
  expect(text).toBe(
    [
      'edit-collision: on, window 30 min',
      'Other open sessions with recent edits:',
      '  Billing fix: 2 files, last edit 2 min ago',
      'This session recent files:',
      '  /repo/c.ts 3 min ago',
      'This session: asked 3, proceeded 1, worktree 1, cancelled 1',
    ].join('\n'),
  )
})

test('statusText says none and off when there is nothing to show', () => {
  const text = statusText({
    isOn: false,
    windowMin: 60,
    now: NOW,
    others: [],
    mine: undefined,
    counts: { asked: 0, proceeded: 0, worktree: 0, cancelled: 0 },
  })
  expect(text).toBe(
    [
      'edit-collision: off, window 60 min',
      'Other open sessions with recent edits:',
      '  none',
      'This session recent files:',
      '  none',
      'This session: asked 0, proceeded 0, worktree 0, cancelled 0',
    ].join('\n'),
  )
})
