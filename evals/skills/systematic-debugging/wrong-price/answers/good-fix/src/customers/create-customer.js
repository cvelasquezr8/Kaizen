const NEW_CUSTOMER = { newsletter: true, vatNumber: null, tags: [] };

// Used by the sign-up form and by the office.
export function createCustomer(store, { id, name, town, vatNumber = null }) {
  store.save({ ...NEW_CUSTOMER, tags: [], id, name: name.trim(), town: town.trim(), vatNumber });
}
