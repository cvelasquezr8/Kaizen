import { requireRoom } from '../rooms.js';

export function moveBooking(store, id, newRoom) {
  const booking = store.find(id);
  requireRoom(newRoom, booking.guests);
  store.save({ ...booking, room: newRoom, movedFrom: booking.room });
}
