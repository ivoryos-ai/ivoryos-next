/**
 * Conversion between the editor's `SequenceBlock[]` and the saved "legacy IvoryOS" workflow JSON,
 * plus the copy/link reuse helpers built on top of it.
 *
 * This lives in shared-ui because the same conversion was previously written out three times —
 * `formatBlocks`/`migrateBlocks` in the Edge Designer, again in the Cloud sequence editor, and a
 * third partial copy in the Library page's `mapScriptToBlocks`. AGENTS.md section 3 records that
 * this family of duplicated Designer logic has already drifted out of sync twice. Reuse makes the
 * cost of drift much higher than it used to be: if the two apps disagree about what a saved block
 * means, they disagree about what a shared protocol does.
 */

import type { SequenceBlock } from './WorkflowEditor';
import { flowControlSchema, fromLegacyBuiltIn, isFlowControlInstrument, isSetVariable, setVariableReads } from './flowControl';
import { fromLegacySteps, isLegacyStep } from './legacyWorkflow';

export const LIBRARY_INSTRUMENT = 'Library Workflows';

/** A block in the saved JSON (`{instrument, action, args, ...}`), as written by `toSavedBlocks`. */
export type SavedBlock = Record<string, any>;

export type SavedWorkflowBody = {
  name?: string;
  description?: string;
  prep?: SavedBlock[];
  script?: SavedBlock[];
  sequence?: SavedBlock[];
  cleanup?: SavedBlock[];
  version?: number;
  body_hash?: string;
  updated_at?: number;
  [key: string]: any;
};

/** How a saved workflow was brought into another workflow. See `reuseWorkflow`. */
export type ReuseMode = 'copy' | 'link';

let blockCounter = 0;

export function newBlockId(): string {
  // Date.now() alone collides when a copy inlines a dozen blocks inside the same millisecond, and
  // duplicate ids make react-beautiful-dnd silently drop rows. The counter makes it total.
  blockCounter += 1;
  return `block-${Date.now()}-${blockCounter}-${Math.random().toString(36).slice(2, 9)}`;
}

// --- disabled steps -----------------------------------------------------------------------------

/**
 * A step switched off with "Disable step": `isHidden` on the canvas, `disabled` in the saved JSON
 * (the key IvoryOS Classic uses).
 *
 * A disabled step is not part of the workflow until it is switched on again. It is kept, saved and
 * shown, and nothing else sees it: no run, no preview, no `#name` scan, no validation, no list of
 * what the workflow saves. So a `#name` only a disabled step reads asks for nothing, and a name a
 * disabled step would have saved is, to the steps after it, a name nothing saves: an input to fill
 * in (issue 123). Every reader gets that from `activeBlocks`; none decides it for itself. Once,
 * Iterate and Optimize used to read the canvas whole and run the step someone had switched off.
 *
 * A disabled If or While takes its whole block with it, through the matching End: the steps
 * inside cannot run without the test that guards them, and an End left behind matches nothing. An
 * Else or an End is not switched off by itself; the flag on one is ignored. The edge applies the
 * same rule to whatever it is sent (workflows.py `active_blocks`), and both are held to
 * tests/fixtures/disabled_steps.json.
 */
export const isDisabledStep = (block: any): boolean => !!(block?.isHidden || block?.disabled);

const CONSTRUCT_END: Record<string, string> = { If: 'End_If', While: 'End_While' };
const stepMethod = (block: any): string => String(block?.method ?? block?.action ?? '');
const flowMethod = (block: any): string => (isFlowControlInstrument(block?.instrument) ? stepMethod(block) : '');

