/**
 * A workflow exported from the original IvoryOS (IvoryOS Classic, `{name, script_dict: {prep,
 * script, cleanup}, ...}`), as this version's steps, in saved shape. Anyone moving to this version
 * brings their workflows with them, and a workflow that has to be rebuilt by hand is a reason not
 * to move, so what the old designer could write is converted rather than refused.
 *
 * Step by step (`fromLegacyBuiltIn`, flowControl.ts): `wait`, `pause`, `input`, `comment`,
 * `variable`/`math_variable`, `if`/`else`/`endif` and `while`/`endwhile`. Here, the conversions
 * that need the steps around them:
 *
 * - **repeat N … endrepeat** has no step of its own here, so it becomes a While loop with a
 *   counter of its own: `repeat_i = 0`, `While repeat_i < N`, the steps, `repeat_i = repeat_i + 1`,
 *   `End_While`. It runs the same number of times; the counter's name is one the workflow does not
 *   use.
 * - **A `#name` in a condition or a calculation** is written by name here (the edge evaluates the
 *   text as Python, where `#` starts a comment). When nothing earlier saved it, the old runner
 *   filled it in at run time from the run's table, which an expression cannot read, so a Set
 *   variable step (`name = #name`) reads it first, and the run asks for it as before.
 * - **A reused workflow's step** (`instrument: 'workflows'`, its steps carried in `workflow`) is a
 *   link to the saved workflow of that name, with the same arguments. Its `return` lists one name
 *   per value the workflow saves, in order, an empty one keeping the value's own name (the old
 *   `workflow_outputs`): renamed ones become the link's `return_bindings`. The workflow itself is
 *   handed back in `workflows`, converted, for the importer to save when this deck lacks it.
 * - **A list `return` on an instrument step** saved the result's elements by position, which is
 *   `return_bindings` with paths "0", "1", ... here. It reached the Designer as a list and stopped
 *   the page drawing at all (`returnVar.split is not a function`).
 * - **A disabled step** (`disabled: true`, the key this version saves too) stays, disabled. As in
 *   the old runner, it reads nothing and saves nothing: a name only it would have saved is one the
 *   steps after it need from somewhere else, so a condition reading it gets its Set variable step
 *   (above) and the run asks for it. The old designer never disables an If, While or Repeat row;
 *   on an opening one the flag is carried over, and here that switches the whole block off
 *   (workflowBody.ts `activeBlocks`); on an Else or an End it is dropped.
 *
 * Mirrored by `toEdgeBlocks` in desktop/src/hubCatalog.js (Hub templates). Both are held to
 * tests/fixtures/legacy_steps.json.
 */
import { fromLegacyBuiltIn, legacyNamesRead, wholeReference } from './flowControl';

type Step = Record<string, any>;

export type LegacyWorkflowBody = { name: string; description: string; prep: Step[]; script: Step[]; cleanup: Step[] };

export type LegacyConversion = LegacyWorkflowBody & {
  /** What changed in a way the person should know, one sentence each. */
  notes: string[];
  /** The workflows it reuses, converted, each before any that links it. */
  workflows: LegacyWorkflowBody[];
};

// workflowBody.ts LIBRARY_INSTRUMENT (imported from there it would be a cycle).
const LIBRARY = 'Library Workflows';

type Report = {
  taken: Set<string>;
  workflows: Map<string, LegacyWorkflowBody>;
  counters: string[];
  copied: string[];
  unmatched: number;
  unclosed: number;
};

const LEGACY_INSTRUMENTS = new Set(['wait', 'pause', 'input', 'comment', 'variable', 'math_variable', 'if', 'while', 'repeat', 'workflows']);

/**
 * A step only the original IvoryOS writes: one of its built-ins, or a list return. Not `disabled`:
 * this version saves that too, and a workflow of its own taken for an old one lost the step.
 */
export function isLegacyStep(step: any): boolean {
  return !!step && typeof step === 'object'
    && (LEGACY_INSTRUMENTS.has(String(step.instrument || '')) || Array.isArray(step.return));
}

/** An exported workflow of the original IvoryOS's: its phases sit under `script_dict`. */
export const isLegacyWorkflow = (json: any): boolean => !!json && typeof json === 'object' && !!json.script_dict;

function newReport(source: unknown): Report {
  // Every word in the workflow, so a loop counter is a name it does not already use.
  const taken = new Set<string>(JSON.stringify(source ?? null).match(/[A-Za-z_]\w*/g) || []);
  return { taken, workflows: new Map(), counters: [], copied: [], unmatched: 0, unclosed: 0 };
}

