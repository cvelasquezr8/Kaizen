import { expect, test } from 'claude-code/testing'

import * as icons from './icons'

test('every icon is a self-contained SVG with its color baked in', () => {
  const all = Object.entries(icons)

  expect(all.map(([name]) => name).sort()).toEqual([
    'ICON_CHECK',
    'ICON_DIVIDER',
    'ICON_DOLLAR',
    'ICON_MEMORY',
    'ICON_TABLE',
    'ICON_TIMER',
    'ICON_X',
  ])

  for (const [, source] of all) {
    expect(source.startsWith('<svg')).toBe(true)
    expect(source.endsWith('</svg>')).toBe(true)
    expect(source).toMatch(/#[0-9A-F]{6}/)
    expect(/currentColor|<script|\son[a-z]+\s*=/i.test(source)).toBe(false)
  }
})
