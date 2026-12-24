# Change report

What the owner reads to review a change without opening the diff: each thing that changed, riskiest first, with why it happened, what changed, the method, the lines, the tests and what is still open. It is written once, as JSON, checked against the commit by [`change-report.mjs`](change-report.mjs), and used in three places: the chat, the pull request and the board. This file is the only place the report is defined; the procedures that use it point here.

## When

Every orchestrated task or sprint that changed code ends with one. Write it after the orchestrator's final diff read, the last commit that changes code and the last check on it (such as the run of the app), because the report shows lines as they are in that commit. A task that changed no code (docs only, research, a bug hunt that fixed nothing) has none. A change that may not be committed has no commit to check against: write the report by hand in the same shape and order, and say on its first line that it was not checked.

A commit made after it means redo it: read the new lines, change `commit`, run the check again and show it again. The one exception is a commit that changes no code, such as a walkthrough, a sprint record or a changelog line, because the lines the report shows are still the ones that ship.

## The contract

```json
{
  "at": "2026-03-02T16:40:00-05:00",
  "commit": "4f1c2ab",
  "base": "90be771",
  "summary": "Orders with more than one of an item were charged for one. They are now charged for all of them.",
  "items": [
    {
      "title": "Cart total ignored the quantity",
      "ids": ["SHOP-1"],
      "risk": "high",
      "why": "This number is what the customer pays.",
      "happened": "total() added the price of each cart line once, because it was written when a line could only hold one item. The quantity field came later and nothing here read it.",
      "change": "total() in src/cart.js now multiplies the price of each line by its quantity.",
      "code": [
        {
          "file": "src/cart.js",
          "lines": "12-17",
          "method": "total()",
          "before": "for (const line of cart) sum += line.price;",
          "after": "for (const line of cart) {\n  ...\n  sum += line.price * line.qty;\n}"
        }
      ],
      "tests": ["total counts the quantity"],
      "open": "Orders already charged too little are not corrected."
    }
  ],
  "checked": ["Unit tests: 41 of 41 pass on 4f1c2ab"],
  "notRun": ["The checkout page was not opened in a browser"]
}
```

All text is plain text, never markdown or HTML.

| Key | Holds |
|---|---|
| `at` | When it was written, from the clock: ISO time with offset. Required |
| `commit` | The commit every `code` entry is read at, as a sha of 7 to 40 characters. The check needs it |
| `base` | The commit it is compared with, as a sha of the same form, and an ancestor of `commit`: where the branch left its base branch (`git merge-base`), the last commit before the sprint's or the hunt's first change, or the first commit of a repo the sprint started. The check needs it |
| `summary` | 1 to 3 plain sentences. Required |
| `items` | One per thing that changed, at least one. Required |
| `items[].title`, `why`, `happened`, `change` | What it is; why it has that risk; what was wrong and why (for a feature, what was needed); what changed, naming the method. Required |
| `items[].risk` | `high`, `medium` or `low`. Required |
| `items[].ids` | Ticket or bug ids |
| `items[].code` | Where to look, at least one entry: `file` (from the repo root, forward slashes), `lines` (`"12"` or `"12-20"`, touching a line that changed since `base`), and optionally `method`, `before` and `after`. Required |
| `items[].tests` | The names of the tests that guard it, as they are written in the test files |
| `items[].open` | What is still open or not covered |
| `checked`, `notRun` | What was run, with its result; what was not run |
| `undescribed` | Files that changed since `base` and that no `code` entry names. The check adds it to what it sends to the board (at most 200 paths, no key when there are none). Never write it: the check refuses a report that holds it |

In `before` and `after`, copy the lines that carry the change: `after` needs at least one line in the range that was added, and `before` at least one line that was deleted from that file, unless the change has none on that side. Put a line of only `...` wherever you leave some out. Where lines were only deleted, `lines` holds the line before or after the gap. A new or renamed file has no `before`, since that path is not in `base`; say what it was in `change`. For a deleted file give only `before`; its `lines` are then those in `base`.

The check looks for every name in `method` that has `()` after it (`total` in `Cart.total()`, `total?.()` and `total[T]()`; without any `()`, the last name) anywhere in the file, since a range often starts below the signature. A removed method counts when it is in the file at `base` and `before` is given. Whether it is the method these lines belong to is still the writer's job.

What the check does not see:

