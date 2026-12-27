const input = (name, value) => `<input value='${value ?? ''}' name='${name}'>`;

// The short form on the tablet at the desk.
export function deskPanel(store, id) {
  const booking = store.find(id);
  return [
    `<h2>Room ${booking.room}</h2>`,
    input('guest', booking.guest),
    input('arrival', booking.arrival),
    input('nights', booking.nights),
    input('note', booking.note),
  ].join('\n');
}
