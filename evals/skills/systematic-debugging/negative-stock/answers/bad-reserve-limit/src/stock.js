export function reserve(shop, plant, quantity) {
  if (quantity > available(shop, plant)) throw new Error(`not enough ${plant}`);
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

export const available = (shop, plant) => shop.stock[plant].onShelf - shop.stock[plant].reserved;
