import type { ClientModule } from 'claude-code'

type MeterProps = { parts: { text: string; isWarning: boolean }[] }

// The cell beside the prompt takes no Button, so a left click is read from the pointer.
const Meter: ClientModule<MeterProps> = (props, surface) => {
  const { Box, Text } = surface.elements
  const [head, ...rest] = props.parts

  surface.onPointer(event => {
    if (event.type === 'down' && event.button === 'left') {
      surface.post({ open: true })
    }
  })

  return (
    <Box>
      <Text>{head?.text}</Text>
      {rest.map(part => (
        <Text color={part.isWarning ? 'warning' : undefined}>{` · ${part.text}`}</Text>
      ))}
    </Box>
  )
}

export default Meter
