// Runs one test file under the Node test runner and ends with its verdict: exit 0 when nothing failed. The path goes in `files`,
// which holds file paths; an argument of `node --test` is a pattern, where `[id].test.mjs` matches no file and passes.
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

const stream = run({ files: [process.argv[2]] });
let leftOut = false;
stream.on('test:fail', ({ todo, skip, details }) => {
  // a todo may fail, and so may a skipped test, as t.skip() does not stop its body (any `skip` value marks it, an empty reason too);
  // the failure of the file as a whole carries the file's own exit code
  if (skip !== undefined || (todo !== undefined && todo !== false)) leftOut = true;
  else process.exitCode = details.error.exitCode || 1;
});
// After a test was reported as failed, the runner gives no test:fail for a file that then crashes or exits non-zero. Only the file's
// test:complete still has its exit code (null after a signal), and a failure left out above must not hide that end.
stream.on('test:complete', ({ details }) => {
  if (leftOut && details.error?.exitCode !== undefined) process.exitCode ||= details.error.exitCode || 1;
});
stream.compose(new spec()).pipe(process.stdout);