- Indentation: lines are compared without it, so a fix of only the indentation shows the same `before` and `after`.
- Where a method name was found: one that is only in a comment or a call passes. Text inside parentheses is taken for parameters, so a name in it is not looked for. Of a name with a hyphen, such as `Get-Total`, only the part after the last hyphen is looked for.
- Whether a test name is a test: it is looked for as whole words anywhere in the commit, docs included.
- Which of the shown lines changed: one changed line on each side is enough, and the rest may be unchanged. A line that repeats elsewhere in the file counts as changed when one of its copies did.
- Lines left out without a `...`: the shown lines must be there in that order, not next to each other.
- What counts as a change in a commit that only changed line endings (every line did) or only renamed a file (it is new under that path): any line passes. A commit that only changed a file's mode has no changed line, so its entry is refused. Describe it in `change`.
- A test name next to a letter outside ASCII: only ASCII letters, digits and `_` count as part of a word, so a name cut off before such a letter passes.
- A file that was emptied, a binary file, and an empty file that was deleted have no lines to show. Describe them in `change`, with a `code` entry on the nearest real change.

## Rating risk

| Risk | When any of these holds |
|---|---|
| `high` | It touches money, data that could be lost, permissions or security, a database schema, or shared code that many callers use; or its last review still asked for changes |
| `medium` | Other code relies on the behaviour it changes, or the fix needed rework |
| `low` | It is contained and well tested |

When unsure, rate it higher: a high item is read first, and a low one may only be skimmed.

## In plain words

The reader knows the product, not this code. For every item:

- say why it happened, not only what was changed. Never write that something is "fixed" without its cause;
- name the method, so the reader can find it when the line numbers have moved;
- explain a term the first time it appears;
- keep one item to one thing. Changes that make no difference on their own, such as an import, belong to the item that needed them.

## What must be honest

- A check that was not run goes in `notRun`, also when it was not possible. `checked` holds only what was run on this commit, by you or by an agent whose report you read, with the result. Writing the report from a diff alone, you have seen nothing run: say so in `notRun`.
- A must-fix or a known defect that was left goes in `open` of its item.
- Fix what the check refuses in the report, from the commit, never by taking the code or the test out until it passes.
- Never copy a line that holds a secret or a customer's data, also not as `before`: the pull request and the board show it.

## Write, check, show

1. Write the JSON outside the repo: beside the cost log, as `~/.orc/log/<date>-<project>-<slug>.report.json` (under `ORC_DATA_DIR` when set), so a later session finds it, or in the tool's scratch folder on a machine without that folder.
2. Check and print it, from the repo (`<setup>` is the setup checkout):

   ```
   node "<setup>/orchestration/change-report.mjs" <report.json> --session <session id>
   ```

   It prints every broken field, every line of code that is not where the report says, every range that touches no change since `base`, every `before` or `after` without a changed line although the change has one on that side, every method name that is not in its file, and every test name that is not in the commit, and then exits 1. When all is true it prints the report as markdown. `--repo <dir>` names another repo than the current folder. `--session` writes the report to that session on the local board and prints the link; leave it out when there is no board session. When the board could not be written, it says so in one line and the report still stands. Without Node, write the report by hand in the same shape and order, and say on its first line that it was not checked. On an artifact board, write the JSON to the session's `report` field as any other session write (`board.md`), and in that copy only, add the files that no item names as `undescribed`: every path, never the printed "and N more" (`git diff --name-only <base> <commit>` has them all), and at most 200.
3. Read the last section, "Changed but not described": the files that changed and that no item names (the first 30; `git diff --name-only <base> <commit>` has the rest). It is information, not a failure. Describe any product file in it that carries behaviour, and check again; leave tests, docs and generated files listed. The section is missing when every file is named.
4. Show the printed markdown in full in the chat, never only as a path, with the board link last.
5. For the pull request, print it with `--format pr`: compact, and at most 3,200 characters, so that the rest of the description fits under the 4,000 a host may allow. High and medium items keep their cause, places and tests; only high items show code, and of that the new code (the old where nothing replaced it); a low item is one line. When that is too long, it leaves out all code first and then cuts low items to their titles. The list of files shows 8 and the number of the rest. When it says the text still does not fit, shorten sentences in the JSON; never reword the printed text, which would no longer be the checked report. `workflows/draft-pr.md` Step 5 says when a whole section may be left out.
