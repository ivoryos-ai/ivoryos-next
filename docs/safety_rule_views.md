# Safety rules that can be read

**Status: preliminary results, recorded 2026-12. Nothing here is built.** The Safety page is unchanged; this is a
read-only mock-up and what was learned from it. Discussion: issue #116.

## The problem

The Safety page's Rules tab draws one card per rule, in file order. That works for ten rules. A real deck has far
more: three lab decks' rule files looked at for this hold 182, 86 and 62 rules. Nobody can read 182 cards and say
what the deck allows.

Per-field limits are not the problem. A limit is a safeguard on one input, and it is shown beside that input. It is
the logic rules (section 17a of `AGENTS.md`: `when` a call, `if` some clauses, `require` others) that need a
clearer form.

## What the rules are

The rules are many, but the ideas are few. In the 182-rule file:

| Kind | Rules | Reads as |
|---|---|---|
| The deck must be in a condition before a step ("arm is active", "gripper is empty") | 76 | 16 lines |
| A position must exist on the tray another argument names | 99 | 1 table |
| A reading must be in range ("shaker temperature at most 60") | 4 | 2 lines |
| Only while a switch a person sets is on | 3 | 3 lines |

The other two files split the same way. Two facts make a better view possible with no change to `safety.json`:

- Many rules require the same thing of different steps ("gripper is empty", for 11 steps).
- A state's `set_by` already says what each step *leaves*. Together with the rules, which say what a step *needs*,
  every step has a before and an after.

## The views

The mock-up is [`docs/design/safety-rule-views.html`](design/safety-rule-views.html): open it in a browser. It
shows a made-up bench (50 rules), and **Open a safety.json…** shows a real file from a deck's data folder instead;
the file is read in the page and sent nowhere. The pictures below are of the made-up bench.

### Steps × states (the preferred one)

One row per step, one column per state. A filled chip is the value the state must have before the step, a dashed
chip means only for some arguments, and an arrow is the value the step leaves. Down a column: everything that
needs the gripper empty. Along a row: everything one step needs and changes.

![Steps × states](design/safety-rule-views-grid.png)

### What must hold

Rules with an identical `require` are one line, with the steps it applies to as chips and any condition
("if tray = shaker") on the chip. A line opens to the rules and messages behind it. The position rules are one
table (tray value → positions, written `A1–C4 · 12`), and the step that differs from the rest is marked.

![What must hold](design/safety-rule-views-what-must-hold.png)

### One step

Everything about one call on one card: before (states and readings), arguments (limits and positions), after
(state changes). Limits and rules appear together here.

![One step](design/safety-rule-views-one-step.png)

### States

For each value of a state: which steps reach it, and which steps need it.

## How the grouping works

By the shape of each rule, with nothing configured (`analyse()` in the mock-up):

- Rules are merged when their `require` clauses are identical.
- A position rule is `require: arg in [list]` whose `if` compares *another* argument to a value (the tray). These
  are keyed by step, argument and tray argument, and rows of the table that say the same thing are merged.
- A state with no `read` and no `set_by` is a switch; rules conditioned on one are listed under it.
- A rule that fits no pattern is still shown, as a line of its own.

## Open

Nothing below is decided.

- **Build it into the Rules tab.** Proposed: Steps × states and What must hold replace the card list, and a cell or
  a line opens the existing rule editor. One step could also be shown from the Instruments page.
- **A limit that names its tray by another argument.** Over half the rules exist only because a limit cannot say
  "a position on the tray `source_tray` names". As limits they would be about 20 entries where there are 99 rules,
  and those fields would get the tray picker. This is a change to the format, separate from the views.
- **A configuration map**, later: a picture of the deck showing where things are (the arm, the balance, what each
  holds) with the current states drawn on it, as a visual layer over the same data. The grid is what such a view
  would be built on.
- **Checking a whole run before it starts** (issue #102). What each step needs and leaves is what makes it
  possible to walk a workflow's steps and find the one that would be refused.
