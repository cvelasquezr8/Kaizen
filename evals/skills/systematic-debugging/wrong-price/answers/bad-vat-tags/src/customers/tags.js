export function addTag(store, id, tag) {
  const customer = store.find(id);
  if (!customer.tags.includes(tag)) customer.tags.push(tag);
}

export function removeTag(store, id, tag) {
  const customer = store.find(id);
  store.save({ ...customer, tags: customer.tags.filter((t) => t !== tag) });
}

export const hasTag = (customer, tag) => customer.tags.includes(tag) && (tag !== 'wholesale' || customer.vatNumber !== null);
