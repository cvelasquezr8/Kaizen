// codex-guard: PreToolUse hook for Bash and PowerShell. Codex runs only through tools/codex-audit/codex-audit.mjs, which
// adds the Windows no-prompt flags (unelevated sandbox, approval never, PATH without WindowsApps). A direct `codex`
// run (exec, review, resume, fork, a prompt, or bare interactive codex), also through npx/pnpm dlx/yarn dlx/bunx or
// `node <codex script>`, is denied in every mode; management commands (login, mcp, ...) and --help/--version pass.
// It only parses the command; it never runs it. See README.md in this folder.
import { fileURLToPath } from 'node:url';
import { runGuard } from '../lib/guard-core.mjs';
import { parse } from '../lib/shell-parse.mjs';

const WRAPPER = fileURLToPath(new URL('../../tools/codex-audit/codex-audit.mjs', import.meta.url));
// Global options that take the next argument as their value (`--opt=value` takes none).
const VALUE_OPTS = new Set(['-c', '--config', '--enable', '--disable', '--remote', '--remote-auth-token-env', '--env', '-i', '--image', '-m', '--model',
  '--local-provider', '-p', '--profile', '-s', '--sandbox', '-C', '--cd', '--add-dir', '-a', '--ask-for-approval']);
const INFO = new Set(['-h', '--help', '-V', '--version']);
// shortcut: the command list is from codex --help of the installed version; a new management command is denied until added here.
// exec, e, review, resume and fork are deliberately absent: they run a model, so they are denied like a prompt.
// `cloud` is allowed: it runs remotely, not through the local sandbox.
const MANAGEMENT = new Set(['agents', 'login', 'logout', 'mcp', 'plugin', 'app-server', 'remote-control', 'app', 'completion', 'update', 'doctor', 'sandbox',
  'debug', 'apply', 'a', 'queue', 'archive', 'delete', 'migrate-rollouts', 'migrate-nfs-db', 'unarchive', 'cloud', 'exec-server', 'features', 'help']);

const RUNNERS = new Set(['npx', 'pnpx', 'bunx']);
const RUNNER_VALUE_OPTS = new Set(['-p', '--package', '-c', '--call']);
const CODEX_PACKAGE = /^(@openai\/)?codex(@[^\s]*)?$/;
const CODEX_SCRIPT = /^codex(\.m?js)?$/i;
// Fail-closed text check for a command the parser could not read: codex as a word of its own (not auditor=codex, --x=codex, codex-audit),
// optionally with an extension or @<version>. Also codex as the value of an assignment at command position (X=codex; $X exec x).
const MENTIONS_CODEX = /(?:(?:^|[\s"'`/\\;|&(])|(?:^|[;&|(\n])\s*(?:export\s+)?\w+=)codex(?:\.(?:exe|cmd|bat|ps1|m?js)|@\S*)?(?=[\s"'`;|&)]|$)/i;

// True when this codex call would run a model or start the interactive UI. argv[0] is the program.
function runsModel(argv) {
  const cut = argv.indexOf('--');
  if (argv.slice(1, cut < 0 ? argv.length : cut).some((a) => INFO.has(a))) return false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') return true; // what follows is a prompt (or nothing: interactive codex)
    if (VALUE_OPTS.has(a)) i++;
    else if (!a.startsWith('-')) return !MANAGEMENT.has(a);
  }
  return true; // no subcommand: interactive codex
}

// The codex argv (program name first) that a package runner or `node <codex script>` starts, or null.
function wrapped(c) {
  const dlx = (c.name === 'pnpm' || c.name === 'yarn') && c.argv[1] === 'dlx';
  if (RUNNERS.has(c.name) || dlx) {
    for (let i = dlx ? 2 : 1; i < c.argv.length; i++) {
      const a = c.argv[i];
      if (RUNNER_VALUE_OPTS.has(a)) i++;
      else if (!a.startsWith('-')) return CODEX_PACKAGE.test(a) ? ['codex', ...c.argv.slice(i + 1)] : null;
    }
  } else if (c.name === 'node') {
    const i = c.argv.findIndex((a, k) => k > 0 && !a.startsWith('-'));
    const file = i < 0 ? '' : c.argv[i].replace(/\\/g, '/').toLowerCase();
    if (i > 0 && (CODEX_SCRIPT.test(file.split('/').at(-1)) || file.includes('@openai/codex/'))) return ['codex', ...c.argv.slice(i + 1)];
  }
  return null;
}

// shortcut: shell-parse does not tell a quoted command word from a bare one, so in PowerShell a quoted bare word
// (`'codex' exec x`, without `&`) is denied like the call it would be in bash; upgrade when the parser exposes quoting.
const isCodex = (c) => /^codex(\.ps1|\.m?js)?$/.test(c.name);

runGuard({
  name: 'codex-guard',
  rules: [{
    name: 'codex-direct',
    critical: true,
    check: ({ input }) => {
      const command = typeof input.tool_input?.command === 'string' ? input.tool_input.command : '';
      const { commands, unknown } = parse(command, input.tool_name === 'PowerShell' ? 'powershell' : 'sh');
      const direct = commands.some((c) => { const argv = isCodex(c) ? c.argv : wrapped(c); return argv !== null && runsModel(argv); });
      // A part the parser could not read (env --, sudo, ssh ...) that still names codex fails closed.
      if (!direct && !(unknown && MENTIONS_CODEX.test(command))) return null;
      return {
        verdict: 'deny',
        reason: 'Codex runs only through the codex-audit wrapper, which adds the Windows no-prompt flags (unelevated sandbox, approval never, PATH without WindowsApps).',
        recover: `run node "${WRAPPER}" <the same codex exec arguments> with stdin closed (bash: add < /dev/null; PowerShell: pipe $null into it); set KAIZEN_CODEX_SECOND_HOME for the second account; for a review, pass a review brief.`,
      };
    },
  }],
});