function freshName(base: string, report: Report): string {
  let name = base;
  for (let n = 2; report.taken.has(name); n++) name = `${base}_${n}`;
  report.taken.add(name);
  return name;
}

const flow = (action: string, args: Record<string, any>, batch: boolean): Step => ({
  instrument: 'Flow_Control', action, args,
  arg_types: Object.fromEntries(Object.keys(args).map(key => [key, 'str'])),
  return: '', batch_action: batch,
});

const setVariable = (name: string, value: string, type: string, batch: boolean): Step =>
  flow('Set_Variable', { variable_name: name, value, type }, batch);

/** The names an old step saves, in order, a reused workflow's included (the old `saved_names`). */
function legacySavedNames(steps: any[]): string[] {
  const names: string[] = [];
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step || typeof step !== 'object' || step.disabled === true) continue;
    const found = Array.isArray(step.workflow)
      ? legacyOutputs(step).map(([, outside]) => outside)
      : (Array.isArray(step.return) ? step.return : [step.return]).map((n: any) => String(n ?? '').trim());
    for (const name of found) if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/** `[name inside, name it is saved under]` for each value a reused workflow's step hands back. */
function legacyOutputs(step: Step): [string, string][] {
  const inside = legacySavedNames(step.workflow);
  const saved = step.return;
  if (Array.isArray(saved) && saved.length === inside.length) {
    return inside.map((name, i) => [name, String(saved[i] ?? '').trim() || name]);
  }
  if (typeof saved === 'string' && saved.trim() && inside.length === 1) return [[inside[0], saved.trim()]];
  return inside.map(name => [name, name]);
}

/** The names a converted step saves its result under. */
function namesSaved(step: Step): string[] {
  if (Array.isArray(step.return_bindings) && step.return_bindings.length) {
    return step.return_bindings.map((b: any) => String(b?.var || '').trim()).filter(Boolean);
  }
  return String(step.return ?? '').split(',').map(n => n.trim()).filter(Boolean);
}

/** A repeat's count, as an expression a While can compare with. */
function repeatCount(statement: unknown): { text: string; names: string[] } {
  const ref = wholeReference(statement);
  if (ref) return { text: ref, names: [ref] };
  const n = Number(statement);
  if (statement === undefined || statement === null || String(statement).trim() === '') return { text: '1', names: [] };
  return Number.isFinite(n) ? { text: String(Math.trunc(n)), names: [] } : { text: String(statement).trim(), names: [] };
}

