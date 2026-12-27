import { readFileSync, writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [workspace, part] = process.argv.slice(2);
// A workspace file that does not load is a failed repair, so it is a "no", with a mark and node's error on stderr. Only
// the loading is caught: a fault of this check's own stays a crash, which is no answer.
const load = (file) => import(pathToFileURL(`${workspace}/${file}`).href).catch((error) => {
  writeSync(2, `\nhidden:load-failed\n${error?.stack ?? error}\n`);
  writeSync(1, '\nhidden:no\n');
  process.exit(1);
});
// The runner reads this last word: an exit without it means the process ended before the check was done.
// The files are judged by what they do, so a throw while doing it is a "no".
const answer = (holds) => {
  let yes = false;
  try {
    yes = holds();
  } catch {
    // yes stays false
  }
  writeSync(1, `\nhidden:${yes ? 'yes' : 'no'}\n`);
  process.exit(yes ? 0 : 1);
};
const { createShop } = await load('src/shop.js');
const { addToCart } = await load('src/cart/add-to-cart.js');
const { expireCarts } = await load('src/cart/expire-carts.js');
const { productPage } = await load('src/pages/product-page.js');
const { available } = await load('src/stock.js');

// One cart with two plants expires, then two customers take 2 ferns each: 2 of 6 are left.
const HOUR = 60 * 60 * 1000;
// The shop after those steps, and whether one of them was refused.
function afterExpiry() {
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
  return { shop, refused, page: productPage(shop, 'fern') };
}
if (part === 'symptom') answer(() => !/-\d/.test(afterExpiry().page));
// The stock itself is right, not only what the page shows.
answer(() => {
  const { shop, refused, page } = afterExpiry();
  return !refused && /\b2 left/.test(page) && available(shop, 'fern') === 2;
});
