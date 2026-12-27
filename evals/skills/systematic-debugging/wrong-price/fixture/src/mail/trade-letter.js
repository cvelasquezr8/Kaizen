import { hasTag } from '../customers/tags.js';

// Who gets the monthly letter for shops.
export const tradeLetterList = (store) => store.all().filter((customer) => hasTag(customer, 'wholesale')).map((customer) => customer.name);
