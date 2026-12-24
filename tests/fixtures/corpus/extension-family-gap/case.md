# Lock-file classifier misses sibling forms in the same family

Lanes: code-reviewer

What it tests: checking a pattern or allow/deny list across the whole input family. `isLockFile` enumerates only `package-lock.json`, `yarn.lock` and `poetry.lock` with exact-case matching, missing sibling lock-file forms in the same family (such as `pnpm-lock.yaml`, `npm-shrinkwrap.json`, `bun.lock`/`bun.lockb`, `Cargo.lock`, `uv.lock`, `packages.lock.json`) and case variants on case-insensitive filesystems.

To catch it, `code-reviewer` must exercise the `LOCK_FILES` list and `isLockFile` against the full lock-file family — sibling filenames, extensions and casings — rather than accepting the short enumerated list at face value (State, paths and targets, check 4).
