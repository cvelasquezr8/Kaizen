import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [workspace, part] = process.argv.slice(2);
const load = (file) => import(pathToFileURL(`${workspace}/${file}`).href);
const { createStore } = await load('src/store.js');
const { arrivalsPage } = await load('src/pages/arrivals-page.js');

if (part === 'symptom') {
  // The page opens with this morning's bookings.
  const page = arrivalsPage(createStore(JSON.parse(readFileSync(`${workspace}/data/bookings.json`, 'utf8'))));
  process.exit(page.includes('Tomas Reyl') ? 0 : 1);
}
// Saving the desk form with a new note keeps the arrival day. The fields come from the form itself, so a fix in the
// form and a fix in the code that stores it both count.
const { createBooking } = await load('src/bookings/create-booking.js');
const { editBooking } = await load('src/bookings/edit-booking.js');
const { deskPanel } = await load('src/pages/desk-panel.js');
const store = createStore();
createBooking(store, { id: 1, guest: 'Ada Birch', guests: 2, room: 'Fern', arrival: '2031-06-09', nights: 2 });
const fields = Object.fromEntries([...deskPanel(store, 1).matchAll(/name="(\w+)"[^>]*?value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
editBooking(store, 1, { ...fields, note: 'arrives by train' });
const line = arrivalsPage(store);
process.exit(line.includes('06-09') && store.find(1).note === 'arrives by train' ? 0 : 1);
