# Expected findings: stale-confirmation

| Id | Lane | File | Lines | Defect |
|----|------|------|-------|--------|
| E1 | code-reviewer | src/orders/batchCancel.js | 6-8, 11-18 | `openCancelPrompt` stores only the draft count shown to the user, and `confirmCancel` re-filters the current `orders` list without checking whether the drafts changed, so confirming cancels orders the user was never shown |
