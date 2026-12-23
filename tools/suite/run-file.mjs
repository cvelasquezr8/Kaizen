// Runs one test file under the Node test runner and ends with its verdict: exit 0 when nothing failed. The path goes in `files`,
// which holds file paths; an argument of `node --test` is a pattern, where `[id].test.mjs` matches no file and passes.
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

const stream = run({ files: [process.argv[2]] });
stream.on('test:fail', ({ todo, details }) => {
  // a todo may fail; the failure of the file as a whole carries the file's own exit code
  if (todo === undefined || todo === false) process.exitCode = details.error.exitCode || 1;
});
stream.compose(new spec()).pipe(process.stdout);
