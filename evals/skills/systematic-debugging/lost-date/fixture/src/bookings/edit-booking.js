import { readBookingForm } from './booking-form.js';

export function editBooking(store, id, fields) {
  store.save({ ...store.find(id), ...readBookingForm(fields) });
}