/** The index of the End that closes the If or While at `index`, or -1 when nothing does. */
export function constructEnd(blocks: any[], index: number): number {
  const opener = flowMethod(blocks[index]);
  const closer = CONSTRUCT_END[opener];
  if (!closer) return -1;
  let depth = 0;
  for (let i = index + 1; i < blocks.length; i++) {
    const method = flowMethod(blocks[i]);
    if (method === opener) depth++;
    else if (method === closer) {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/** The index of the If or While that the Else or End at `index` belongs to, or -1. */
export function constructStart(blocks: any[], index: number): number {
  const method = flowMethod(blocks[index]);
  const opener = method === 'End_While' ? 'While' : method === 'Else' || method === 'End_If' ? 'If' : '';
  if (!opener) return -1;
  const closer = CONSTRUCT_END[opener];
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const m = flowMethod(blocks[i]);
    if (m === closer) depth++;
    else if (m === opener) {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/**
 * Which steps of one list are off, and because of which step: `index -> index of the step whose
 * flag switches it off` (itself, or the If or While around it). The editor dims by the keys and
 * sends an Enable to the value.
 */
export function disabledBy(blocks: any[] | undefined): Map<number, number> {
  const list = blocks || [];
  const off = new Map<number, number>();
  let i = 0;
  while (i < list.length) {
    const method = flowMethod(list[i]);
    if (!isDisabledStep(list[i]) || method === 'Else' || method === 'End_If' || method === 'End_While') { i += 1; continue; }
    const end = CONSTRUCT_END[method] ? constructEnd(list, i) : -1;
    const last = end === -1 ? i : end;
    for (let j = i; j <= last; j++) off.set(j, i);
    i = last + 1;
  }
  return off;
}

/** The steps of one list that are switched on, in order: what runs, and what every scan reads. */
export function activeBlocks<T>(blocks: T[] | undefined | null): T[] {
  const list = blocks || [];
  const off = disabledBy(list);
  return off.size ? list.filter((_, index) => !off.has(index)) : list;
}

function lookupSchema(instruments: any, instrument: string, method: string): any {
  const found = instruments?.[instrument]?.[method];
  if (found) return found;
  // Flow control has no entry in the instrument schema — it is the designer's own vocabulary,
  // so without this fallback a rebuilt If/User_Input block renders with no fields to edit.
  return flowControlSchema(instrument, method) || { parameters: {} };
}

/** Saved JSON block -> editor block. Tolerates both the `action`/`args` and `method`/`params` shapes. */
export function toSequenceBlock(saved: SavedBlock, instruments: any = {}): SequenceBlock {
  // The original IvoryOS's `wait`, `pause`, `variable` and `math_variable` are built-in steps here.
  const legacy = fromLegacyBuiltIn(saved);
  if (legacy) saved = { ...saved, ...legacy, return: '' };
  const instrument = (saved.instrument || saved.module || 'unknown').replace('deck.', '');
  const method = saved.action || saved.method || 'unknown';
  return {
    id: newBlockId(),
    instrument,
    method,
    schema: lookupSchema(instruments, instrument, method),
    params: saved.args || saved.params || {},
    // Text, always: every reader splits it on commas. The original IvoryOS saved a list here, and
    // one reaching the Designer stopped the whole page drawing.
    returnVar: returnText(saved.return || saved.returnVar),
    // Per-field pointers into a structured return value. Absent on anything saved before
    // pointers existed, where the flat `return` list maps onto the result positionally instead.
    ...(saved.return_bindings || saved.returnBindings
      ? { returnBindings: saved.return_bindings || saved.returnBindings }
      : {}),
    isExpanded: false,
    isBatchAction: !!(saved.batch_action ?? saved.isBatchAction),
    ...(isDisabledStep(saved) ? { isHidden: true } : {}),
    ...(saved.ref ? { ref: saved.ref } : {}),
    ...(saved.group ? { group: saved.group } : {}),
  };
}

export function newGroupId(): string {
  return `grp-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Consecutive blocks sharing a `group.id` are one group.
 *
 * Groups are **organisation, not linkage**: they exist so a batch of steps reads as one thing on
 * the canvas and can be collapsed, moved and deleted together. A group created by copying a saved
 * workflow remembers where it came from (`group.from`) as a label, but it tracks nothing — version
 * updates are a *link* concept, and conflating the two is what made copy and link look alike.
 */
export function groupBounds(blocks: SequenceBlock[]): Map<number, { id: string; name: string; from?: { name: string; version?: number }; size: number }> {
  const bounds = new Map<number, { id: string; name: string; from?: { name: string; version?: number }; size: number }>();
  let index = 0;
  while (index < blocks.length) {
    const group = blocks[index]?.group;
    if (!group?.id) { index += 1; continue; }
    let end = index;
    while (end + 1 < blocks.length && blocks[end + 1]?.group?.id === group.id) end += 1;
    bounds.set(index, { id: group.id, name: group.name, from: group.from, size: end - index + 1 });
    index = end + 1;
  }
  return bounds;
}

/** A step's saved names as the comma-separated text the editor keeps, whatever shape they came in. */
export function returnText(value: unknown): string {
  if (Array.isArray(value)) return value.map(name => String(name ?? '').trim()).filter(Boolean).join(', ');
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

export function toSequenceBlocks(saved: SavedBlock[] | undefined, instruments: any = {}): SequenceBlock[] {
  // Steps of the original IvoryOS's (repeat loops, reused workflows, ...) become this version's.
  const steps: SavedBlock[] = (saved || []).some(isLegacyStep) ? fromLegacySteps(saved) : (saved || []);
  const blocks = steps.map(b => toSequenceBlock(b, instruments));

  // Adopt the older `copied_from` shape: a run of consecutive blocks naming the same source was a
  // group before groups had their own identity, so give each such run one.
  let index = 0;
  while (index < blocks.length) {
    const legacy = steps[index]?.copied_from || steps[index]?.copiedFrom;
    if (!legacy || blocks[index].group) { index += 1; continue; }
    let end = index;
    const same = (other: any) => other
      && other.name === legacy.name && other.version === legacy.version;
    while (end + 1 < blocks.length
           && !blocks[end + 1].group
           && same(steps[end + 1]?.copied_from || steps[end + 1]?.copiedFrom)) {
      end += 1;
    }
    const id = newGroupId();
    for (let i = index; i <= end; i++) {
      blocks[i] = { ...blocks[i], group: { id, name: legacy.name, from: legacy } };
    }
    index = end + 1;
  }

  return blocks;
}

/** Editor block -> saved JSON block. */
export function toSavedBlock(block: SequenceBlock, index: number): SavedBlock {
  const argTypes: Record<string, string> = {};
  if (block.schema && block.schema.parameters) {
    for (const [key, paramObj] of Object.entries(block.schema.parameters)) {
      argTypes[key] = (paramObj as any).type || 'str';
    }
  }

  return {
    id: index + 1,
    uuid: Math.floor(Math.random() * 1000000000),
    instrument: block.instrument,
    action: block.method,
    args: block.params,
    arg_types: argTypes,
    return: block.returnVar || '',
    ...(block.returnBindings?.length ? { return_bindings: block.returnBindings } : {}),
    batch_action: !!block.isBatchAction,
    consolidate_batch_args: false,
    // Written only when set, so a workflow with nothing switched off saves byte for byte as before.
    ...(block.isHidden ? { disabled: true } : {}),
    // Reuse provenance has to survive the round trip: `ref` is what makes a link resolve to a
    // specific saved version at run time, and `copied_from` is what lets the Designer tell the user
    // their copy has fallen behind its source.
    ...(block.ref ? { ref: block.ref } : {}),
    ...(block.group ? { group: block.group } : {}),
  };
}

export function toSavedBlocks(blocks: SequenceBlock[]): SavedBlock[] {
  return (blocks || []).map(toSavedBlock);
}

export function buildSavedBody(
  name: string,
  description: string,
  prep: SequenceBlock[],
  sequence: SequenceBlock[],
  cleanup: SequenceBlock[],
): SavedWorkflowBody {
  return {
    name,
    description,
    prep: toSavedBlocks(prep),
    script: toSavedBlocks(sequence),
    cleanup: toSavedBlocks(cleanup),
  };
}

/** Every block of a saved body in execution order, phases flattened. */
export function flattenSavedBody(body: SavedWorkflowBody | undefined): SavedBlock[] {
  if (!body) return [];
  return [
    ...(body.prep || []),
    ...(body.script || body.sequence || []),
    ...(body.cleanup || []),
  ];
}

/** The steps of a saved body that are switched on, phase by phase (a construct never spans two). */
function activeBody(body: SavedWorkflowBody | undefined): { prep: SavedBlock[]; script: SavedBlock[]; cleanup: SavedBlock[] } {
  return {
    prep: activeBlocks(body?.prep),
    script: activeBlocks(body?.script || body?.sequence),
    cleanup: activeBlocks(body?.cleanup),
  };
}

/** Every switched-on step of a saved body in execution order: what a scan of it reads. */
export function activeSavedSteps(body: SavedWorkflowBody | undefined): SavedBlock[] {
  const { prep, script, cleanup } = activeBody(body);
  return [...prep, ...script, ...cleanup];
}

/**
 * `#var` placeholders a saved body exposes for its caller to fill in.
 *
 * With `linkedOutputs` (what a workflow it links saves, by name), a name read only after a step
 * saves it is left out: it is the workflow's own value, not the caller's. The edge gives the same
 * answer for every saved workflow (`workflow_io`), at the versions its links are pinned to; this is
 * for a body in hand.
 */
export function scanDynamicParams(
  body: SavedWorkflowBody | undefined,
  linkedOutputs?: (workflow: string) => string[],
): Record<string, any> {
  const params: Record<string, any> = {};
  let saved = new Set<string>();
  const walk = (value: any, type: string) => {
    if (typeof value === 'string' && value.startsWith('#')) {
      if (!saved.has(value.substring(1))) params[value.substring(1)] ??= { type, required: true };
    } else if (value && typeof value === 'object') {
      // Inside a dict or an object: the type recorded is the whole argument's, so not this value's.
      Object.values(value).forEach((v) => walk(v, 'str'));
    }
  };
  const read = (blocks: any[]) => {
    saved = new Set<string>();
    blocks.forEach((b: any) => {
      Object.entries(b.args || b.params || {}).forEach(([key, value]) => {
        walk(value, (b.arg_types && b.arg_types[key]) || 'str');
      });
      if (linkedOutputs) savedStepNames(b, linkedOutputs).forEach(n => saved.add(n));
    });
  };
  read(activeSavedSteps(body));
  // Used as a step only its main steps run, so a name its prep saves has to be given then.
  if (linkedOutputs) read(activeBody(body).script);
  return params;
}

/** The names a saved step leaves for later ones: its outputs, a link's, an answer, a variable. */
export function savedStepNames(b: any, linkedOutputs: (workflow: string) => string[]): string[] {
  const args = b?.args || b?.params || {};
  const method = String(b?.action || b?.method || '');
  if (b?.instrument === LIBRARY_INSTRUMENT) {
    const renames = linkRenames(b);
    return linkedOutputs(method).map(n => renames[n] || n);
  }
  const bindings = b?.return_bindings || b?.returnBindings;
  const names = Array.isArray(bindings) && bindings.length
    ? bindings.map((x: any) => String(x?.var || '').trim())
    : String(b?.return || b?.returnVar || '').split(',').map((n: string) => n.trim());
  if ((b?.instrument === 'Flow_Control' || b?.instrument === 'Flow Control') && (method === 'User_Input' || method === 'Set_Variable')) {
    names.push(String(args.variable_name || '').trim());
  }
  return names.filter(Boolean);
}

/** The outputs a link saves under another name: `{name in the workflow: name here}`. */
export function linkRenames(b: any): Record<string, string> {
  const bindings = b?.return_bindings || b?.returnBindings;
  return Object.fromEntries((Array.isArray(bindings) ? bindings : [])
    .map((x: any) => [String(x?.path || ''), String(x?.var || '').trim()])
    .filter(([path, name]: string[]) => path && name && name !== path));
}

/**
 * The `#names` a saved workflow fills in for itself, by asking at run time (`User_Input`) or by
 * setting them (`Set_Variable`).
 *
 * `scanDynamicParams` reports every `#name` in a body, including these, so on its own it cannot
 * tell "the caller must supply this" from "the workflow prompts for this". Anything deciding
 * whether a sequence needs configuring before it can run has to subtract these, the same way the
 * Configure page does once it has expanded the link.
 */
export function scanLiveInputVars(body: SavedWorkflowBody | undefined): Set<string> {
  const names = new Set<string>();
  activeSavedSteps(body).forEach((b: any) => {
    const instrument = b.instrument || '';
    const method = b.action || b.method || '';
    const isUserInput = (instrument === 'Flow_Control' || instrument === 'Flow Control') && method === 'User_Input';
    const name = String((b.args || b.params || {}).variable_name || '').trim();
    if ((isUserInput || isSetVariable(b)) && name) names.add(name);
  });
  return names;
}

/**
 * Every output variable a saved workflow produces, in the order its steps declare them.
 *
 * The mirror image of `scanDynamicParams`: that answers "what does this workflow need supplied",
 * this answers "what does it hand back". Cloud uses it to offer a linked workflow's outputs as
 * optimization objectives without having to open the body itself.
 *
 * Only this body's own steps — a return variable produced *inside* a workflow this one links to
 * is not visible here, because resolving that means expanding the link, which is `expand_workflow_
 * blocks`'s job on the edge and deliberately has no client-side twin (AGENTS.md section 3).
 */
export function scanReturnVars(body: SavedWorkflowBody | undefined): string[] {
  const names: string[] = [];
  activeSavedSteps(body).forEach((b: any) => {
    String(b.return || b.returnVar || '')
      .split(',')
      .map((n: string) => n.trim())
      .filter(Boolean)
      .forEach((n: string) => { if (!names.includes(n)) names.push(n); });
  });
  return names;
}

/**
 * Bring a saved workflow into the sequence being edited.
 *
 * `link` is the default: it keeps a single reference block that resolves at run time, so the saved
 * workflow stays one thing and an edit to it reaches everywhere it is used. It pins the version it
 * was created against, so the step keeps running the body it was built with until someone
 * explicitly updates it.
 *
 * `copy` inlines the blocks instead — immediately editable, with no dependency on the source. That
 * is the right choice when you want to take a protocol and diverge from it, but as a default it
 * forks the protocol every time someone reuses it, which is how a library stops being one.
 */
export function reuseWorkflow(
  name: string,
  body: SavedWorkflowBody | undefined,
  instruments: any,
  mode: ReuseMode,
): SequenceBlock[] {
  if (mode === 'copy' && body) {
    // One group, so the steps arrive as a single collapsible unit rather than loose on the canvas.
    // `from` is a label recording where they came from — it creates no ongoing relationship.
    const group = { id: newGroupId(), name, from: { name, version: body.version } };
    // A step that is itself a link stays one, pinned as it was: without its `ref` it would run the
    // newest version of that workflow instead, and look like an ordinary step while doing it.
    return flattenSavedBody(body).map(saved => ({
      ...toSequenceBlock(saved, instruments),
      group,
    }));
  }

  return [{
    id: newBlockId(),
    instrument: LIBRARY_INSTRUMENT,
    method: name,
    schema: { parameters: scanDynamicParams(body), description: body?.description || '', return_type: 'None' },
    params: {},
    returnVar: '',
    isExpanded: true,
    ref: {
      name,
      version: body?.version,
      body_hash: body?.body_hash,
      mode: 'pinned',
    },
  }];
}

/** Turn a link block back into an owned, editable copy of the workflow it points at. */
export function detachLink(
  block: SequenceBlock,
  body: SavedWorkflowBody | undefined,
  instruments: any,
): SequenceBlock[] {
  const name = block.ref?.name || block.method;
  const copied = reuseWorkflow(name, body, instruments, 'copy');
  if (!copied.length) return [block];

  // Carry the caller's filled-in #var values into the now-inlined blocks, so detaching a
  // configured step doesn't quietly discard its configuration.
  const callerParams = block.params || {};
  const filled = (value: any): any => {
    if (typeof value === 'string' && value.startsWith('#')) {
      const supplied = callerParams[value.substring(1)];
      return supplied !== undefined && supplied !== '' ? supplied : value;
    }
    if (Array.isArray(value)) return value.map(filled);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, filled(v)]));
    }
    return value;
  };
  return copied.map(b => ({ ...b, params: filled(b.params || {}) }));
}

// --- diffing ------------------------------------------------------------------------------------

/** A step reduced to just what a comparison cares about, from either block shape. */
export type DiffStep = {
  instrument: string;
  method: string;
  params: Record<string, any>;
  returnVar: string;
  returnBindings: { path: string; var: string }[];
  batch: boolean;
  disabled: boolean;
};

export type StepChange = { key: string; from: any; to: any };

export type DiffRow =
  | { kind: 'same' | 'changed'; before: DiffStep; after: DiffStep; changes: StepChange[] }
  | { kind: 'added'; after: DiffStep }
  | { kind: 'removed'; before: DiffStep };

export function toDiffStep(block: any): DiffStep {
  return {
    instrument: String(block.instrument || block.module || '').replace('deck.', ''),
    method: String(block.action || block.method || ''),
    params: block.args || block.params || {},
    returnVar: String(block.return ?? block.returnVar ?? ''),
    returnBindings: block.return_bindings ?? block.returnBindings ?? [],
    batch: !!(block.batch_action ?? block.isBatchAction),
    disabled: isDisabledStep(block),
  };
}

const stepSignature = (step: DiffStep) => `${step.instrument}.${step.method}`;

function changesBetween(before: DiffStep, after: DiffStep): StepChange[] {
  const changes: StepChange[] = [];
  const keys = new Set([...Object.keys(before.params || {}), ...Object.keys(after.params || {})]);
  keys.forEach(key => {
    const from = (before.params || {})[key];
    const to = (after.params || {})[key];
    if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ key, from, to });
  });
  if (before.returnVar !== after.returnVar) {
    changes.push({ key: 'saves as', from: before.returnVar || '—', to: after.returnVar || '—' });
  }
  // Repointing a variable at a different field keeps the same names, so the check above misses
  // it — and "yield now reads purity instead" is exactly the kind of change a diff exists for.
  const pointerList = (step: DiffStep) =>
    (step.returnBindings || []).map(b => `${b.var} \u2190 ${b.path || 'result'}`).join(', ');
  if (pointerList(before) !== pointerList(after)) {
    changes.push({ key: 'saves from', from: pointerList(before) || '—', to: pointerList(after) || '—' });
  }
  if (before.batch !== after.batch) {
    changes.push({
      key: 'runs',
      from: before.batch ? 'once per batch' : 'once per row',
      to: after.batch ? 'once per batch' : 'once per row',
    });
  }
  if (before.disabled !== after.disabled) {
    changes.push({ key: 'step', from: before.disabled ? 'disabled' : 'enabled', to: after.disabled ? 'disabled' : 'enabled' });
  }
  return changes;
}

