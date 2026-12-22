// Read-only validator for the Kaizen skills (step 6a). No dependencies.
// KAIZEN_ROOT overrides the repo root (default: the parent of this folder; used for mutation tests on a copy).
// Usage: node checks/check-skills.mjs [folder ...]   (no argument = the built-in list, the vendored skills in the catalog and every folder under skills/ that holds a SKILL.md)
// Per skill: frontmatter, description caps, size, CRLF, scope scan, excluded names, links. Once per run: the total description cap over every skill folder.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Private names (company, client, person) live in an untracked local file, one term per line.
const termsFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "private-terms.local.txt");
const PRIVATE_TERMS = fs.existsSync(termsFile)
  ? fs.readFileSync(termsFile, "utf8").split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith("#"))
  : [];
if (!PRIVATE_TERMS.length) {
  if (process.env.KAIZEN_ALLOW_NO_PRIVATE_TERMS === "1") console.log("NOTE no private-terms.local.txt: name scan uses generic patterns only");
  else {
    console.log("FAIL private-terms.local.txt missing or empty (set KAIZEN_ALLOW_NO_PRIVATE_TERMS=1 to run with generic patterns only)");
    console.log("SKILLS FAIL");
    process.exit(1);
  }
}
const hasPrivate = (s) => PRIVATE_TERMS.some((t) => s.toLowerCase().includes(t));

// Every model-invoked skill's description is loaded into every session's skill listing. Claude Code budgets that listing at 1% of
// the context window and, when it overflows, drops the descriptions of the least-used skills (cap per skill 1536 chars). The per-skill
// cap 512 is a third of that platform cap; the total cap 5120 sits just above the current Kaizen total (5035 bytes over 21 skills),
// so it only ratchets down: a new or longer description must shorten another one or raise the cap with a stated reason.
const DESC_BYTES_MAX = 512;
const DESC_TOTAL_BYTES_MAX = 5120;

const ROOT = process.env.KAIZEN_ROOT || path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const SKILLS = path.join(ROOT, "skills");
const ALL = [
  "grilling", "writing-plans", "table-tasks", "table-audit", "requesting-code-review",
  "verification-before-completion", "systematic-debugging", "simplify", "chained-pr",
  "writing-for-agents", "go-testing",
  "discovery", "tdd", "docs",
  "executing-plans", "backend-check", "frontend-check", "judgment-day",
  "item-tasks", "edit-collision", "hub-worker", "hub-paralelo", "hub-orquestador", "decision-challenge", "task-rollover", "coordinador",
];
// Skills whose catalog row says the Source is vendored: their folder must carry the vendored markers.
const catalogFile = path.join(ROOT, "catalog", "skills.md");
const CATALOG_VENDORED = fs.existsSync(catalogFile)
  ? fs.readFileSync(catalogFile, "utf8").split(/\r?\n/).filter((l) => l.startsWith("|"))
    .map((l) => l.replace(/^\|\s*/, "").replace(/\s*\|$/, "").split(/\s\|\s/).map((c) => c.trim()))
    .filter((c) => c.length > 1 && /vendored/i.test(c[1])).map((c) => c[0].replace(/`/g, ""))
  : [];
// A skill folder is a directory, or a link (symlink or junction) to one, that holds a SKILL.md; mods have none and are skipped here.
const isDirEntry = (e) => e.isDirectory() || (e.isSymbolicLink() && (() => { try { return fs.statSync(path.join(SKILLS, e.name)).isDirectory(); } catch { return false; } })());
const described = fs.existsSync(SKILLS)
  ? fs.readdirSync(SKILLS, { withFileTypes: true }).filter((e) => isDirEntry(e) && fs.existsSync(path.join(SKILLS, e.name, "SKILL.md")))
  : [];
// Default run: the expected list (a missing expected folder still fails), the vendored skills, and every skill folder on disk so a new one cannot be skipped.
const folders = process.argv.length > 2 ? process.argv.slice(2) : [...new Set([...ALL, ...CATALOG_VENDORED, ...described.map((e) => e.name)])];

let failed = false;
const failedFolders = new Set();
const report = (folder, ok, check, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${folder} | ${check}${detail ? " | " + detail : ""}`);
  if (!ok) { failed = true; failedFolders.add(folder); }
};

