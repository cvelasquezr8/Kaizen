import { cartOf, lineOf } from '../shop.js';
import { reserve } from '../stock.js';

export function changeQuantity(shop, customer, plant, quantity, now) {
  const line = lineOf(cartOf(shop, customer, now), plant);
  reserve(shop, plant, quantity - line.quantity);
  line.quantity = quantity;
}
