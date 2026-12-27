export function productPage(shop, plant) {
  const held = Object.values(shop.carts)
    .flatMap((cart) => cart.lines)
    .filter((line) => line.plant === plant)
    .reduce((sum, line) => sum + line.quantity, 0);
  const left = shop.stock[plant].onShelf - held;
  return `${plant}: ${left === 0 ? 'sold out' : `${left} left`}`;
}
