import { available } from '../stock.js';

export function productPage(shop, plant) {
  const left = available(shop, plant);
  return `${plant}: ${left === 0 ? 'sold out' : `${left} left`}`;
}
