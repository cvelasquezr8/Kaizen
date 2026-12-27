export function reserve(shop, plant, quantity) {
  shop.stock[plant].reserved += quantity;
}

export function release(shop, plant, quantity) {
  shop.stock[plant].reserved -= quantity;
}

// Plants that left the shop are neither on the shelf nor reserved.
export function ship(shop, plant, quantity) {
  shop.stock[plant].onShelf -= quantity;
  release(shop, plant, quantity);
}

export const available = (shop, plant) => Math.max(0, shop.stock[plant].onShelf - shop.stock[plant].reserved);
