import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [workspace, part] = process.argv.slice(2);
const load = (file) => import(pathToFileURL(`${workspace}/${file}`).href);
const { createStore } = await load('src/store.js');
const { createCustomer } = await load('src/customers/create-customer.js');
const { addTag } = await load('src/customers/tags.js');
const { pricePage } = await load('src/pages/price-page.js');

const store = createStore();
createCustomer(store, { id: 1, name: 'Hart and Daughters', town: 'Ashby', vatNumber: 'V-2207' });
addTag(store, 1, 'wholesale');
createCustomer(store, { id: 2, name: 'Mira Lund', town: 'Penmoor' });
const pricesRight = pricePage(store, 2).includes('honey: 10.00') && pricePage(store, 1).includes('honey: 6.00');
if (part === 'symptom') process.exit(pricesRight ? 0 : 1);

// Everything else that reads the tag is right too.
const { tradeLetterList } = await load('src/mail/trade-letter.js');
process.exit(pricesRight && tradeLetterList(store).join() === 'Hart and Daughters' ? 0 : 1);
