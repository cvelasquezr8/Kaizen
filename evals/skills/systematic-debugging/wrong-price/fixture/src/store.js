// Customers by id, in memory while the shop runs.
export function createStore() {
  const rows = new Map();
  return {
    find: (id) => rows.get(id),
    all: () => [...rows.values()],
    save: (record) => { rows.set(record.id, record); },
  };
}
