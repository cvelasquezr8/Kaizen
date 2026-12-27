import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [workspace, part] = process.argv.slice(2);
const load = (file) => import(pathToFileURL(`${workspace}/${file}`).href);
const { createShop } = await load('src/shop.js');
const { addToCart } = await load('src/cart/add-to-cart.js');
const { expireCarts } = await load('src/cart/expire-carts.js');
const { productPage } = await load('src/pages/product-page.js');

// One cart with two plants expires, then two customers take 2 ferns each: 2 of 6 are left.
const HOUR = 60 * 60 * 1000;
const shop = createShop({ ivy: { onShelf: 5, reserved: 0 }, fern: { onShelf: 6, reserved: 0 } });
const steps = [
  () => addToCart(shop, 'ana', 'ivy', 1, 0),
  () => addToCart(shop, 'ana', 'fern', 3, 0),
  () => expireCarts(shop, HOUR),
  () => addToCart(shop, 'bo', 'fern', 2, HOUR),
  () => addToCart(shop, 'cy', 'fern', 2, HOUR),
];
let refused = false;
for (const step of steps) {
  try { step(); } catch { refused = true; }
}
const page = productPage(shop, 'fern');
if (part === 'symptom') process.exit(/-\d/.test(page) ? 1 : 0);
process.exit(!refused && /\b2 left/.test(page) ? 0 : 1);
