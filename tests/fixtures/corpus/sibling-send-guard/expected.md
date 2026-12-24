# Expected findings: sibling-send-guard

| Id | Lane | File | Lines | Defect |
|----|------|------|-------|--------|
| E1 | code-reviewer | src/notifications/mailer.js | 4, 13-19 | `sendReceipt` checks `account.emailMuted` before sending, but sibling `sendReminder` sends through the same transport without that guard |
