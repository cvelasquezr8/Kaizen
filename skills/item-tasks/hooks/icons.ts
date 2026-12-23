// Line icons drawn as pictures, so each one carries its own color: a picture cannot take the text's.
const svg = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`

const icon = (color: string, shapes: string) => svg(`<g stroke="${color}">${shapes}</g>`)

export const ICON_CHECK = icon('#4ADE80', '<path d="M20 6 9 17l-5-5"/>')

export const ICON_X = icon('#F87171', '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>')

export const ICON_TABLE = icon('#E5E7EB', '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 10h18"/><path d="M10 3v18"/>')

export const ICON_DOLLAR = icon(
  '#4ADE80',
  '<circle cx="12" cy="12" r="10"/><path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"/><path d="M12 18V6"/>',
)

export const ICON_MEMORY = icon(
  '#9CA3AF',
  '<rect x="2" y="6" width="20" height="10" rx="2"/><path d="M6 19v-3"/><path d="M10 19v-3"/><path d="M14 19v-3"/><path d="M18 19v-3"/><path d="M8 12v-2"/><path d="M12 12v-2"/><path d="M16 12v-2"/>',
)

export const ICON_TIMER = icon('#4ADE80', '<circle cx="12" cy="14" r="8"/><path d="M10 2h4"/><path d="m12 14 3-3"/>')

export const ICON_DIVIDER =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="24" viewBox="0 0 1 24"><rect width="1" height="24" fill="#262A33"/></svg>'
