// Builds the pieces of one worker pane: where it goes in the Windows Terminal window, the wt.exe command line that opens it,
// and the PowerShell script that runs inside it. Node built-ins only; nothing here starts a process.
import path from 'node:path';

const fail = (what, detail) => new Error(`ERROR ${what}: ${detail}`);

// Steps are sequences of wt subcommands that end with the one that creates the pane. A fresh copy per call, so callers can
// change a result without touching the next one.
const NEW_TAB = () => [['new-tab']];
const SPLIT_COLUMN = () => [['move-focus', 'first'], ['split-pane', '-V']];
const SPLIT_FIRST_ROW = () => [['move-focus', 'first'], ['split-pane', '-H']];
const SPLIT_SECOND_COLUMN = () => [['move-focus', 'first'], ['move-focus', 'right'], ['split-pane', '-H']];

// Keyed by `<left count>,<right count>`: wt steps and the new pane's place. A split that is already open never moves (live
// panes are not reshuffled after a close), so a full window has no entry.
const TABLE = {
  '0,0': () => ({ steps: NEW_TAB(), col: 'L', row: 0 }),
  '1,0': () => ({ steps: SPLIT_COLUMN(), col: 'R', row: 0 }),
  '1,1': () => ({ steps: SPLIT_FIRST_ROW(), col: 'L', row: 1 }),
  '2,0': () => ({ steps: SPLIT_COLUMN(), col: 'R', row: 0 }),
  '2,1': () => ({ steps: SPLIT_SECOND_COLUMN(), col: 'R', row: 1 }),
  '1,2': () => ({ steps: SPLIT_FIRST_ROW(), col: 'L', row: 1 }),
};

/**
 * Where the next pane goes, given the live records `{ col: 'L' | 'R', row: 0 | 1 }`.
 * Returns `{ steps, col, row, relabel }`: the wt subcommands to run before the new pane exists (the last one creates it), the
 * new pane's place, and `relabel`, the live records that change place first as `[{ from, to }]`.
 * With only a right column the live records count as the left one (relabel says so) and the table row of that shape applies.
 * With four live panes the window is full: `{ steps: null, col: null, row: null, relabel: [] }`.
 * Throws `ERROR placement` on input that is not a list of such records or has more than two records in a column.
 */
export function placement(live) {
  if (!Array.isArray(live)) throw fail('placement', 'live records must be an array');
  const rows = { L: [], R: [] };
  for (const r of live) {
    if (!r || !(r.col === 'L' || r.col === 'R') || !(r.row === 0 || r.row === 1)) throw fail('placement', `bad record ${JSON.stringify(r)}`);
    rows[r.col].push(r.row);
  }
  if (rows.L.length > 2 || rows.R.length > 2) throw fail('placement', 'a column holds at most two panes');

  let left = rows.L.length;
  let right = rows.R.length;
  let relabel = [];
  if (left === 0 && right > 0) {
    relabel = rows.R.sort((a, b) => a - b).map((row, i) => ({ from: { col: 'R', row }, to: { col: 'L', row: i } }));
    [left, right] = [right, 0];
  }
  const entry = TABLE[`${left},${right}`];
  if (!entry) return { steps: null, col: null, row: null, relabel: [] };
  return { ...entry(), relabel };
}

// wt.exe splits its whole command line on `;`, even inside one argument. `\;` keeps a literal semicolon in a value.
const wtValue = (v) => String(v).replace(/;/g, '\\;');

/**
 * The wt.exe command that opens one pane: `{ file: 'wt.exe', args }`. `steps` come from `placement` and the last one creates
 * the pane, so the title, working folder and command line follow it. Steps are joined by the bare `;` argument; every `;`
 * inside a value is escaped. `window` defaults to `workers`.
 */
export function buildLaunch({ window = 'workers', task, cwd, scriptFile, steps }) {
  if (!Array.isArray(steps) || steps.length === 0) throw fail('launch steps', 'a pane needs at least one wt step');
  const args = ['-w', wtValue(window)];
  steps.forEach((step, i) => {
    args.push(...step);
    if (i < steps.length - 1) args.push(';');
  });
  args.push(
    '--title', wtValue(`worker ${task}`), '-d', wtValue(cwd),
    'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', wtValue(scriptFile),
  );
  return { file: 'wt.exe', args };
}

