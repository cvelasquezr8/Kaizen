import { expect, test } from 'claude-code/testing'

import {
  compactParts,
  groupRows,
  idFromPrompt,
  idFromTitle,
  parseItems,
  parseTable,
  pickItem,
  summarize,
  summaryParts,
} from './parse'

const LINES = [
  '# Status',
  '',
  'Some intro | with a pipe',
  '',
  '| Task | State | Validator | Detail | Updated |',
  '|---|---|---|---|---|',
  '| T0 backup | done | v0 | d0 | 2026-12-01 |',
  '| T1 parser 🆕 | pending (stack stopped for the pause) | v1 | d1 | 2026-12-02 |',
  '| T2 pane | In Progress | v2 | d2 | 2026-12-03 |',
  '| T3 ask | question | v3 | d3 | 2026-12-04 |',
  '| T4 live run | blocked (live run paused, X1) | v4 | d4 | 2026-12-05 |',
  '| T5 old | dropped (2026-12-08: replaced by Y2 ...) | v5 | d5 | 2026-12-06 |',
  '| T6 half | done (partial) | v6 | d6 | 2026-12-07 |',
  '| T7 odd | wip | v7 | d7 | 2026-12-08 |',
  '',
  '| Task | State |',
  '|---|---|',
  '| Later table | done |',
]

const LF = LINES.join('\n')
const CRLF = LINES.join('\r\n')

const row = (task: string, state: string, note = '') => ({
  task,
  state: state as never,
  note,
})

test('parse reads the first table, with LF and with CRLF', () => {
  const lf = parseTable(LF)
  expect(lf).toHaveLength(8)
  expect(parseTable(CRLF)).toEqual(lf)
  expect(lf[0]).toEqual(row('T0 backup', 'done'))
})

test('parse maps every state and keeps the note', () => {
  const rows = parseTable(LF)
  expect(rows.map(r => r.state)).toEqual([
    'done',
    'pending',
    'in progress',
    'question',
    'blocked',
    'dropped',
    'done',
    'other',
  ])
  expect(rows[1]?.note).toBe('stack stopped for the pause')
  expect(rows[4]?.note).toBe('live run paused, X1')
  expect(rows[5]?.note).toBe('2026-12-08: replaced by Y2 ...')
  expect(rows[6]?.note).toBe('partial')
  expect(rows[7]?.note).toBe('wip')
})

test('parse keeps the task cell word for word, marker included', () => {
  expect(parseTable(LF)[1]?.task).toBe('T1 parser 🆕')
  expect(parseTable('| Task | State |\n|---|---|\n|   spaced   task  | done |')[0]?.task).toBe(
    'spaced   task',
  )
})

test('parse skips the separator, even a spaced one', () => {
  const rows = parseTable('| Task | State |\n| --- | :---: |\n| A | done |')
  expect(rows).toEqual([row('A', 'done')])
})

test('parse stops at the first non-table line', () => {
  const rows = parseTable(LF)
  expect(rows.some(r => r.task === 'Later table')).toBe(false)
})

test('parse gives no rows without a Task and State table', () => {
  expect(parseTable('# nothing\n\n| Name | Value |\n|---|---|\n| a | b |')).toEqual([])
  expect(parseTable('')).toEqual([])
})

test('numbers: percent leaves dropped out of the base', () => {
  const sum = summarize(parseTable(LF))
  expect(sum.total).toBe(8)
  expect(sum.base).toBe(7)
  expect(sum.done).toBe(2)
  expect(sum.percent).toBe(29)
  expect(sum.counts['in progress']).toBe(1)
  expect(sum.counts.other).toBe(1)
})

test('numbers: all dropped gives 0%', () => {
  const sum = summarize([row('a', 'dropped'), row('b', 'dropped')])
  expect(sum.base).toBe(0)
  expect(sum.percent).toBe(0)
  expect(summarize([]).percent).toBe(0)
})

test('summary parts omit zero counts and flag question and blocked', () => {
  const rows = [
    ...Array.from({ length: 18 }, (_, i) => row(`d${i}`, 'done')),
    row('p1', 'in progress'),
    row('p2', 'in progress'),
    row('q', 'question'),
    row('b', 'blocked'),
    row('x', 'dropped'),
    ...Array.from({ length: 3 }, (_, i) => row(`w${i}`, 'pending')),
  ]
  const parts = summaryParts(rows, '101')
  expect(parts.map(p => p.text)).toEqual([
    '101 · 18/25 done · 72% ████████░░░',
    '2 in progress',
    '1 question',
    '1 blocked',
  ])
  expect(parts.map(p => p.isWarning)).toEqual([false, false, true, true])
  expect(summaryParts([row('a', 'done')], '')[0]?.text).toBe('1/1 done · 100% ███████████')
  expect(summaryParts([row('a', 'pending')], '101')).toHaveLength(1)
})

test('groups come in the fixed order with their rows, empty ones left out', () => {
  const groups = groupRows(parseTable(LF))
  expect(groups.map(g => g.title)).toEqual([
    'In progress',
    'Question',
    'Blocked',
    'Pending',
    'Other',
    'Done',
    'Dropped',
  ])
  expect(groups.find(g => g.title === 'Done')?.rows).toHaveLength(2)
  expect(groupRows([row('a', 'done')]).map(g => g.title)).toEqual(['Done'])
})

