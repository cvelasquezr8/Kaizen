// The fields of a submitted booking form, ready to store.
export function readBookingForm(fields) {
  return {
    guest: fields.guest?.trim(),
    arrival: fields.arrival?.trim(),
    nights: Number(fields.nights),
    note: fields.note?.trim(),
  };
}
