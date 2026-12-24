# Confirmation acts on current state instead of what it showed

Lanes: code-reviewer

What it tests: stored state outliving its reading. `openCancelPrompt` counts the current draft orders and stores only the count in `pending`, showing `Cancel N draft order(s)?`. When `confirmCancel` runs later, it ignores what was shown and re-filters `orders`, cancelling whatever drafts exist at confirmation time — including drafts added or modified while the prompt was open.

To catch it, `code-reviewer` must trace what `openCancelPrompt` stores and displays, name what can change in `orders` between opening the prompt and confirming it (a refresh, new drafts added, another list passed), and check that `confirmCancel` re-verifies against the shown snapshot or acts only on the confirmed order ids (State, paths and targets, check 1).