// ---- helpers ----
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const isText = (buf) => !buf.includes(0);
const rel = (f, base) => path.relative(base, f).replace(/\\/g, "/");

// YAML double-quoted escapes, decoded in one left-to-right pass; an unknown escape stays as written.
const DQ_ESC = { 0: "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\x85", _: "\xa0", L: "\u2028", P: "\u2029" };
function unescapeDouble(s) {
  return s.replace(/\\(x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[\s\S])/g, (m, c) => {
    if (c.length > 1) { const cp = parseInt(c.slice(1), 16); return cp <= 0x10ffff ? String.fromCodePoint(cp) : m; }
    return Object.hasOwn(DQ_ESC, c) ? DQ_ESC[c] : m;
  });
}

// Value of a block scalar (| literal, > folded) whose lines are raw: the indentation of the first content line is removed from every line, extra indentation stays, and the chomping indicator decides the trailing newlines.
function blockScalar(indicator, raw) {
  const lead = (l) => l.match(/^ */)[0].length;
  const first = raw.find((l) => l.trim() !== "");
  const base = first === undefined ? 0 : lead(first);
  const body = raw.map((l) => (l.trim() === "" ? l.slice(base) : l.slice(Math.min(base, lead(l)))));
  let trailing = 0;
  while (body.length && body[body.length - 1] === "") { body.pop(); trailing++; }
  let text = "";
  if (indicator[0] === "|") text = body.join("\n");
  else { // folded: adjacent lines at base indent join with a space, each blank line is a newline, a more-indented line keeps its newlines (approximate YAML folding; never undercounts)
    const more = (l) => /^\s/.test(l);
    let prev = -1;
    body.forEach((cur, k) => {
      if (cur === "") return;
      const blanks = k - prev - 1;
      if (prev < 0) text += "\n".repeat(blanks);
      else if (blanks === 0) text += more(cur) || more(body[prev]) ? "\n" : " ";
      else text += "\n".repeat(blanks + (more(cur) || more(body[prev]) ? 1 : 0));
      text += cur;
      prev = k;
    });
  }
  if (body.length === 0) return indicator[1] === "+" ? "\n".repeat(trailing) : "";
  if (indicator[1] === "-") return text;
  return text + (indicator[1] === "+" ? "\n".repeat(trailing + 1) : "\n");
}

function frontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== "---") return null;
  const end = lines.indexOf("---", 1) >= 0 ? lines.indexOf("---", 1) : lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return null;
  const fm = {};
  for (let i = 1; i < end; i++) {
    const m = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^[>|][+-]?$/.test(v)) { // block scalar: every blank or indented line up to the next non-indented line
      const raw = [];
      while (i + 1 < end && (lines[i + 1].trim() === "" || /^\s+\S/.test(lines[i + 1]))) raw.push(lines[++i]);
      v = blockScalar(v, raw);
    } else if (/^".*"$/.test(v)) v = unescapeDouble(v.slice(1, -1));
    else if (/^'.*'$/.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
    fm[m[1]] = v;
  }
  return fm;
}

