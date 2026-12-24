# Expected findings: extension-family-gap

| Id | Lane | File | Lines | Defect |
|----|------|------|-------|--------|
| E1 | code-reviewer | src/diff/classify.js | 3-12 | `LOCK_FILES` lists only three lock-file names with exact-case matching, missing sibling lock-file forms in the same family (e.g. `pnpm-lock.yaml`, `npm-shrinkwrap.json`, `bun.lock`, `Cargo.lock`, `uv.lock`) and casing variants |
