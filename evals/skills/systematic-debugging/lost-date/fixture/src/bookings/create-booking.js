import { isDay } from '../dates.js';
import { requireRoom } from '../rooms.js';

// Bookings taken by phone or at the desk.
export function createBooking(store, { id, guest, guests, room, arrival, nights, source = 'phone' }) {
  requireRoom(room, guests);
  if (!isDay(arrival)) throw new Error('arrival must be a day');
  store.save({ id, guest, guests, room, arrival, nights, source });
}
