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
export type ItemTasksView = {
  item: ItemTasksItem
  status: ItemTasksRow[] | null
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
    }
  }
}
