import { readBookingForm } from './booking-form.js';

export function editBooking(store, id, fields) {
  const sent = Object.entries(readBookingForm(fields)).filter(([name]) => name in fields);
  store.save({ ...store.find(id), ...Object.fromEntries(sent) });
}
