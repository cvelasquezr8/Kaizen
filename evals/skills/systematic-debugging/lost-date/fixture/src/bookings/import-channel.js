// Bookings sent by the travel site, once an hour.
export function importChannel(store, rows) {
  for (const row of rows) {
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
