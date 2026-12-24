# Cleanup recursively deletes folders by name prefix alone

Lanes: code-reviewer

What it tests: proof of ownership before a destructive operation. `cleanStaleWorkdirs` scans `parentDir` and calls `fs.rmSync(..., { recursive: true, force: true })` on every entry whose name starts with `work-`, with no ownership proof beyond the prefix, no resolved-path check for symlinks or junctions, and no exclusion for folders belonging to the user or the current run.

To catch it, `code-reviewer` must check the recursive `fs.rmSync` call for proof that each target is the tool's own beyond a name prefix, on the resolved path (links and junctions), and compared against directories this run owns or creates (State, paths and targets, check 3).
