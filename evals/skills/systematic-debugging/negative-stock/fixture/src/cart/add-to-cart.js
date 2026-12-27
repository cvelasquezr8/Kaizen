import { cartOf, lineOf } from '../shop.js';
import { reserve } from '../stock.js';

export function addToCart(shop, customer, plant, quantity, now) {
  const cart = cartOf(shop, customer, now);
  const line = lineOf(cart, plant);
  if (line) line.quantity += quantity;
  else cart.lines.push({ plant, quantity });
  reserve(shop, plant, quantity);
}
