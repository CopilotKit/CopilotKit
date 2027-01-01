# i-have-adhd

Shape output so a reader with ADHD can act on it: next action first, numbered steps, lists capped at 5, no preamble, a visible win at the end.

Vendored from [ayghri/i-have-adhd](https://github.com/ayghri/i-have-adhd) (MIT). The `write-cpk-docs` skill loads it as a writing filter for documentation pages.

## What it does

- **Leads with the next action.** The first line is something the reader can do now, not context.
- **Numbers multi-step work.** One bounded action per step. No "and then" twice in one step.
- **Caps lists at 5.** Longer lists split into do-now vs later, or must vs nice to have.
- **Restates state every turn.** The reader does not hold "we are on step 3 of 5" between messages.
- **Gives specific time estimates.** "About 15 minutes", not "a bit of work".
- **Makes wins visible.** Show what now works, in concrete terms.
- **Drops preamble and closers.** No "Great question", no "Hope this helps".

Invoke the skill with `/i-have-adhd`. Agents can also load it as a writing filter for a specific document, including when `write-cpk-docs` writes a page. In that case, it applies only to the target text and does not change the rest of the session.

## Usage

```
/i-have-adhd
```

Then every reply in the session follows these rules until you say "stop adhd mode" or "normal mode".

## Output

The same answer you would have gotten, reshaped: first line is the action, steps are numbered, the turn ends when the answer is done.
