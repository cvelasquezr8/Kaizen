// The shop state: stock per plant and the open carts.
export function createShop(stock, carts = {}) {
  return structuredClone({ stock, carts });
}

export function cartOf(shop, customer, now) {
  const cart = shop.carts[customer] ??= { lines: [], touchedAt: now };
  cart.touchedAt = now;
  return cart;
}

export const lineOf = (cart, plant) => cart.lines.find((line) => line.plant === plant);