// A single-quoted PowerShell string. PowerShell also reads the typographic quotes U+2018 to U+201B as quotes, so each of them
// is doubled too. `$`, backticks, double quotes and `;` stay literal inside it.
const quote = (v) => `'${String(v).replace(/['\u2018\u2019\u201A\u201B]/g, (m) => m + m)}'`;

const need = (what, v) => {
  if (typeof v !== 'string' || v === '') throw fail(what, 'a non-empty string is required');
  return v;
};

// Windows PowerShell 5.1 hands an argument to a program without escaping its double quotes, so the program would see them
// stripped. This re-applies the usual argv rules (backslashes before a quote are doubled, the quote is escaped, and trailing
// backslashes are doubled when the argument gets wrapped in quotes). The pane always runs Windows PowerShell.
const NATIVE_ARG_FUNCTION = [
  'function ConvertTo-NativeArg([string]$Value) {',
  '  $Value = $Value -replace \'(\\\\*)"\', \'$1$1\\"\'',
  '  if ($Value -match \'\\s\') { $Value = $Value -replace \'(\\\\+)$\', \'$1$1\' }',
  '  $Value',
  '}',
];

/**
 * The PowerShell text a pane runs, as one string with CRLF line ends. Windows PowerShell 5.1 reads a file without a byte order
 * mark as ANSI, so save it as UTF-8 with a BOM when a value is not ASCII.
 * It points claude at the worker account folder, marks the shell as a worker (and tags it with `paneTag`, default the task),
 * announces itself in `readyFile` with the nonce and its own process identity (PID and creation ticks, the identity the other
 * Kaizen tools use), then runs claude. The brief text never enters the script: claude is told to read `briefFile`.
 * A failed claude keeps the pane open until the owner presses Enter. `configDir` must be an absolute Windows path.
 */
export function paneScript({ task, briefFile, configDir, readyFile, nonce, claudeExe = 'claude', paneTag }) {
  if (typeof configDir !== 'string' || configDir === '' || !path.win32.isAbsolute(configDir)) {
    throw fail('config dir', `must be an absolute path, got ${JSON.stringify(configDir)}`);
  }
  need('task', task);
  need('brief file', briefFile);
  need('ready file', readyFile);
  need('nonce', nonce);
  need('claude executable', claudeExe);
  const tag = paneTag === undefined ? task : need('pane tag', paneTag);

  return [
    ...NATIVE_ARG_FUNCTION,
    `$env:CLAUDE_CONFIG_DIR = ${quote(configDir)}`,
    "$env:KAIZEN_ROLE = 'worker'",
    `$env:KAIZEN_PANE = ${quote(tag)}`,
    `$readyFile = ${quote(readyFile)}`,
    '$shellStart = [string](Get-CimInstance Win32_Process -Filter "ProcessId=$PID").CreationDate.Ticks',
    `$ready = [ordered]@{ nonce = ${quote(nonce)}; shellPid = $PID; shellStart = $shellStart } | ConvertTo-Json -Compress`,
    "[System.IO.File]::WriteAllText(($readyFile + '.tmp'), $ready, (New-Object System.Text.UTF8Encoding($false)))",
    "Move-Item -LiteralPath ($readyFile + '.tmp') -Destination $readyFile -Force",
    `$claudeExe = ${quote(claudeExe)}`,
    `$paneName = ConvertTo-NativeArg ${quote(`worker ${task}`)}`,
    `$prompt = ConvertTo-NativeArg ${quote(`Read your brief at ${briefFile} and follow it.`)}`,
    '& $claudeExe --model sonnet --effort high --dangerously-skip-permissions --name $paneName $prompt',
    "if ($LASTEXITCODE -ne 0) { Read-Host 'claude exited with an error; press Enter to close this pane' }",
    'exit 0',
    '',
  ].join('\r\n');
}
