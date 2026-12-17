// Fingerprint of the instruction inventory in force: the Claude home `CLAUDE.md`, every installed file the Kaizen
// manifest lists outside `kaizen/`, and the `method/*.md` files of the Kaizen root. Only the sha256 digest leaves this
// module, over paths relative to their root and content with CRLF read as LF; no content, no absolute path.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { guardHome } from '../../hooks/lib/guard-core.mjs';

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const norm = (text) => text.replace(/\r\n/g, '\n');
// The installer writes the clone path on its `KAIZEN_ROOT=` line; it differs per machine, so it is masked.
const maskRoot = (text) => text.replace(/^KAIZEN_ROOT=.*$/gm, 'KAIZEN_ROOT=');

// Returns the 64-hex digest, or null when the inventory cannot be read or the time budget passes (never throws).
// The budget is checked between file reads: one blocking synchronous read is not interrupted.
export function instructionHash(opts) {
  try {
    const { claudeHome, kaizenRoot = process.env.KAIZEN_ROOT, budgetMs = 150, now = () => performance.now() } = opts ?? {};
    const start = now();
    const overBudget = () => now() - start > budgetMs;
    const home = claudeHome ?? path.dirname(guardHome());
    if (!kaizenRoot) return null;
    const manifest = JSON.parse(fs.readFileSync(path.join(home, 'kaizen', 'manifest.json'), 'utf8'));
    const files = manifest?.files;
    if (!files || typeof files !== 'object' || Array.isArray(files)) return null;
    const members = [['CLAUDE.md', path.join(home, 'CLAUDE.md'), maskRoot]];
    for (const key of Object.keys(files)) if (!key.startsWith('kaizen/')) members.push([key, path.join(home, key), (s) => s]);
    for (const e of fs.readdirSync(path.join(kaizenRoot, 'method'), { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.md')) members.push([`method/${e.name}`, path.join(kaizenRoot, 'method', e.name), (s) => s]);
    }
    const lines = [];
    for (const [label, file, mask] of members) {
      if (overBudget()) return null;
      let digest = 'missing';
      try { digest = sha(mask(norm(fs.readFileSync(file, 'utf8')))); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      lines.push([label, `${label}\t${digest}\n`]);
    }
    if (overBudget()) return null;
    return sha(lines.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, l]) => l).join(''));
  } catch {
    return null;
  }
}
