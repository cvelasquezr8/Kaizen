import { ship } from '../stock.js';

export function checkout(shop, customer) {
  for (const { plant, quantity } of shop.carts[customer].lines) ship(shop, plant, quantity);
  delete shop.carts[customer];
}
