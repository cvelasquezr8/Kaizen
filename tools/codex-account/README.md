# codex-account
Asks the local Codex what it knows about the rate limits of the default account, and prints what it found. No dependencies; Node 20+.

```
node tools/codex-account/probe.mjs
```
- What it does: starts `codex app-server` for the default Codex home (`CODEX_HOME`, else `.codex` under the home folder), sends the initialisation and the read `account/rateLimits/read`, then closes the server's input and checks that the process it started has ended. It starts no model turn. The method is marked experimental by the vendor.
- Read only: it never spends a reset credit, and the folder holds no call that does.
- The codex binary is found and started as `tools/codex-audit` does it (`KAIZEN_CODEX_BIN` picks one; a Windows npm shim is run through Node, never through a shell). It opens no login file, and it drops the server's stderr.
- It prints no value from the answer, only these lines:

```
process pid=<pid> ended=yes|no
answered method=<method that answered, or none> ms=<time from the start of the server to the answer>
credits number=yes|no
windows primary=yes|no secondary=yes|no
failed reading=read|credits reason=no-answer|error-answer|not-a-number
CODEX ACCOUNT PROBE DONE verdict=ok read=ok credits=readable consume=not-called
```
- `verdict=ok` needs an answer to the read, within 6 seconds, whose count of reset credits is a number. A window that did not come does not change the verdict.
- Otherwise the last line is `CODEX ACCOUNT PROBE DONE verdict=fail consume=not-called` and the line before it, the `failed` line (printed only then), names the reading that failed.
- `ended=no` means the server was still running after its input was closed and the started process was killed; look for a leftover `codex app-server` process.
- Exit: `0` with either verdict, `1` when it could not run at all (no codex found, or it cannot be started), with the reason on stderr.

Test: `node --test tools/codex-account/probe.test.mjs` (pure parts only: no process is started).
