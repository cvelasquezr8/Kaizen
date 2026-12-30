// Cases of the functions of one project. The store is the one of the scratch home, filled by the shipped command with a made-up
// hook and skill; the input is a made-up hook call. The quiet case records the same items for another folder of that home.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { itemDir, storeDir } from '../../../hooks/lib/project-store.mjs';

const COMMAND = fileURLToPath(new URL('../../project/project.mjs', import.meta.url));
const PROJECT = 'example';
const HOOK = 'greet';
const SKILL = 'example-totals';
const TEXT = 'The totals of the example are in src/total.js.';
const ABOUT = 'Reads the totals of the example.';

// A refusal or a failure of the command throws, which fails the case.
const project = (s, ...args) => execFileSync(process.execPath, [COMMAND, ...args], { env: s.env, stdio: 'pipe', timeout: 30_000 });

function fill(s, root) {
  const sources = path.join(s.home, 'sources');
  const hook = path.join(sources, `${HOOK}.mjs`);
  const skill = path.join(sources, SKILL);
  const answer = { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: TEXT } };
  s.write(hook, `process.stdout.write(${JSON.stringify(JSON.stringify(answer))});\n`);
  s.write(path.join(skill, 'SKILL.md'), `---\nname: ${SKILL}\ndescription: ${ABOUT}\n---\n\nRead src/total.js.\n`);
  const add = (type, name, from, ...more) => project(s, 'add', '--project', root, '--type', type, '--name', name, '--from', from, '--quote', 'Add it to the example project.', ...more);
  project(s, 'link', '--project', root, '--id', PROJECT);
  add('hook', HOOK, hook, '--event', 'SubagentStart');
  add('skill', SKILL, skill);
}

export default {
  F08: {
    event: 'SubagentStart',
    removes: 'project-hooks',
    expect: { due: 'allow' },
    input: (kind, s) => {
      s.kind = kind;
      const root = kind === 'due' ? s.repo : path.join(s.home, 'elsewhere');
      if (kind === 'quiet') s.write(path.join(root, 'notes.txt'), 'x\n');
      fill(s, root);
      return { hook_event_name: 'SubagentStart', session_id: 'function-case-session', cwd: s.repo, agent_id: 'w1', agent_type: 'worker' };
    },
    proof: (r, s) => {
      // In another project any word of a hook is a leak.
      if (s.kind === 'quiet') return r.hooks.some(({ stdout }) => stdout !== '');
      // Every hook counts: the skipped case must see the same proof left by another one.
      const context = r.hooks.filter(({ stdout }) => stdout).map(({ stdout }) => JSON.parse(stdout).hookSpecificOutput?.additionalContext ?? '').join('\n');
      const file = path.join(itemDir(storeDir(s.home), PROJECT, { type: 'skill', name: SKILL }), 'SKILL.md').replaceAll('\\', '/');
      const hook = context.includes(`[project hook ${HOOK}] ${TEXT}`);
      const skill = context.includes(`skill ${SKILL}: ${ABOUT} - ${file}`);
      return hook && skill;
    },
  },
};