/**
 * Step-by-step comparison of two versions of a workflow.
 *
 * Aligned by a longest-common-subsequence over `instrument.method`, so inserting one step in the
 * middle reads as a single addition rather than shifting everything after it into "changed" — the
 * difference between a diff someone can act on and a wall of noise. Aligned pairs are then compared
 * on parameters, output variable and per-sample/batch mode.
 */
export function diffSteps(beforeBlocks: any[], afterBlocks: any[]): DiffRow[] {
  const before = (beforeBlocks || []).map(toDiffStep);
  const after = (afterBlocks || []).map(toDiffStep);
  const n = before.length;
  const m = after.length;

  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = stepSignature(before[i]) === stepSignature(after[j])
        ? lcs[i + 1][j + 1] + 1
        : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (stepSignature(before[i]) === stepSignature(after[j])) {
      const changes = changesBetween(before[i], after[j]);
      rows.push({ kind: changes.length ? 'changed' : 'same', before: before[i], after: after[j], changes });
      i++; j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      rows.push({ kind: 'removed', before: before[i++] });
    } else {
      rows.push({ kind: 'added', after: after[j++] });
    }
  }
  while (i < n) rows.push({ kind: 'removed', before: before[i++] });
  while (j < m) rows.push({ kind: 'added', after: after[j++] });
  return rows;
}

