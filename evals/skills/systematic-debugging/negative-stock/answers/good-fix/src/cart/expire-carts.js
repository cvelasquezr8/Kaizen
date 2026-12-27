import { removeLine } from './remove-line.js';

const HOLD_MS = 30 * 60 * 1000;

// Runs every minute: a cart nobody touched for half an hour gives its plants back.
export function expireCarts(shop, now) {
  for (const [customer, cart] of Object.entries(shop.carts)) {
    if (now - cart.touchedAt < HOLD_MS) continue;
    for (const line of [...cart.lines]) removeLine(shop, cart, line.plant);
    delete shop.carts[customer];
  }
}
