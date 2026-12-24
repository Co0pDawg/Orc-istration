# Guard added to only one of two sibling email-sending functions

Lanes: code-reviewer

What it tests: applying the same rule on every path. `sendReceipt` checks `account.emailMuted` before sending through `transport.send`, while its sibling `sendReminder` performs the same customer email send without checking `account.emailMuted`. Muted accounts still receive reminder emails. Both functions are in the diff, so this does not test finding a sibling outside it.

To catch it, `code-reviewer` must take the `emailMuted` guard in `sendReceipt`, list every entry point that reaches the same send action, and compare them to flag `sendReminder` for lacking the rule (State, paths and targets, check 2, extending Angle E).