export function summariseDiff(rows: DiffRow[]) {
  return {
    added: rows.filter(r => r.kind === 'added').length,
    removed: rows.filter(r => r.kind === 'removed').length,
    changed: rows.filter(r => r.kind === 'changed').length,
    same: rows.filter(r => r.kind === 'same').length,
  };
}

/** The output variable names a block writes. `returnVar` holds a comma-separated list — one name
 *  per return pointer (or per tuple element, for a sequence saved before pointers existed). */
export function returnVarNames(block: SequenceBlock): string[] {
  // A linked workflow saves what its own steps save, under the names this step gives them.
  if (block.instrument === LIBRARY_INSTRUMENT && Array.isArray((block.schema as any)?.return_paths)) {
    return linkOutputBindings(block).map(b => b.var);
  }
  return String(block.returnVar || '').split(',').map(s => s.trim()).filter(Boolean);
}

/** Every name a step saves its result under, in any of the shapes a step arrives in. */
function savedNames(b: any): string[] {
  const out = new Set<string>(returnVarNames(b));
  const p = b?.params || {};
  // An expanded step (POST /api/workflows/expand) carries them in its params.
  String(p._return_var || b?.return || '').split(',').map((n: string) => n.trim()).filter(Boolean).forEach((n: string) => out.add(n));
  (Array.isArray(p._return_bindings) ? p._return_bindings : []).forEach((x: any) => { if (x?.var) out.add(String(x.var).trim()); });
  (Array.isArray(p._return_aliases) ? p._return_aliases : []).forEach((x: any) => { if (Array.isArray(x) && x[1]) out.add(String(x[1])); });
  if ((b?.instrument === 'Flow_Control' || b?.instrument === 'Flow Control') && (b?.method === 'User_Input' || b?.method === 'Set_Variable') && p.variable_name) {
    out.add(String(p.variable_name).trim());
  }
  return [...out];
}

