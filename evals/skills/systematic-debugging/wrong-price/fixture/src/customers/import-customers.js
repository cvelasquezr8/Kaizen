// The yearly list of the trade fair. Everyone on it is a shop.
export function importCustomers(store, rows) {
  for (const row of rows) {
    store.save({ id: row.id, name: row.name, town: row.town, newsletter: false, vatNumber: row.vat || null, tags: ['wholesale', 'fair'] });
  }
}