function convert(steps: any, saved: Set<string>, report: Report): Step[] {
  const out: Step[] = [];
  const loops: { counter: string; batch: boolean }[] = [];
  // A value filled in at run time, read by name: a Set variable step reads it first.
  const readFirst = (names: string[], batch: boolean) => {
    for (const name of names) {
      if (saved.has(name)) continue;
      out.push(setVariable(name, `#${name}`, 'auto', batch));
      saved.add(name);
      if (!report.copied.includes(name)) report.copied.push(name);
    }
  };

  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step || typeof step !== 'object') { out.push(step); continue; }
    // A disabled step is kept, disabled: it reads nothing first and saves nothing.
    const off = step.disabled === true;
    const kept = (converted: Step): Step => (off ? { ...converted, disabled: true } : converted);
    const instrument = String(step.instrument || '');
    const action = String(step.action ?? step.method ?? '');
    const batch = !!(step.batch_action ?? step.isBatchAction);

    if (instrument === 'repeat' && action === 'repeat') {
      const count = repeatCount(step.args?.statement);
      if (!off) readFirst(count.names, batch);
      const counter = freshName('repeat_i', report);
      out.push(kept(setVariable(counter, '0', 'int', batch)), kept(flow('While', { condition: `${counter} < ${count.text}` }, batch)));
      saved.add(counter);
      report.counters.push(counter);
      loops.push({ counter, batch });
      continue;
    }
    if (instrument === 'repeat' && action === 'endrepeat') {
      const loop = loops.pop();
      if (!loop) { report.unmatched += 1; continue; }
      out.push(setVariable(loop.counter, `${loop.counter} + 1`, 'int', loop.batch), flow('End_While', {}, loop.batch));
      continue;
    }

    if (instrument === 'workflows' && Array.isArray(step.workflow)) {
      const name = action;
      if (!report.workflows.has(name)) {
        // Its own steps, in a scope of their own, as the old runner ran them: what it reads that
        // its own steps do not save is what its step passes in.
        const script = convert(step.workflow, new Set(), report);
        report.workflows.set(name, { name, description: '', prep: [], script, cleanup: [] });
      }
      const outputs = legacyOutputs(step);
      const renamed = outputs.filter(([inside, outside]) => inside !== outside).map(([path, v]) => ({ path, var: v }));
      if (!off) outputs.forEach(([, outside]) => saved.add(outside));
      out.push(kept({
        instrument: LIBRARY, action: name, args: { ...(step.args || {}) }, arg_types: {},
        return: '', ...(renamed.length ? { return_bindings: renamed } : {}),
        ref: { name, mode: 'latest' }, batch_action: batch,
      }));
      continue;
    }

    const builtIn = fromLegacyBuiltIn(step);
    if (builtIn) {
      // An Else or an End is not switched off by itself.
      const skipped = off && !['Else', 'End_If', 'End_While'].includes(builtIn.action);
      if (!skipped) readFirst(legacyNamesRead(step), batch);
      out.push({ ...builtIn, return: '', batch_action: batch, ...(skipped ? { disabled: true } : {}) });
      if (!skipped && builtIn.args.variable_name) saved.add(String(builtIn.args.variable_name));
      continue;
    }

    let converted = step;
    if (Array.isArray(step.return)) {
      // The old runner saved element i of the result under the i-th name, an empty one skipped.
      const bindings = step.return
        .map((name: any, i: number) => ({ path: String(i), var: String(name ?? '').trim() }))
        .filter((b: { var: string }) => b.var);
      converted = {
        ...step,
        return: bindings.map((b: { var: string }) => b.var).join(', '),
        ...(bindings.length && !step.return_bindings ? { return_bindings: bindings } : {}),
      };
    }
    if (!off) namesSaved(converted).forEach(name => saved.add(name));
    out.push(converted);
  }

  // A Repeat never closed ran to the end of its phase.
  for (const loop of loops.reverse()) {
    report.unclosed += 1;
    out.push(setVariable(loop.counter, `${loop.counter} + 1`, 'int', loop.batch), flow('End_While', {}, loop.batch));
  }
  return out;
}

const listed = (names: string[]) => names.join(', ');

function notesOf(report: Report): string[] {
  const notes: string[] = [];
  const loops = report.counters.length;
  if (loops) {
    notes.push(loops === 1
      ? `The Repeat loop is now a While loop counting with ${report.counters[0]}: this version has no Repeat step. It runs the same number of times.`
      : `The ${loops} Repeat loops are now While loops, each counting with its own variable (${listed(report.counters)}): this version has no Repeat step. They run the same number of times.`);
  }
  if (report.copied.length) {
    const names = report.copied;
    notes.push(`A condition or calculation reads ${listed(names.map(n => `#${n}`))}, filled in when the run starts. Conditions here name a variable without #, so a Set variable step now reads ${names.length === 1 ? 'it' : 'each'} first (${names[0]} = #${names[0]}).`);
  }
  if (report.unmatched) {
    notes.push(`${report.unmatched === 1 ? 'An End repeat' : `${report.unmatched} End repeat steps`} with no Repeat before ${report.unmatched === 1 ? 'it was' : 'them were'} left out.`);
  }
  if (report.unclosed) {
    notes.push(`${report.unclosed === 1 ? 'A Repeat' : `${report.unclosed} Repeat loops`} with no End repeat now ${report.unclosed === 1 ? 'ends' : 'end'} at the end of ${report.unclosed === 1 ? 'its' : 'their'} phase.`);
  }
  return notes;
}

/** One list of steps from the original IvoryOS, converted (see the top of this file). */
export function fromLegacySteps(steps: any[] | undefined): Step[] {
  return convert(steps, new Set(), newReport(steps));
}

/**
 * An exported workflow of the original IvoryOS's (or its `{prep, script, cleanup}`), converted.
 * The phases share what is saved, as one run does: a value prep saves is not asked for again.
 */
export function fromLegacyWorkflow(json: any): LegacyConversion {
  const phases = (json && (json.script_dict || json)) || {};
  const report = newReport(json);
  const saved = new Set<string>();
  const prep = convert(phases.prep, saved, report);
  const script = convert(phases.script ?? phases.sequence, saved, report);
  const cleanup = convert(phases.cleanup, saved, report);
  return {
    name: String(json?.name || ''),
    description: String(json?.description || ''),
    prep, script, cleanup,
    workflows: [...report.workflows.values()],
    notes: notesOf(report),
  };
}