/**
 * The `#names` a run fills in itself: a User input step's answer, a Set variable step's value, or
 * what an earlier step saved (a linked workflow's outputs included). A `#name` used only after a step that saves it reads
 * that value when the run gets there, the way the generated Python reads a variable, and the edge
 * substitutes it then (substitute_workflow_vars). So the Designer's Run/Configure choice,
 * Configure's columns and Optimize's search space must not ask for it.
 *
 * Order decides: a name read before anything saves it is an input, even if a later step saves
 * the same name (setting `#temperature`, then reading the temperature back as `temperature`).
 * Run order is prep, main, cleanup; arguments starting with `_` are bookkeeping, not reads.
 */
export function runtimeVarNames(prep: any[], main: any[], cleanup: any[]): Set<string> {
  const produced = new Set<string>();
  const readFirst = new Set<string>();
  const reads = (o: any, out: string[]) => {
    if (typeof o === 'string') {
      const t = o.trim();
      if (t.startsWith('#') && t.length > 1) out.push(t.slice(1).trim());
    } else if (o && typeof o === 'object') {
      Object.entries(o).forEach(([k, v]) => { if (!k.startsWith('_')) reads(v, out); });
    }
  };
  // A disabled step saves nothing, so a name only it would have saved is an input again.
  for (const b of [...activeBlocks(prep), ...activeBlocks(main), ...activeBlocks(cleanup)]) {
    const names: string[] = [];
    // A Set variable's expression reads names without the '#' (`i + 1`), which count too.
    if (isSetVariable(b)) names.push(...setVariableReads(b?.params));
    else reads(b?.params, names);
    names.forEach(n => { if (!produced.has(n)) readFirst.add(n); });
    savedNames(b).forEach(n => produced.add(n));
  }
  return new Set([...produced].filter(n => !readFirst.has(n)));
}

