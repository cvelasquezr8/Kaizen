import type { ClientModule } from 'claude-code'

type CardRow = { state: string; label: string }
type CardProps = { rows: CardRow[]; height: number }
type CardState = { tab: number; offset: number }

// Each tab names the row states it shows; an empty list shows them all.
const TABS: [string, string[]][] = [
  ['All', []],
  ['In progress', ['In progress']],
  ['Pending', ['Question', 'Blocked', 'Pending', 'Other']],
  ['Done', ['Done']],
  ['Dropped', ['Dropped']],
]
const GAP = 2
const STATE_WIDTH = 12

// The floating card's body: tabs on the first row, a page of tasks, then the footer.
// The cell it floats from draws only Box and Text, so clicks are matched by position.
const card: ClientModule<CardProps, CardState> = (props, surface) => {
  const { Box, Text } = surface.elements
  const { tab, offset } = surface.state ?? { tab: 0, offset: 0 }
  const rowsOf = (index: number) => {
    const states = TABS[index]?.[1] ?? []

    return props.rows.filter(row => states.length === 0 || states.includes(row.state))
  }
  const rows = rowsOf(tab)
  // The tabs row and the footer take two of the rows the card was given.
  const page = Math.max(props.height - 2, 1)
  const top = Math.max(0, Math.min(offset, rows.length - page))
  const labels = TABS.map(([name], index) => `${name} ${rowsOf(index).length}`)
  const starts = labels.map((_, index) => labels.slice(0, index).reduce((at, label) => at + label.length + GAP, 0))
  const go = (nextTab: number, nextOffset: number) =>
    surface.setState({
      tab: nextTab,
      offset: Math.max(0, Math.min(nextOffset, rowsOf(nextTab).length - page)),
    })
  const turn = (step: number) => go((tab + step + TABS.length) % TABS.length, 0)

  surface.onPointer(event => {
    if (event.type !== 'down' || (event.button !== undefined && event.button !== 'left')) {
      return
    }

    if (event.y === 0) {
      const index = starts.findIndex((at, one) => event.x >= at && event.x < at + (labels[one]?.length ?? 0))

      if (index >= 0) {
        go(index, 0)
      }
    } else if (event.y === props.height - 1) {
      if (event.x === 0) {
        go(tab, top - page)
      } else if (event.x === 2) {
        go(tab, top + page)
      }
    }
  })

  surface.onKey(event => {
    const moves: Record<string, () => void> = {
      up: () => go(tab, top - 1),
      down: () => go(tab, top + 1),
      pageup: () => go(tab, top - page),
      pagedown: () => go(tab, top + page),
      home: () => go(tab, 0),
      end: () => go(tab, rows.length),
      left: () => turn(-1),
      right: () => turn(1),
      tab: () => turn(event.shift ? -1 : 1),
    }

    moves[event.key]?.()
  })

  const shown = rows.slice(top, top + page)
  const blanks = Array.from({ length: page - Math.max(shown.length, 1) }, () => ' ')

  return (
    <Box flexDirection="column">
      <Box gap={GAP}>
        {/* Labels keep their width and never wrap, so the hit zones stay on row 0. */}
        {labels.map((label, index) => (
          <Box flexShrink={0}>
            <Text inverse={index === tab} dimColor={index !== tab} wrap="truncate-end">
              {label}
            </Text>
          </Box>
        ))}
      </Box>
      {shown.length === 0 ? <Text dimColor>No tasks</Text> : null}
      {shown.map(row => (
        <Box gap={1}>
          <Box width={STATE_WIDTH} flexShrink={0}>
            <Text dimColor>{row.state}</Text>
          </Box>
          <Text wrap="truncate-end">{row.label}</Text>
        </Box>
      ))}
      {blanks.map(blank => (
        <Text>{blank}</Text>
      ))}
      <Box gap={1}>
        <Text dimColor={top === 0}>▲</Text>
        <Text dimColor={top + page >= rows.length}>▼</Text>
        <Text dimColor>
          {rows.length === 0 ? '0 of 0' : `${top + 1}–${Math.min(top + page, rows.length)} of ${rows.length}`}
        </Text>
      </Box>
    </Box>
  )
}

export default card
