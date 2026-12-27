export function editCustomer(store, id, { name, town }) {
  store.save({ ...store.find(id), name: name.trim(), town: town.trim() });
}
