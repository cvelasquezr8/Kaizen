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
const { createStore } = await load('src/store.js');
const { createCustomer } = await load('src/customers/create-customer.js');
const { addTag } = await load('src/customers/tags.js');
const { pricePage } = await load('src/pages/price-page.js');

// A shop with the wholesale tag, a later customer without it, and whether both see their prices.
function customers() {
  const store = createStore();
  createCustomer(store, { id: 1, name: 'Hart and Daughters', town: 'Ashby', vatNumber: 'V-2207' });
  addTag(store, 1, 'wholesale');
  // A new shop without the tag: it lands on the letter when customers share one list of tags.
  createCustomer(store, { id: 3, name: 'Owen Pike', town: 'Ashby', vatNumber: 'V-3310' });
  createCustomer(store, { id: 2, name: 'Mira Lund', town: 'Penmoor' });
  return { store, pricesRight: pricePage(store, 2).includes('honey: 10.00') && pricePage(store, 1).includes('honey: 6.00') };
}
if (part === 'symptom') answer(() => customers().pricesRight);

// Everything else that reads the tag is right too.
const { tradeLetterList } = await load('src/mail/trade-letter.js');
answer(() => {
  const { store, pricesRight } = customers();
  return pricesRight && tradeLetterList(store).join() === 'Hart and Daughters';
});
