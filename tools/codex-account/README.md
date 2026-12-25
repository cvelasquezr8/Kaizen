# codex-account
Asks the local Codex what it knows about the rate limits of the default account, and prints what it found. No dependencies; Node 20+.

```
node tools/codex-account/probe.mjs
```
- What it does: starts `codex app-server` for the default Codex home (`CODEX_HOME`, else `.codex` under the home folder), sends the initialisation and the read `account/rateLimits/read`, then closes the server's input and, if the server stays, kills its process tree. It starts no model turn. The method is marked experimental by the vendor.
- The whole run has one limit of 6 seconds from the start of the server: the answer may take up to 5 seconds, the rest is for ending the server, and at the limit the probe prints its lines and exits whatever the state of the server.
- Read only: it never spends a reset credit, and the folder holds no call that does.
- The codex binary is found and started as `tools/codex-audit` does it (`KAIZEN_CODEX_BIN` picks one; a Windows npm shim is run through Node, never through a shell). It opens no login file, and it drops the server's stderr.
- It prints no value from the answer, only these lines:

```
process pid=<pid> ended=yes|killed|no
answered method=<method that answered, or none> ms=<time from the start of the server to the answer>
credits number=yes|no
windows primary=yes|no secondary=yes|no
failed reading=read|credits stage=initialize|read cause=<word>[ exit_code=<n>|signal][ rpc_code=<n>]
CODEX ACCOUNT PROBE DONE verdict=ok read=ok credits=readable consume=not-called
```
- `verdict=ok` needs an answer to the read, within the limit, whose count of reset credits is a number. A window that did not come does not change the verdict.
- Otherwise the last line is `CODEX ACCOUNT PROBE DONE verdict=fail consume=not-called` and the line before it, the `failed` line (printed only then), names the reading that failed, the request that was waiting (`stage`) and the cause. It never repeats a text of the server.

| `cause` | Meaning |
| --- | --- |
| `timeout` | No answer inside the limit. |
| `exit` | The server ended before answering; `exit_code` is its code, or `signal`. |
| `error-answer` | The server answered an error; `rpc_code` is its code when that is a whole number. |
| `bad-output` | A line that is not JSON, or an answer without the expected shape. |
| `no-credits` | The read answered and the count of reset credits is not a number. |
| `no-windows` | As `no-credits`, and a window is missing too. |

- `ended`: `yes`, the server ended by itself; `killed`, it was killed and has ended; `no`, it or something holding its pipes was left, so look for a leftover `codex app-server` process.
- Exit: `0` with either verdict, `1` when it could not run at all, with one line on stderr: `codex-account probe: could not run: cause=<word>`, where the word is `not_found` (no codex found), `bad_shim` (codex was found and how to run it could not be worked out) or `spawn_failed` (the start failed; followed by ` code=<system error code>` when there is one). The text of the error is not printed.

Test: `node --test tools/codex-account/probe.test.mjs`. No test starts Codex: `fake-app-server.mjs` is a stand-in that plays the behaviour named by its argument, for the runs with a process (a good answer, an early exit, an error, silence, a server that has to be killed).