const ITEMS = parseItems([
  '101 - Sample Item (Phase A)',
  '102 - other-item',
  'items-resolved',
  '12 - short',
  'README.md',
])

test('items come from folders named NNN - Name only', () => {
  expect(ITEMS.map(i => i.id)).toEqual(['101', '102'])
  expect(ITEMS[0]).toEqual({
    id: '101',
    name: 'Sample Item (Phase A)',
    folder: '101 - Sample Item (Phase A)',
  })
})

test('a title gives the item when it starts with NNN and a dash or a space', () => {
  expect(idFromTitle('101 - Sample Item (Phase A)')).toBe('101')
  expect(idFromTitle('101 something')).toBe('101')
  expect(idFromTitle('T12 - docs - TERMINADO')).toBeUndefined()
  expect(idFromTitle('1101 - big')).toBeUndefined()
  expect(idFromTitle('101')).toBeUndefined()
})

test('a prompt names an item by id or by name', () => {
  expect(idFromPrompt('retomá 101', ITEMS)).toBe('101')
  expect(idFromPrompt('1101', ITEMS)).toBeUndefined()
  expect(idFromPrompt('1011', ITEMS)).toBeUndefined()
  expect(idFromPrompt('work on OTHER-ITEM today', ITEMS)).toBe('102')
  expect(idFromPrompt('sample item (phase a) status', ITEMS)).toBe('101')
  expect(idFromPrompt('id 999', ITEMS)).toBeUndefined()
})

test('pin beats title beats prompt, and a missing folder falls through', () => {
  const by = { pin: '102', title: '101 - x', named: '101' }
  expect(pickItem(ITEMS, by)?.id).toBe('102')
  expect(pickItem(ITEMS, { ...by, pin: undefined })?.id).toBe('101')
  expect(pickItem(ITEMS, { title: 'T12 - docs', named: '102' })?.id).toBe('102')
  expect(pickItem(ITEMS, { pin: '999', title: '101 - x' })?.id).toBe('101')
  expect(pickItem(ITEMS, { title: 'T12 - docs', named: null })).toBeUndefined()
})

const MIXED = [
  ...Array.from({ length: 18 }, (_, i) => row(`d${i}`, 'done')),
  row('p1', 'in progress'),
  row('p2', 'in progress'),
  row('q', 'question'),
  row('b', 'blocked'),
  row('x', 'dropped'),
  ...Array.from({ length: 3 }, (_, i) => row(`w${i}`, 'pending')),
]

test('compact parts hold the whole summary when the room allows', () => {
  const parts = compactParts(MIXED, '101', 63)
  expect(parts?.map(p => p.text)).toEqual([
    '101 · 18/25 · 72% ▰▰▰▱',
    '2 in progress',
    '1 question',
    '1 blocked',
  ])
  expect(parts?.map(p => p.isWarning)).toEqual([false, false, true, true])
})

test('compact parts drop counts from the end, then the bar, then give up', () => {
  expect(compactParts(MIXED, '101', 62)?.map(p => p.text)).toHaveLength(3)
  expect(compactParts(MIXED, '101', 50)?.map(p => p.text)).toEqual([
    '101 · 18/25 · 72% ▰▰▰▱',
    '2 in progress',
  ])
  expect(compactParts(MIXED, '101', 22)?.map(p => p.text)).toEqual(['101 · 18/25 · 72% ▰▰▰▱'])
  expect(compactParts(MIXED, '101', 21)?.map(p => p.text)).toEqual(['101 · 72%'])
  expect(compactParts(MIXED, '101', 8)).toBeNull()
  expect(compactParts(MIXED, '101', 0)).toBeNull()
})

test('with no table the summary is 0/0, under the id when there is one', () => {
  expect(summaryParts(null, '').map(x => x.text)).toEqual(['0/0'])
  expect(summaryParts(null, '102').map(x => x.text)).toEqual(['102 · 0/0'])
  expect(compactParts(null, '102', 9)?.map(x => x.text)).toEqual(['102 · 0/0'])
  expect(compactParts(null, '', 3)?.map(x => x.text)).toEqual(['0/0'])
  expect(compactParts(null, '102', 8)).toBeNull()
})

test('cells split on any pipe, with or without spaces around it', () => {
  const rows = (text: string) => parseTable(`| Task | State |\n|---|---|\n${text}`)
  expect(rows('|A|done|')).toEqual([row('A', 'done')])
  expect(rows('| | done |')).toEqual([row('', 'done')])
  expect(rows('| T | pending | |')).toEqual([row('T', 'pending')])
  expect(rows('| T | pending | v | d | u |')).toEqual([row('T', 'pending')])
})

test('an escaped pipe stays inside its cell', () => {
  const slash = String.fromCharCode(92)
  const [first] = parseTable(`| Task | State |\n|---|---|\n| a ${slash}| b | pending |`)
  expect(first?.task).toBe(`a ${slash}| b`)
  expect(first?.state).toBe('pending')
})

test('with two items named, the one named first wins in either order', () => {
  expect(idFromPrompt('compare 102 with 101', ITEMS)).toBe('102')
  expect(idFromPrompt('compare 101 with 102', ITEMS)).toBe('101')
  expect(idFromPrompt('other-item then 101', ITEMS)).toBe('102')
  expect(idFromPrompt('101 then other-item', ITEMS)).toBe('101')
})
