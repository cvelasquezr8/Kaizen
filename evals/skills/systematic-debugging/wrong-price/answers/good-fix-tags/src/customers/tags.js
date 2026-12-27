export function addTag(store, id, tag) {
  const customer = store.find(id);
  if (!customer.tags.includes(tag)) store.save({ ...customer, tags: [...customer.tags, tag] });
}

export function removeTag(store, id, tag) {
  const customer = store.find(id);
  store.save({ ...customer, tags: customer.tags.filter((t) => t !== tag) });
}

export const hasTag = (customer, tag) => customer.tags.includes(tag);