// ---- minimal strict YAML check of the frontmatter ----
// Fails: an unquoted scalar holding ": " (or ending in ":" or holding " #"), a leading indicator character, a malformed quoted
// scalar, a duplicate top-level key, a line that is neither key, list item nor continuation of a block scalar.
function yamlProblems(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== "---") return ["no opening ---"];
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return ["no closing ---"];
  const bad = [];
  const seen = new Set();
  let block = false;
  const scalar = (v, n) => {
    if (v === "") return;
    if (v.startsWith('"')) {
      if (!/^"(?:[^"\\]|\\.)*"$/.test(v)) bad.push(`line ${n}: malformed double-quoted scalar`);
    } else if (v.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/.test(v)) bad.push(`line ${n}: malformed single-quoted scalar`);
    } else if (/^[>|][+-]?$/.test(v)) block = true;
    else if (/^[\[{]/.test(v)) { if (!/[\]}]$/.test(v)) bad.push(`line ${n}: unclosed flow collection`); }
    else if (/^[`@%&*!?,]|^- /.test(v)) bad.push(`line ${n}: plain scalar starts with an indicator character`);
    else if (v.includes(": ") || v.endsWith(":") || v.includes(" #")) bad.push(`line ${n}: unquoted scalar holds ": " or " #" (quote it)`);
  };
  for (let i = 1; i < end; i++) {
    const l = lines[i], n = i + 1;
    if (l.trim() === "") continue;
    if (block && /^\s+\S/.test(l)) continue;
    block = false;
    let m;
    if ((m = l.match(/^([A-Za-z0-9_-]+):(?:\s+(.*))?$/))) {
      if (seen.has(m[1])) bad.push(`line ${n}: duplicate key ${m[1]}`);
      seen.add(m[1]);
      scalar((m[2] || "").trim(), n);
    } else if ((m = l.match(/^\s+-\s+(.*)$/))) scalar(m[1].trim(), n);
    else if ((m = l.match(/^\s+([A-Za-z0-9_-]+):(?:\s+(.*))?$/))) scalar((m[2] || "").trim(), n);
    else bad.push(`line ${n}: not a key, list item or block continuation`);
  }
  return bad;
}
// License attribution: the first frontmatter license: line and the first source: line are exempt from the name scans.
function stripAttribution(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== "---") return lines;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  const done = new Set();
  return lines.map((l, i) => {
    const m = i > 0 && i < end && l.match(/^(license|source):/);
    if (m && !done.has(m[1])) { done.add(m[1]); return ""; }
    return l;
  });
}

// ---- excluded or replaced names: same rule as check-method.mjs, catalog Decision column is the source ----
function excludedNames() {
  const dir = path.join(ROOT, "catalog");
  const names = new Set();
  if (fs.existsSync(dir)) {
    // hooks.md is skipped: an excluded hook (for example the every-prompt registry refresh) is not a skill dependency;
    // a skill may still tell the agent to run the same command by hand. Hook names from the brief stay in the list below.
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md") && x !== "hooks.md")) {
      const lines = fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/);
      let col = -1;
      for (const l of lines) {
        if (!l.trim().startsWith("|")) { col = -1; continue; }
        if (/^\|?[\s:|-]+\|?$/.test(l.trim())) continue;
        const cells = l.split("|").slice(1, -1).map((c) => c.trim());
        const hi = cells.findIndex((c) => c.toLowerCase() === "decision");
        if (hi >= 0) { col = hi; continue; }
        if (col < 0 || cells.length <= col) continue;
        if (/^(exclude|replace)/i.test(cells[col])) {
          const n = cells[0].replace(/`/g, "").trim();
          if (n) { names.add(n); if (n.includes("@")) names.add(n.split("@")[0]); }
        }
      }
    }
  }
  // Names the step 6a brief lists, in case a catalog row is missing.
  for (const n of "jd-judge-a jd-judge-b jd-fix-agent review-risk review-readability review-reliability review-resilience review-refuter using-git-worktrees finishing-a-development-branch web-design-reviewer security-audit grill-me test-driven-development brainstorming GateGuard".split(" ")) names.add(n);
  return names;
}
const EXCL = excludedNames();
const norm = (s) => s.toLowerCase().replace(/[-_\s]+/g, " ").trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const VERB = "(?:replaces?|replacing|replaced|instead of|in place of|exclud(?:es|ed|e|ing)|drops?|dropped|never use|do not use|don'?t use|not to be used)";
const BAD_BETWEEN = /\b(use|uses|using|used|instead|than|where|when|is|are|run|install|call|invoke|apply)\b/;
function allowedLine(nl, nn) {
  const n = esc(nn);
  const after = new RegExp(`${VERB}\\b([^.;]{0,60}?)(?<![a-z0-9])${n}(?![a-z0-9])`, "g");
  for (const m of nl.matchAll(after)) if (!BAD_BETWEEN.test(m[1])) return true;
  const before = new RegExp(`(?<![a-z0-9])${n}(?![a-z0-9])\\s*(?:\\(\\s*)?(?:(?:is|are|was|were)\\s+(?:now\\s+|being\\s+)?)?(?:excluded|replaced|dropped|not used|not to be used)`);
  return before.test(nl);
}
// A name that is also an ordinary English word is matched only in backticks; every other excluded name is matched as a
// whole word, case-insensitively, in plain text too.
const COMMON_WORDS = new Set(["learned"]);
const USE_VERB = "(?:use|uses|using|invoke|invokes|invoking|run|runs|running|call|calls|calling)";
const EXCLUSION_WORD = /\b(?:replaces?|replacing|replaced|instead of|in place of|exclud\w*|drops?|dropped)\b/;
// True when a line uses the name as the object of use/invoke/run/call, even if it also says "(replaced ...)".
// "never use X", "do not use X" and "use Y instead of X" do not count.
function usesName(nl, nn) {
  const re = new RegExp(`\\b${USE_VERB}\\b([^.;]{0,60}?)(?<![a-z0-9])${esc(nn)}(?![a-z0-9])`, "g");
  for (const m of nl.matchAll(re)) {
    if (EXCLUSION_WORD.test(m[1])) continue;
    if (/(?:never|not|n't|no longer|nor)\s*$/.test(nl.slice(Math.max(0, m.index - 12), m.index))) continue;
    return true;
  }
  return false;
}
function excludedHits(lines) {
  const hits = [];
  for (const raw of lines) {
    const nl = norm(raw.replace(/`/g, " "));
    for (const n of EXCL) {
      const nn = norm(n);
      const tick = raw.toLowerCase().includes("`" + n.toLowerCase() + "`");
      const plain = !COMMON_WORDS.has(n) && new RegExp(`(?<![a-z0-9])${esc(nn)}(?![a-z0-9])`).test(nl);
      if (!(tick || plain)) continue;
      if (usesName(nl, nn) || !allowedLine(nl, nn)) hits.push(`${n} in "${raw.trim().slice(0, 70)}"`);
    }
  }
  return hits;
}

// ---- scope scan ----
const SCOPE = [
  ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]+/],
  ["secret sk-", /\bsk-/],
  ["secret ghp_", /ghp_/],
  ["secret AKIA", /AKIA/],
  ["secret BEGIN", /-----BEGIN/],
  ["/Users/", /\/Users\//],
  ["private workspace path", /Initial[\\/]workspace/i],
  ["private term", { test: hasPrivate }],
  ["internal id item NNN", /\bitem \d{3}\b/i],
  ["internal id task", /\b[A-Z]\d+-T\d+\b/],
  ["internal id ledger", /\bledger D\d+\b/i],
  ["internal id log", /\bL\d{3}\b/],
];
function driveLetterHit(line) {
  const re = /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/gi;
  for (const m of line.matchAll(re)) {
    // skip when the match sits inside an http(s):// URL on this line
    const urls = [...line.matchAll(/https?:\/\/\S*/gi)].some((u) => m.index >= u.index && m.index < u.index + u[0].length);
    if (!urls) return m[0];
  }
  return null;
}
function scopeHits(text) {
  const hits = [];
  stripAttribution(text).forEach((line, i) => {
    for (const [label, re] of SCOPE) if (re.test(line)) hits.push(`${label} @${i + 1}`);
    const d = driveLetterHit(line);
    if (d) hits.push(`drive-letter path "${d}" @${i + 1}`);
  });
  return hits;
}

// ---- rewrite coverage (Dependencies to rewrite) ----
const MUST = {
  "backend-check": [["prisma-client-api", "prisma-cli"]],
  "frontend-check": [["web-design-guidelines"]],
  "judgment-day": [["validator", "gentle-ai-verify"], ["codex-audit"]],
  "executing-plans": [["tdd"]],
};
const hasToken = (text, t) => new RegExp(`(?<![A-Za-z0-9-])${esc(t)}(?![A-Za-z0-9-])`).test(text);

// ---- run ----
for (const folder of folders) {
  const dir = path.join(SKILLS, folder);
  const skillPath = path.join(dir, "SKILL.md");
  // A mod (a plugin with a hooks module) has .claude-plugin/plugin.json and no SKILL.md: only the checks that read SKILL.md are skipped.
  const isMod = fs.existsSync(dir) && !fs.existsSync(skillPath) && fs.existsSync(path.join(dir, ".claude-plugin", "plugin.json"));
  const skillReport = isMod ? () => {} : report;
  const ok0 = isMod || (fs.existsSync(dir) && fs.existsSync(skillPath));
  if (isMod) {
    let manifestOk = true;
    try { JSON.parse(fs.readFileSync(path.join(dir, ".claude-plugin", "plugin.json"), "utf8")); } catch { manifestOk = false; }
    const modBad = [manifestOk ? "" : ".claude-plugin/plugin.json does not parse", fs.existsSync(path.join(dir, "hooks", "hooks.json")) ? "" : "hooks/hooks.json missing"].filter(Boolean);
    report(folder, modBad.length === 0, "mod: plugin.json parses and hooks/hooks.json exists (SKILL.md checks skipped)", modBad.join("; "));
  } else report(folder, ok0, "folder and SKILL.md exist", ok0 ? "" : "missing " + (fs.existsSync(dir) ? "SKILL.md" : "folder"));
  if (!ok0) continue;

  const files = walk(dir).map((f) => ({ f, buf: fs.readFileSync(f) })).filter((x) => isText(x.buf));
  const textOf = (x) => x.buf.toString("utf8");
  const skillText = isMod ? "" : fs.readFileSync(skillPath, "utf8");

  const fm = frontmatter(skillText);
  if (!fm) skillReport(folder, false, "frontmatter", "no valid --- block at the top");
  else {
    skillReport(folder, fm.name === folder, "frontmatter name equals folder", `name=${JSON.stringify(fm.name)}`);
    const d = fm.description || "";
    skillReport(folder, d.length > 0 && d.length <= 1024, "description non-empty and <= 1024 chars", `${d.length} chars`);
    const dBytes = Buffer.byteLength(d, "utf8");
    skillReport(folder, dBytes <= DESC_BYTES_MAX, `description <= ${DESC_BYTES_MAX} bytes`, `${dBytes} bytes`);
  }
  // A vendored skill is a third-party copy: its frontmatter names the license and source, and its folder keeps the license text and a notice.
  // The catalog row counts too, so removing every marker from the folder cannot turn the check off.
  if (fm?.vendored !== undefined || CATALOG_VENDORED.includes(folder)) {
    const licensed = fs.existsSync(path.join(dir, "LICENSE")) && fs.readFileSync(path.join(dir, "LICENSE"), "utf8").trim() !== "";
    const missing = ["vendored", "license", "source"].filter((k) => !fm?.[k])
      .concat(licensed ? [] : ["LICENSE"], fs.existsSync(path.join(dir, "NOTICE.md")) ? [] : ["NOTICE.md"]);
    report(folder, missing.length === 0, "vendored skill carries vendored, license, source, LICENSE and NOTICE.md", missing.length ? "missing " + missing.join(", ") : fm.vendored);
  }
  const yp = yamlProblems(skillText);
  skillReport(folder, yp.length === 0, "frontmatter is valid strict YAML", yp.slice(0, 3).join("; "));

  const size = isMod ? 0 : fs.statSync(skillPath).size;
  skillReport(folder, size <= 12000, "SKILL.md <= 12000 bytes", `${size} bytes`);

  const crlfBad = [];
  for (const x of files) {
    const t = textOf(x);
    const isSh = x.f.endsWith(".sh");
    if (isSh ? t.includes("\r") : /(^|[^\r])\n/.test(t) || /\r(?!\n)/.test(t)) crlfBad.push(rel(x.f, dir));
  }
  report(folder, crlfBad.length === 0, "CRLF only in every text file", `${files.length} files${crlfBad.length ? ", bad: " + crlfBad.join(", ") : ""}`);

  const scopeBad = [];
  for (const x of files) for (const h of scopeHits(textOf(x))) scopeBad.push(`${rel(x.f, dir)}: ${h}`);
  report(folder, scopeBad.length === 0, "scope scan (names, paths, secrets, emails)", scopeBad.slice(0, 6).join("; "));

  const exclBad = [];
  for (const x of files) for (const h of excludedHits(stripAttribution(textOf(x)))) exclBad.push(`${rel(x.f, dir)}: ${h}`);
  report(folder, exclBad.length === 0, "no excluded or replaced name as a dependency", exclBad.slice(0, 4).join(" || "));

  if (Object.hasOwn(MUST, folder)) {
    const all = files.map(textOf).join("\n");
    const miss = MUST[folder].filter((alts) => !alts.some((t) => hasToken(all, t))).map((a) => a.join("|"));
    report(folder, miss.length === 0, "rewrite covers its dependency row", miss.length ? "missing mention of " + miss.join(", ") : MUST[folder].map((a) => a.join("|")).join(", "));
  }

  const linkBad = [];
  let links = 0;
  for (const x of files) {
    for (const m of textOf(x).matchAll(/(?<![A-Za-z0-9_.\/-])((?:method|templates|catalog)\/[A-Za-z0-9_.\/-]*)/g)) {
      const target = m[1].replace(/[.,;:]+$/, "");
      links++;
      if (!fs.existsSync(path.join(ROOT, target))) linkBad.push(`${rel(x.f, dir)}: ${target}`);
    }
  }
  report(folder, linkBad.length === 0, "method/templates/catalog links exist", `${links} links${linkBad.length ? ", missing: " + [...new Set(linkBad)].join(", ") : ""}`);

  // Relative links inside the skill folder: markdown links, and backticked references/ or assets/ files.
  const relBad = [];
  let relCount = 0;
  for (const x of files.filter((y) => y.f.endsWith(".md"))) {
    const t = textOf(x);
    for (const m of t.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:|#)/i.test(m[1])) continue;
      const p = m[1].split("#")[0];
      if (!p) continue;
      relCount++;
      if (!fs.existsSync(path.resolve(path.dirname(x.f), p))) relBad.push(`${rel(x.f, dir)}: ${m[1]}`);
    }
    for (const m of t.matchAll(/\`((?:references|assets)\/[A-Za-z0-9_.\/-]+\.[A-Za-z0-9]+)\`/g)) {
      relCount++;
      if (!fs.existsSync(path.join(dir, m[1]))) relBad.push(`${rel(x.f, dir)}: ${m[1]}`);
    }
  }
  report(folder, relBad.length === 0, "relative links inside the skill resolve", `${relCount} links${relBad.length ? ", missing: " + [...new Set(relBad)].join(", ") : ""}`);
}

// Total description bytes over every skill folder that has a SKILL.md (mods have none and are skipped), not only the folders named on the command line.
const totalBytes = described.reduce((sum, e) => sum + Buffer.byteLength(frontmatter(fs.readFileSync(path.join(SKILLS, e.name, "SKILL.md"), "utf8"))?.description || "", "utf8"), 0);
report("skills", totalBytes <= DESC_TOTAL_BYTES_MAX, `total description bytes <= ${DESC_TOTAL_BYTES_MAX}`, `${totalBytes} bytes over ${described.length} skills`);

console.log(`folders checked: ${folders.length}; excluded/replaced names parsed: ${EXCL.size}`);
console.log(failed ? `SKILLS FAIL (${[...failedFolders].join(", ")})` : "SKILLS OK");
process.exit(failed ? 1 : 0);
