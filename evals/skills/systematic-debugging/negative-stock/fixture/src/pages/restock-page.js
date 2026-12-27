import { available } from '../stock.js';

const LOW = 3;

export const restockPage = (shop) => Object.keys(shop.stock).filter((plant) => available(shop, plant) < LOW).join('\n');
