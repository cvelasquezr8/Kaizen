import { addDays } from '../dates.js';

const input = (name, value) => `<input name="${name}" value="${value ?? ''}">`;

// The full form, for the office.
export function bookingPage(store, id) {
  const booking = store.find(id);
  return [
    `<h1>${booking.guest}, until ${addDays(booking.arrival, booking.nights)}</h1>`,
    input('guest', booking.guest),
    input('arrival', booking.arrival),
    input('nights', booking.nights),
    input('note', booking.note),
  ].join('\n');
}