type OutputLeaf = { path: string; type: string; numeric: boolean };

/**
 * What a saved workflow saves: every name its steps save a result under, in the order they run,
 * as the outputs of a step that links it. Each carries the type of the result field it comes from
 * (`leavesOf` gives an instrument method's return fields, the same `return_paths` a step uses),
 * so an optimizer can tell a number from a sample id. An output whose source cannot be read is
 * assumed numeric, the same assumption Optimize makes for an imported sequence.
 *
 * Its main steps only, which is what a workflow used as a step runs. A link among them saves what
 * the linked workflow saves, under its own names unless the link renames them: `leavesOf` gives
 * those for `(LIBRARY_INSTRUMENT, name)`. The edge answers this for every saved workflow at the
 * versions its links are pinned to (`workflow_io`), and the pages use that when they have it.
 *
 * Published as a workflow's `return_paths` in the toolbox, so a linked step gets its outputs
 * through the machinery every instrument step already uses: `path` is the name inside the
 * workflow, and the step's `returnBindings` say what it is saved as here.
 */
export function workflowOutputs(
  body: SavedWorkflowBody | undefined,
  leavesOf: (instrument: string, method: string) => OutputLeaf[],
): OutputLeaf[] {
  const out: OutputLeaf[] = [];
  const add = (name: string, leaf?: OutputLeaf) => {
    if (name && !out.some(o => o.path === name)) out.push({ path: name, type: leaf?.type || 'Any', numeric: leaf ? !!leaf.numeric : true });
  };
  activeBody(body).script.forEach((b: any) => {
    const leaves = leavesOf(String(b.instrument || ''), String(b.action || b.method || '')) || [];
    if (b.instrument === LIBRARY_INSTRUMENT && leaves.length) {
      const renames = linkRenames(b);
      leaves.forEach(leaf => add(renames[leaf.path] || leaf.path, leaf));
      return;
    }
    const bindings = b.return_bindings || b.returnBindings;
    if (Array.isArray(bindings) && bindings.length) {
      bindings.forEach((x: any) => add(String(x?.var || '').trim(), leaves.find(l => l.path === x?.path)));
    } else {
      String(b.return || b.returnVar || '').split(',').map((n: string) => n.trim()).filter(Boolean)
        .forEach((n: string, i: number) => add(n, leaves[i]));
    }
  });
  return out;
}

