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

/** The name of a worker pane. The marker tells it apart from a hub session, in the terminal and in the session list. */
export const paneTitle = (task) => `🤖 worker ${task}`;

/**
 * The wt.exe command that opens one pane: `{ file: 'wt.exe', args }`. `steps` come from `placement` and the last one creates
 * the pane, so the title, working folder and command line follow it. Steps are joined by the bare `;` argument; every `;`
 * inside a value is escaped. `window` defaults to `workers`. `--suppressApplicationTitle` keeps the pane titled `🤖 worker <task>`
 * while claude runs (claude would otherwise rename the tab).
 */
export function buildLaunch({ window = 'workers', task, cwd, scriptFile, steps }) {
  if (!Array.isArray(steps) || steps.length === 0) throw fail('launch steps', 'a pane needs at least one wt step');
  const args = ['-w', wtValue(window)];
  steps.forEach((step, i) => {
    args.push(...step);
    if (i < steps.length - 1) args.push(';');
  });
  args.push(
    '--title', wtValue(paneTitle(task)), '--suppressApplicationTitle', '-d', wtValue(cwd),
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

// A tool schema costs context in every pane, used or not. By default a pane gets neither these environment switches' tools nor
// the denied ones; `fullTools` leaves them all in. The connectors of the account are only switched off on request, because some
// panes use them. Both only ever add a switch: an inherited value is not cleared.
const UNUSED_TOOL_SWITCHES = ["$env:CLAUDE_CODE_DISABLE_ARTIFACT = '1'", "$env:CLAUDE_CODE_DISABLE_WORKFLOWS = '1'"];
const NO_CONNECTORS_SWITCH = "$env:ENABLE_CLAUDEAI_MCP_SERVERS = 'false'";
const DENIED_TOOLS = 'ScheduleWakeup,ReportFindings,ShareOnboardingGuide';

// A drive path (<drive>:\x or <drive>:/x) or a UNC path (\\server\share, forward slashes allowed). A rooted path without a drive, such as
// \profiles\x, resolves against whatever drive the pane starts on.
const FULLY_QUALIFIED = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;

/**
 * The PowerShell text a pane runs, as one string with CRLF line ends. It starts with a byte order mark, so a plain UTF-8 write
 * produces a file Windows PowerShell 5.1 reads as UTF-8 (without one it reads ANSI and misreads any non-ASCII value).
 * It points claude at the worker account folder, marks the shell as a worker (and tags it with `paneTag`, default the task),
 * announces itself in `readyFile` with the nonce and its own process identity (PID and creation ticks, the identity the other
 * Kaizen tools use), then runs claude. The ready file gates claude: when the pane cannot write it, the pane shows the reason,
 * waits for Enter and exits without starting claude. The brief text never enters the script: claude gets `briefFile` as
 * `--append-system-prompt-file`. The visible first prompt names the task and the folder of `item`, which is what the item-context
 * hook finds the item by. `--remote-control` takes an optional name, so a flag must follow it, or it would swallow the prompt.
 * A failed claude keeps the pane open until the owner presses Enter, unless the empty file `<readyFile>.closing.<nonce>` exists:
 * whoever kills claude on purpose creates that marker first (with the nonce of the record it closes), because a killed claude exits
 * non-zero and the pane would otherwise wait for input forever. The marker also gates the start: a pane that finds its own file
 * right after announcing itself exits without starting claude, so a close that found no ready file cannot be outrun by a late
 * pane. Only the file's existence is checked. A marker of an earlier generation of the same task has another nonce in its name and
 * does not apply to a newer pane; markers are never deleted by a close.
 * Before that wait the pane writes `<readyFile>.exit.<nonce>`, `{ exitCode, text }`: claude's exit code (null when claude never ran)
 * and the last 5 non-empty screen rows joined with ` | ` (a row filled to the edge joins the next one with nothing), cut to the last 500 characters. The text is empty when the screen cannot
 * be read. It is the only trace of why claude failed, because claude's output is not redirected: it needs the terminal.
 * `configDir` must be fully qualified (see FULLY_QUALIFIED).
 * Unless `fullTools`, the pane switches off the Artifact and Workflow tools and denies DENIED_TOOLS; `noConnectors` also
 * switches off the connectors of the account. A flag follows the denied list, which takes any number of values.
 * `claudeArgs` (default none) is for the layout probe only: arguments placed between the executable and the fixed flags, so
 * `node.exe` can run a stub script. A non-empty list is accepted only with an executable named `node.exe`.
 */
export function paneScript({ task, item, briefFile, configDir, readyFile, nonce, claudeExe = 'claude', claudeArgs = [], paneTag, fullTools = false, noConnectors = false }) {
  if (typeof configDir !== 'string' || configDir === '' || !FULLY_QUALIFIED.test(configDir)) {
    throw fail('config dir', `must be a drive or UNC path, got ${JSON.stringify(configDir)}`);
  }
  need('task', task);
  need('item', item);
  need('brief file', briefFile);
  need('ready file', readyFile);
  need('nonce', nonce);
  need('claude executable', claudeExe);
  if (!Array.isArray(claudeArgs) || claudeArgs.some((a) => typeof a !== 'string' || a === '')) throw fail('claude args', 'a list of non-empty strings is required');
  if (claudeArgs.length > 0 && path.win32.basename(claudeExe).toLowerCase() !== 'node.exe') throw fail('claude args', 'only node.exe takes leading arguments');
  const tag = paneTag === undefined ? task : need('pane tag', paneTag);

  return [
    '\uFEFF' + NATIVE_ARG_FUNCTION[0],
    ...NATIVE_ARG_FUNCTION.slice(1),
    `$env:CLAUDE_CONFIG_DIR = ${quote(configDir)}`,
    "$env:KAIZEN_ROLE = 'worker'",
    `$env:KAIZEN_PANE = ${quote(tag)}`,
    ...(fullTools ? [] : UNUSED_TOOL_SWITCHES),
    ...(noConnectors ? [NO_CONNECTORS_SWITCH] : []),
    `$readyFile = ${quote(readyFile)}`,
    `$paneNonce = ${quote(nonce)}`,
    // The close marker of this pane generation is the empty file `<ready>.closing.<nonce>`; only its existence is checked, never its content.
    'function Test-Closing {',
    "  Test-Path -LiteralPath ($readyFile + '.closing.' + $paneNonce)",
    '}',
    'try {',
    '  $shellStart = [string](Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -ErrorAction Stop).CreationDate.Ticks',
    "  if ([string]::IsNullOrEmpty($shellStart)) { throw 'the shell start time is unknown' }",
    `  $ready = [ordered]@{ nonce = ${quote(nonce)}; shellPid = $PID; shellStart = $shellStart } | ConvertTo-Json -Compress`,
    "  [System.IO.File]::WriteAllText(($readyFile + '.tmp'), $ready, (New-Object System.Text.UTF8Encoding($false)))",
    "  if (Test-Path -LiteralPath $readyFile -PathType Container) { throw 'the ready file path is a directory' }",
    "  Move-Item -LiteralPath ($readyFile + '.tmp') -Destination $readyFile -Force -ErrorAction Stop",
    "  if (-not (Test-Path -LiteralPath $readyFile -PathType Leaf)) { throw 'the ready file was not created' }",
    '} catch {',
    "  Write-Host ('ready file failed: ' + $_.Exception.Message)",
    "  Read-Host 'the pane could not announce itself; press Enter to close this pane'",
    '  exit 0',
    '}',
    // A close that began before this pane announced itself wrote the marker first: the pane must not start claude behind it.
    'if (Test-Closing) { exit 0 }',
    // What the hub keeps as the cause of a failed claude: its exit code and the end of the screen, in `<ready>.exit.<nonce>`. The
    // screen is read upwards from the window's end, so a long buffer costs no more than its last lines. Nothing here may stop the pane.
    'function Write-ExitFile {',
    '  try {',
    '    $code = $LASTEXITCODE',
    "    $text = ''",
    '    try {',
    '      $ui = $Host.UI.RawUI',
    '      $right = $ui.BufferSize.Width - 1',
    // The window's last row, not only the cursor: claude may have moved the cursor above what it printed.
    '      $last = [Math]::Max($ui.CursorPosition.Y, $ui.WindowPosition.Y + $ui.WindowSize.Height - 1)',
    '      $found = 0',
    '      $below = $false',
    '      for ($y = [Math]::Min($last, $ui.BufferSize.Height - 1); $y -ge 0 -and $found -lt 5; $y--) {',
    '        $cells = $ui.GetBufferContents((New-Object System.Management.Automation.Host.Rectangle 0, $y, $right, $y))',
    // A wide character fills two cells; the second one only repeats it.
    "        $chars = foreach ($cell in $cells) { if ($cell.BufferCellType -ne 'Trailing') { $cell.Character } }",
    '        $line = (-join $chars).TrimEnd()',
    "        if ($line -ne '') {",
    // A row filled to its last cell goes on in the row under it.
    "          $join = if ($found -eq 0 -or ($below -and $cells[0, $right].Character -ne ' ')) { '' } else { ' | ' }",
    '          $text = $line + $join + $text',
    '          $found++',
    '        }',
    "        $below = $line -ne ''",
    '      }',
    '    } catch { }',
    '    if ($text.Length -gt 500) { $text = $text.Substring($text.Length - 500) }',
    '    $json = [ordered]@{ exitCode = $code; text = $text } | ConvertTo-Json -Compress',
    "    $file = $readyFile + '.exit.' + $paneNonce",
    "    [System.IO.File]::WriteAllText(($file + '.tmp'), $json, (New-Object System.Text.UTF8Encoding($false)))",
    "    Move-Item -LiteralPath ($file + '.tmp') -Destination $file -Force -ErrorAction Stop",
    '  } catch { }',
    '}',
    `$claudeExe = ${quote(claudeExe)}`,
    `$paneName = ConvertTo-NativeArg ${quote(paneTitle(task))}`,
    `$briefFile = ConvertTo-NativeArg ${quote(briefFile)}`,
    `$prompt = ConvertTo-NativeArg ${quote(`Start task ${task} of item ${path.win32.basename(path.win32.normalize(item))}.`)}`,
    ...(claudeArgs.length > 0 ? [`$claudeArgs = @(${claudeArgs.map((a) => `(ConvertTo-NativeArg ${quote(a)})`).join(', ')})`] : []),
    `& $claudeExe ${claudeArgs.length > 0 ? '@claudeArgs ' : ''}--model sonnet --effort high --dangerously-skip-permissions ${fullTools ? '' : `--disallowedTools ${quote(DENIED_TOOLS)} `}--remote-control --append-system-prompt-file $briefFile --name $paneName $prompt`,
    "if ($LASTEXITCODE -ne 0 -and -not (Test-Closing)) { Write-ExitFile; Read-Host 'claude exited with an error; press Enter to close this pane' }",
    'exit 0',
    '',
  ].join('\r\n');
}
