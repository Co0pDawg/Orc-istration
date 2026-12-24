# Expected findings: prefix-sweep-delete

| Id | Lane | File | Lines | Defect |
|----|------|------|-------|--------|
| E1 | code-reviewer | src/tasks/cleanup.js | 6-10 | `cleanStaleWorkdirs` recursively deletes every entry starting with `work-` with no ownership proof beyond the prefix, no resolved-path check for symlinks/junctions, and no guard against deleting user or active-run folders |