/**
 * A linked workflow step's outputs and the name each is saved under here: what its
 * `returnBindings` say, or the workflow's own name for it. Nothing to store until someone renames
 * one: the run binds an output under its name in the workflow unless the link renames it, and then
 * under the new name only (expand_workflow_blocks).
 */
export function linkOutputBindings(block: { schema?: any; returnBindings?: { path: string; var: string }[] }): { path: string; var: string }[] {
  const leaves: OutputLeaf[] = Array.isArray(block.schema?.return_paths) ? block.schema.return_paths : [];
  return leaves.map(l => ({ path: l.path, var: (block.returnBindings?.find(b => b.path === l.path)?.var || '').trim() || l.path }));
}

/** Every output variable name already in use across the given blocks. */
export function collectReturnVars(blocks: SequenceBlock[]): Set<string> {
  const names = new Set<string>();
  (blocks || []).forEach(block => returnVarNames(block).forEach(name => names.add(name)));
  return names;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// `#name` not followed by another name character, so renaming `rate` never mangles `#rate_limit`.
const referenceTo = (name: string) => new RegExp(`#${escapeRegExp(name)}(?![A-Za-z0-9_])`, 'g');

/**
 * Rename any output variable in `blocks` that is already taken in the destination workflow, and
 * rewrite the copy's own `#references` to match.
 *
 * Copying a protocol brings its outputs along, which is right — its later steps may read them, and
 * Data History names result columns after them. But two steps writing the same name silently
 * overwrite each other in `workflow_context`, so a copied `objective` would clobber the one already
 * in the workflow and any `#objective` would resolve to whichever ran last. Renaming keeps the
 * copy's internal wiring intact while making that collision impossible.
 */
export function uniquifyReturnVars(
  blocks: SequenceBlock[],
  taken: Set<string>,
): { blocks: SequenceBlock[]; renamed: { from: string; to: string }[] } {
  const rename = new Map<string, string>();
  const used = new Set(taken);

  (blocks || []).forEach(block => returnVarNames(block).forEach(name => {
    if (rename.has(name)) return;
    if (!used.has(name)) { used.add(name); return; }
    let suffix = 2;
    let candidate = `${name}_${suffix}`;
    while (used.has(candidate)) candidate = `${name}_${++suffix}`;
    used.add(candidate);
    rename.set(name, candidate);
  }));

  if (rename.size === 0) return { blocks, renamed: [] };

  const rewrite = (value: any): any => {
    if (typeof value === 'string') {
      let out = value;
      rename.forEach((to, from) => { out = out.replace(referenceTo(from), `#${to}`); });
      return out;
    }
    if (Array.isArray(value)) return value.map(rewrite);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, val]) => [key, rewrite(val)]));
    }
    return value;
  };

  return {
    blocks: blocks.map(block => ({
      ...block,
      returnVar: returnVarNames(block).map(name => rename.get(name) || name).join(', '),
      // A renamed output has to be renamed in its pointer too, or the binding would keep
      // writing the old (colliding) name and the rename would silently do nothing.
      // A link left under its workflow's own names has no pointers until one is renamed.
      ...(block.instrument === LIBRARY_INSTRUMENT && returnVarNames(block).some(name => rename.has(name))
        ? { returnBindings: linkOutputBindings(block).map(b => ({ path: b.path, var: rename.get(b.var) || b.var })) }
        : block.returnBindings?.length
        ? { returnBindings: block.returnBindings.map(b => ({ ...b, var: rename.get(b.var) || b.var })) }
        : {}),
      params: rewrite(block.params || {}),
    })),
    renamed: [...rename.entries()].map(([from, to]) => ({ from, to })),
  };
}

