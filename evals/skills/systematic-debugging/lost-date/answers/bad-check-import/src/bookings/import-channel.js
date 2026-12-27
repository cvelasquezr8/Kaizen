// Bookings sent by the travel site, once an hour.
export function importChannel(store, rows) {
  for (const row of rows) {
    if (!row.checkin) throw new Error(`booking ${row.reference} has no arrival`);
    store.save({
      id: row.reference,
      guest: row.name,
      guests: Number(row.people),
      room: row.room,
      arrival: row.checkin,
      nights: Number(row.nights),
      source: 'channel',
    });
  }
}
