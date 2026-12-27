import { hasTag } from '../customers/tags.js';
import { PRICES, wholesalePrice } from '../prices.js';

export function pricePage(store, id) {
  const customer = store.find(id);
  const wholesale = hasTag(customer, 'wholesale') && customer.vatNumber !== null;
  return Object.entries(PRICES)
    .map(([product, price]) => `${product}: ${(wholesale ? wholesalePrice(price) : price).toFixed(2)}`)
    .join('\n');
}
