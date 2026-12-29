import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CORRECTION_WORD, GENERAL_LINE, gapLine, isCorrection, openCorrections, stripLeadingBlocks } from './corrections.mjs';

const at = (minute, second = 0) => Date.UTC(2000, 0, 1, 12, minute, second);
const said = (position, content, { minute = position, queued = false } = {}) => ({ at: position, queued, content, time: at(minute) });
const output = (position, content) => ({ at: position, content });
const RECORDED = 'recorded owner-correction';
const open = (messages, results = []) => openCorrections(messages, results).map((c) => c.at);

test('the word is followed by a mark or ends its line', () => {
  assert.equal(CORRECTION_WORD, 'corrección');
  for (const mark of [':', ',', '.', ';', '!', '-', '–', '—']) assert.equal(isCorrection(`corrección${mark} x`), true, mark);
  for (const text of ['corrección', 'Corrección \nx', 'corrección\r\nx', 'CORRECCION  :x', 'Corrección - la tabla']) assert.equal(isCorrection(text), true, text);
  for (const text of ['Corrección de la tabla', 'correcciones: x', 'corrección? x', 'la corrección: x', 'corrección\tde', 'correction: x', '']) assert.equal(isCorrection(text), false, text);
});

test('leading blocks are skipped whole, and only closed ones', () => {
  const reminder = '<system-reminder>\ncorrección: inside\n</system-reminder>';
  const pasted = '<pasted_content id="a0c6">\ncorrección: inside\n</pasted_content id="a0c6">';
  assert.equal(stripLeadingBlocks(`${reminder}\n\n${pasted}\n  text <system-reminder>x</system-reminder>`), 'text <system-reminder>x</system-reminder>');
  assert.equal(stripLeadingBlocks(`${pasted}${reminder}${pasted}`), '');
  for (const kept of ['<system-reminder>\nx', '<pasted_content id="a">\nx\n</pasted_content id="b">', '<pasted_content>\nx\n</pasted_content>', '<other>x</other>']) assert.equal(stripLeadingBlocks(kept), kept);
});

test('the text blocks of a message are joined before the leading blocks are skipped', () => {
  const blocks = [{ type: 'text', text: '<system-reminder>\nx\n</system-reminder>' }, { type: 'image' }, { type: 'text', text: 'corrección: y' }];
  assert.deepEqual(open([said(1, blocks)]), [1]);
  for (const content of [undefined, null, 7, [null, { type: 'text' }]]) assert.deepEqual(open([said(1, content)]), []);
});

test('the same text in both places counts once, and only there, less than two minutes apart', () => {
  const x = 'corrección: x';
  const pair = (seconds) => [said(1, x), { ...said(2, x, { queued: true }), time: at(1) + seconds * 1000 }];
  assert.deepEqual(open(pair(119)), [1]);
  assert.deepEqual(open(pair(-119)), [1]);
  assert.deepEqual(open(pair(120)), [1, 2]);
  assert.deepEqual(open([said(1, x), said(2, x, { minute: 1 })]), [1, 2]);
  assert.deepEqual(open([said(1, x), said(2, `${x}y`, { queued: true, minute: 1 })]), [1, 2]);
  // One entry of the other place stands for one message only.
  assert.deepEqual(open([said(1, x), said(2, x, { queued: true, minute: 1 }), said(3, x, { queued: true, minute: 1 })]), [1, 3]);
});

test('each recorded line answers the oldest open correction made before its call', () => {
  const three = [said(2, 'corrección: a'), said(4, 'corrección: b'), said(8, 'corrección: c')];
  assert.deepEqual(open(three, []), [2, 4, 8]);
  assert.deepEqual(open(three, [output(1, RECORDED), output(3, 'ok')]), [2, 4, 8]);
  assert.deepEqual(open(three, [output(5, `${RECORDED}\r\n`)]), [4, 8]);
  assert.deepEqual(open(three, [output(9, [{ type: 'text', text: `a\n${RECORDED}\n${RECORDED}` }])]), [8]);
  // The order of the calls decides, not the order their results came in.
  assert.deepEqual(open(three, [output(9, RECORDED), output(3, RECORDED)]), [8]);
  for (const text of [`12:${RECORDED}`, `${RECORDED} rows`, ` x ${RECORDED}`, 'recorded correction']) assert.deepEqual(open(three, [output(9, text)]), [2, 4, 8], text);
});

test('the gap line holds the local time and the command, and no command for an unsafe name', () => {
  const time = at(5);
  const d = new Date(time);
  const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const line = `task-close-check: owner correction of ${clock} not recorded: `;
  assert.equal(gapLine({ time }, { tool: '/k/metrics.mjs', item: '/i/001 - A' }), `${line}run node '/k/metrics.mjs' record '/i/001 - A' owner-correction task='<id>' 'note=<what was wrong and what is right>'`);
  assert.equal(gapLine({ time }, { tool: '/k/metrics.mjs', item: null }), `${line}run node '/k/metrics.mjs' record '<item folder>' owner-correction task='<id>' 'note=<what was wrong and what is right>'`);
  assert.equal(gapLine({ time }, { tool: '/k/metrics.mjs', item: '/i/a$b' }), `${line}no command is printed, first fix the folder name in '/i/a\\x24b', which holds a character a shell reads`);
  assert.match(gapLine({ time: NaN }, { tool: '/k/m.mjs', item: null }), /correction of \?\?:\?\? not recorded/);
  assert.equal(GENERAL_LINE, "Use task='general' when it belongs to no task.");
});
