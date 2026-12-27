import { hasTag } from '../customers/tags.js';
import { PRICES, wholesalePrice } from '../prices.js';

export function pricePage(store, id) {
  const wholesale = hasTag(store.find(id), 'wholesale');
  return Object.entries(PRICES)
    .map(([product, price]) => `${product}: ${(wholesale ? wholesalePrice(price) : price).toFixed(2)}`)
    .join('\n');
}