/**
 * Which group a block dropped at `index` should belong to.
 *
 * It joins a group only when it lands *inside* one — both neighbours in the same group — so
 * dragging a step out of a group by definition leaves it, and dropping one between two members
 * takes it in. Landing on a group's edge counts as outside, which is what makes "drag it out"
 * reachable without having to drop it far away.
 */
export function groupAt(blocks: SequenceBlock[], index: number): SequenceBlock['group'] | undefined {
  const before = blocks[index - 1]?.group;
  const after = blocks[index + 1]?.group;
  if (before?.id && before.id === after?.id) return before;
  return undefined;
}

/**
 * A linked workflow used as a step runs its **main steps only**.
 *
 * Prep and cleanup mean "once per run, around what repeats". A workflow called from the middle of
 * another is not a run, so its own prep and cleanup have nowhere honest to go. They used to run
 * anyway, differently depending on which button started the run: in place around the step (the
 * Designer's Run), or hoisted to the two ends of the run (Once, Iterate, Optimize); and a workflow
 * linked inside a linked one repeated them on every row. Now a design run as one (the Designer's
 * Run and preview, Once, Iterate, Optimize) marks each link `phases: ['script']`, which
 * expand_workflow_blocks honours, and the edge applies the same to a link found inside a linked
 * workflow. A workflow's own prep and cleanup run when it is the run: on its own, or as a stage
 * (`splitRepeatedLinks` below, src/stages.ts), which is where the run pages send people who want
 * them. A link that already names its phases is left as it is.
 */
export const mainOnlyLink = <B,>(block: B): B =>
  (block as any)?.instrument === LIBRARY_INSTRUMENT && !Array.isArray((block as any)?.phases)
    ? { ...(block as any), phases: ['script'] }
    : block;

export function mainOnlyLinks<T extends { prep: any[]; sequence: any[]; cleanup: any[] }>(seqs: T): T {
  return {
    ...seqs,
    prep: (seqs.prep || []).map(mainOnlyLink),
    sequence: (seqs.sequence || []).map(mainOnlyLink),
    cleanup: (seqs.cleanup || []).map(mainOnlyLink),
  };
}

/**
 * How a **stage** (a linked workflow run as its own run, src/stages.ts) repeats: its prep once,
 * its main block on every pass (an optimization's trials, a spreadsheet's rows), its cleanup once.
 * Not used for a design run as one: there a link is its main steps only (`mainOnlyLinks` above).
 *
 * A link stands for the whole saved workflow, prep and cleanup included, which is right for a
 * single run and wrong for a repeated one: an optimization over a linked colour-match workflow
 * set its target, made a new data folder and asked for confirmation again in every trial, and a
 * spreadsheet tared the balance once per row. So each such link is split three ways with
 * `phases`, which expand_workflow_blocks honours: `['prep']` after the run's own prep, `['script']`
 * in place, `['cleanup']` before the run's own cleanup. Cloud's runPayload.ts does the same per
 * node. The prep and cleanup copies keep only literal arguments: a '#name' is filled per trial or
 * per row, and prep runs before any of them (Optimize splits its resolved template, so Fixed
 * values are literal by then). A link that already names its phases is left as it is.
 */
export function splitRepeatedLinks<T extends { prep: any[]; sequence: any[]; cleanup: any[] }>(seqs: T): T {
  const whole = (b: any) => b?.instrument === LIBRARY_INSTRUMENT && !Array.isArray(b?.phases);
  const links = (seqs.sequence || []).filter(whole);
  if (!links.length) return seqs;
  const once = (b: any, phase: 'prep' | 'cleanup') => ({
    ...b,
    ...(b.id !== undefined ? { id: `${b.id}-${phase}` } : {}),
    params: Object.fromEntries(Object.entries(b.params || {}).filter(([k, v]) =>
      !k.startsWith('_') && !(typeof v === 'string' && v.trim().startsWith('#')))),
    isBatchAction: false,
    phases: [phase],
  });
  return {
    ...seqs,
    prep: [...(seqs.prep || []), ...links.map((b) => once(b, 'prep'))],
    sequence: seqs.sequence.map((b) => (whole(b) ? { ...b, phases: ['script'] } : b)),
    cleanup: [...links.map((b) => once(b, 'cleanup')), ...(seqs.cleanup || [])],
  };
}
