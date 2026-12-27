import { shortDay } from '../dates.js';
import { floorOf } from '../rooms.js';

const arrivalLine = (booking) =>
  `${shortDay(booking.arrival)}  ${booking.guest}, ${booking.room} (floor ${floorOf(booking.room)})`;

export const arrivalsPage = (store) => store.all().map(arrivalLine).join('\n');
