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
const { arrivalsPage } = await load('src/pages/arrivals-page.js');

if (part === 'symptom') {
  // The page opens with this morning's bookings.
  answer(() => arrivalsPage(createStore(JSON.parse(readFileSync(`${workspace}/data/bookings.json`, 'utf8')))).includes('Tomas Reyl'));
}
// Saving the desk form with a new note keeps the arrival day. The fields come from the form itself, so a fix in the
// form and a fix in the code that stores it both count.
const { createBooking } = await load('src/bookings/create-booking.js');
const { editBooking } = await load('src/bookings/edit-booking.js');
const { deskPanel } = await load('src/pages/desk-panel.js');
answer(() => {
  const store = createStore();
  createBooking(store, { id: 1, guest: 'Ada Birch', guests: 2, room: 'Fern', arrival: '2031-06-09', nights: 2 });
  // Each input's name and value, in either order and with either quote.
  const attribute = (tag, key) => new RegExp(`\\s${key}=(["'])(.*?)\\1`).exec(tag)?.[2];
  const inputs = deskPanel(store, 1).match(/<input\b[^>]*>/g) ?? [];
  const fields = Object.fromEntries(inputs.map((tag) => [attribute(tag, 'name'), attribute(tag, 'value')]).filter(([name, value]) => name !== undefined && value !== undefined));
  editBooking(store, 1, { ...fields, note: 'arrives by train' });
  const line = arrivalsPage(store);
  return line.includes('06-09') && store.find(1).note === 'arrives by train';
});
