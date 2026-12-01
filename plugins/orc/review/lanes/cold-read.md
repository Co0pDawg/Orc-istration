# Cold read

Scope: whether the change's own account of itself (commit messages, PR description, ticket brief) matches what the
diff does. Two agents run it: `review-cold-reader` describes the change from the diff and the code alone, never seeing
the account, and `review-verifier` in **cold-read mode** compares the two accounts, settles each discrepancy against the
code and grades the agreement. A reviewer who reads the author's description first tends to review the change the
author described; a reader who never sees it reviews the change that was made.

Findings carry the lane tag `[cold-read]`.

## The cold read

`review-cold-reader`'s report, in this shape:

```
BLIND: yes | no — <any intent seen outside the diff and the code: branch name, commit subjects, a description>
COLD READ
Summary: <two or three sentences: what the change does>
Behaviour:
- <one behaviour a caller, user or other system sees differently> — <file:line>
Failure paths and side effects:
- <what happens on error, empty or unusual input; writes, messages, calls to other systems> — <file:line>
No behaviour change (checked):
- <part> — <what was checked>
Rides along:
- <a part unrelated to the rest of the change> — <file:line>
Shared code:
- <an edited shared helper, config or schema, and the other consumers it affects> — <file:line>
```

Write `(none)` under an empty heading.

## The comparison

`review-verifier` in cold-read mode gets the cold read and the account: the commit messages, the PR description when
there is one, and the `BRIEF` path. It reads the account, then compares item by item. Each difference is one of:

| Kind | Meaning |
|---|---|
| `omission` | The diff does something the account does not mention: a behaviour, a failure path, a side effect, a part that rides along, an edit to shared code. |
| `contradiction` | The account says one thing and the diff does another, including "no behaviour change", "always", "never" or "every" claims the code does not bear out. |
| `unsupported` | The account claims work the diff does not contain. |

Settle each difference against the code before reporting it: the cold reader can be wrong too. A difference that comes
from a wrong cold read is dropped and counted.

**Coordination with `ticket-coverage`.** Your prompt says whether `ticket-coverage` ran. When it ran, every claim
about a spec item, in the PR description or the brief, is its finding, not this lane's: compare only the commit
messages and the claims that name no spec item. When it did not run, compare the whole account.

## Severity

| Difference | Severity |
|---|---|
| A `contradiction` of a safety claim: "no behaviour change", a guard, a permission or data boundary, a migration being reversible | `issue:` |
| Any other `contradiction`, and every `unsupported` claim | `warning:` |
| An `omission` that changes behaviour for another consumer of shared code, a failure path, stored or sent data, or what a user can see or do | `warning:` |
| An `omission` of a part that rides along with no such effect | `suggestion:`, with the question whether it belongs in this change |
| Any other `omission` | `suggestion:` |

**No PR description yet.** The review usually runs before the PR exists, when the account is commit subjects and
perhaps a brief. Subjects summarise; they are not expected to list failure paths and side effects. With no PR
description, every `omission` is a `suggestion:` at most, phrased as what the PR description must cover;
contradictions and unsupported claims keep their severity.

The usual fix is to the account (rewrite the PR description or commit message), unless the code is what is wrong; say
which in `Suggested fix:`.

## Grade

The verifier grades how far a reviewer can rely on the account, from the settled differences. When several rows
match, the lowest grade applies.

| Grade | When |
|---|---|
| `A` | No `issue:` or `warning:` difference; at most two `suggestion:` omissions. |
| `B` | No `issue:` difference, and one `warning:` or more than two `suggestion:` omissions. |
| `C` | Two or three `warning:` differences. |
| `D` | One `issue:` difference, or four or more `warning:` differences. |
| `F` | Two or more `issue:` differences, or the account describes a different change from the one the diff makes (often one written for an earlier state of the branch). |

A grade of `C` or worse means the account cannot stand in for reading the diff: the report says so, and the author
rewrites the description before the PR is opened (with no PR description yet, writes one that covers the findings). Anything but `A` means the account is not enough on its own to merge on.

## What not to report

- Code quality, bugs and missing tests: the other lanes own them. Report one only through the discrepancy it creates
  (the account says a case is handled and it is not).
- Wording, tone or length of the account. A longer description is not a better one.
