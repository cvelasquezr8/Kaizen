export type ItemTasksState =
  | 'done'
  | 'pending'
  | 'in progress'
  | 'question'
  | 'blocked'
  | 'dropped'
  | 'other'

export type ItemTasksRow = {
  task: string
  state: ItemTasksState
  note: string
}

export type ItemTasksItem = { id: string; name: string; folder: string }

// A table is null when its file is missing, [] when it holds no task table.
// strays: task rows of STATUS.md that sit outside its main table.
export type ItemTasksView = {
  item: ItemTasksItem
  status: ItemTasksRow[] | null
  strays: number
  audit: ItemTasksRow[] | null
}

declare module 'claude-code' {
  interface PluginState {
    'item-tasks': {
      // What the band and the pane draw: refreshed from disk, never from a render.
      view: Shaped<ItemTasksView | null>
      // The item id the last prompt that named one pointed at.
      namedId: string | null
      // False while no items root is saved or set.
      hasRoot: boolean
      // The session cost in dollars and when the prompt cache expires, in clock milliseconds; null when unknown or cold.
      usage: Shaped<{ usd: number | null; expiresAt: number | null }>
      // The clock as the countdown last read it: written once a second while the cache is warm.
      clockNow: number
      // The totals of the last test run a shell tool finished; null before any.
      tests: Shaped<{ passed: number; failed: number } | null>
      // The machine's memory in kB and processor load in percent (null without a recent earlier sample); null off
      // Windows or when the reading failed, which includes `node` missing from the PATH.
      host: Shaped<{ totalKb: number; freeKb: number; cpu: number | null } | null>
      // What the table pane shows off the terminal: the tab, the page from 0 and the search text, and the item they
      // were last used with (null before any): another item starts over.
      table: Shaped<{ item: string | null; tab: number; page: number; query: string }>
    }
  }
}
