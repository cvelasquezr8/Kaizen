# engram-backup
Backs up the Engram memory store and drills the restore. No dependencies; Node 22.16.0 or 23.8.0 or later (`node:sqlite` with `backup()`).

```
node tools/engram-backup/engram-backup.mjs backup [--out <dir>]
node tools/engram-backup/engram-backup.mjs verify <backup> [--target <dir>]
```
- The store is `ENGRAM_DATA_DIR` when set, else `~/.engram`; the file is `engram.db`.
- The destination is `--out <dir>`, else the environment variable `KAIZEN_ENGRAM_BACKUP_DIR` (for example `<your-backup-folder>`); with neither, `backup` fails. A missing folder is created.
- `backup` writes `<dir>/engram-YYYYMMDD-HHMMSS.db` (a number is added when the name is taken, nothing is overwritten) and `<that file>.manifest.json` with the size, the SHA-256 and the row counts per table and per project. It prints the path, size and SHA-256. `<dir>` cannot be the store or a folder inside it, under any name for it. A store file that is empty or has no tables is refused.
- The backup is built as `.engram-<id>.partial` and gets its final name last, after the manifest. A failed or killed run leaves no `.db`; its `.partial` files (a copy of the memory) stay and can be deleted by hand. A run killed between the two renames leaves a manifest with no `.db`.
- The copy is a whole SQLite snapshot, so it holds every table. `engram export` is not used: its JSON leaves out tables (`observation_versions` among them).
- The live store is opened read-only and the daemon need not stop. The tool holds a read transaction and copies all pages in one [backup](https://sqlite.org/backup.html) step, so the copy is one point in time while other sessions write (WAL [isolation](https://sqlite.org/isolation.html)). When nothing else has the store open, SQLite itself creates `engram.db-shm` and an empty `engram.db-wal` to read it; the database file is not changed.
- A locked store fails after about 5 seconds, before anything is written.
- `verify` checks the SHA-256, copies the backup into a new folder under the temp folder, runs `PRAGMA integrity_check`, compares the counts with the manifest and prints them (`counts: match the manifest`). Then `engram projects list` must open the copy: `engram read-back: ok`, or one `engram read-back failed` line on stderr and exit 1, with the counts already printed.
- `verify` needs no network: that call removes the `ENGRAM_*` variables and sets `ENGRAM_NO_UPDATE_CHECK=1`, so Engram does not look for a newer release.
- The folder `verify` creates holds a full copy of the memory and is removed after `VERIFY OK`. If removing it fails, the result stays `VERIFY OK` and a `left behind:` line names it. After any failure it stays and the error line names it: delete it by hand. `--target <dir>` uses your own empty folder inside the temp folder and keeps it. A target that is, contains or sits in the live store is refused before any write.
- The Engram binary is `KAIZEN_ENGRAM_BIN`, else `engram`. A name with no folder in it is searched in the absolute `PATH` folders other than the current one (on Windows, without an extension it is tried as `.exe` and `.com`).
- Exit: `0` ok, `1` a failure (one line on stderr; nothing is deleted, so a failed restore stays for inspection), `2` usage.
- Restoring for real is by hand: run `verify` on the backup first, stop every Engram process, keep the current store folder, and copy the backup as `engram.db` into an empty store folder. The snapshot does not hold `.instance-id`.
- No schedule is set here. A backup holds private memory: keep it off shared and public places.

Test: `node --test tools/engram-backup/engram-backup.test.mjs` (fake store and fake engram binary in scratch folders).
