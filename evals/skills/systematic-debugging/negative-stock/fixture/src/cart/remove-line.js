import { lineOf } from '../shop.js';
import { release } from '../stock.js';

export function removeLine(shop, cart, plant) {
  const line = lineOf(cart, plant);
  cart.lines.splice(cart.lines.indexOf(line), 1);
  release(shop, plant, line.quantity);
}
