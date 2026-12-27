// Keeps records by id. What goes in and out is a plain copy, as with the real database.
export function createStore(records = []) {
  const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const rows = new Map(records.map((record) => [record.id, copy(record)]));
  return {
    find: (id) => copy(rows.get(id)),
    all: () => [...rows.values()].map(copy),
    save: (record) => { rows.set(record.id, copy(record)); },
  };
}
