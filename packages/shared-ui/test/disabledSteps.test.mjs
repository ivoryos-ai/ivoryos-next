// A step switched off in the Designer (issue 123): saved, read back, and left out of everything
// that decides about a run. The edge's half is tests/automated/test_disabled_steps.py; the rule
// itself is tests/fixtures/disabled_steps.json, held by both.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { importSource } from './tsImport.mjs';

const body = await importSource('workflowBody');
const { workflowSignature } = await importSource('workflowSignature');
const { generatePythonCode } = await importSource('generatePythonCode');
const { toWireBlock } = await importSource('runConfig');
const { activeSteps: cloudActiveSteps, scanDynamicParams: cloudInputs, scanReturnVars: cloudOutputs } =
  createRequire(import.meta.url)('../../../cloud_frontend/src/lib/agent/workflowScan.js');

const { cases } = JSON.parse(readFileSync(new URL('../../../tests/fixtures/disabled_steps.json', import.meta.url), 'utf8'));

const FLOW = 'Flow_Control';
const block = (method, params = {}, extra = {}) => ({ id: method, instrument: 'pump', method, params, schema: { parameters: {} }, returnVar: '', ...extra });
const flow = (method, params = {}, extra = {}) => block(method, params, { instrument: FLOW, ...extra });
const off = b => ({ ...b, isHidden: true });

for (const c of cases) {
  test(`which steps are switched on: ${c.name}`, () => {
    assert.deepEqual(body.activeBlocks(c.steps).map(s => s.label), c.active);
    assert.deepEqual(cloudActiveSteps(c.steps).map(s => s.label), c.active);
    const offLabels = [...body.disabledBy(c.steps).keys()].map(i => c.steps[i].label);
    assert.deepEqual(offLabels, c.steps.map(s => s.label).filter(l => !c.active.includes(l)));
  });
}

test('a list with nothing switched off is the same list', () => {
  const steps = [block('a'), block('b')];
  assert.equal(body.activeBlocks(steps), steps);
  assert.deepEqual(body.activeBlocks(undefined), []);
});

test('the disabled state is saved, and read back', () => {
  const saved = body.toSavedBlocks([block('a'), off(block('b'))]);
  assert.equal('disabled' in saved[0], false);
  assert.equal(saved[1].disabled, true);
  const loaded = body.toSequenceBlocks(saved, {});
  assert.deepEqual(loaded.map(b => !!b.isHidden), [false, true]);
  // A copy of a saved workflow brings its switched-off steps along switched off.
  const copied = body.reuseWorkflow('wash', { script: saved }, {}, 'copy');
  assert.deepEqual(copied.map(b => !!b.isHidden), [false, true]);
});

test('switching a step off is an unsaved change, and a difference between versions', () => {
  const on = [block('a'), block('b')];
  const switched = [block('a'), off(block('b'))];
  assert.notEqual(workflowSignature([], on, [], 'w', ''), workflowSignature([], switched, [], 'w', ''));
  const rows = body.diffSteps(body.toSavedBlocks(on), body.toSavedBlocks(switched));
  assert.deepEqual(rows.map(r => r.kind), ['same', 'changed']);
  assert.deepEqual(rows[1].changes, [{ key: 'step', from: 'enabled', to: 'disabled' }]);
});

test('which step an Enable or a Disable acts on', () => {
  const list = [flow('If', {}, { isHidden: true }), off(block('a')), block('b'), flow('Else'), flow('End_If'), block('c')];
  const by = body.disabledBy(list);
  // Everything in the block is off because of the If; the step that was off by itself keeps its flag.
  assert.deepEqual([...by.entries()], [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0]]);
  assert.equal(list[1].isHidden, true);
  // An Else or an End belongs to the If above it.
  const open = [flow('If'), flow('While'), flow('End_While'), flow('Else'), flow('End_If')];
  assert.equal(body.constructStart(open, 2), 1);
  assert.equal(body.constructStart(open, 3), 0);
  assert.equal(body.constructStart(open, 4), 0);
  assert.equal(body.constructStart(open, 0), -1);
});

// --- variables ----------------------------------------------------------------------------------

const measure = block('measure', {}, { returnVar: 'mass' });
const dose = block('dose', { amount: '#mass' });

test('what a disabled step would have saved is a value to fill in again', () => {
  // Saved by an earlier step: the run fills it in itself, so no page asks for it.
  assert.deepEqual([...body.runtimeVarNames([], [measure, dose], [])], ['mass']);
  // That step switched off: nothing saves it, so it is an input (a column, a search parameter).
  assert.deepEqual([...body.runtimeVarNames([], [off(measure), dose], [])], []);
  assert.deepEqual([...body.runtimeVarNames([off(measure)], [dose], [])], []);
});

test('the same for a Set variable, a User input, and a step inside a disabled If', () => {
  const set = flow('Set_Variable', { variable_name: 'mass', value: '5' });
  const ask = flow('User_Input', { variable_name: 'mass', message: 'mass?' });
  for (const producer of [set, ask]) {
    assert.deepEqual([...body.runtimeVarNames([], [producer, dose], [])], ['mass']);
    assert.deepEqual([...body.runtimeVarNames([], [off(producer), dose], [])], []);
  }
  const guarded = [flow('If', { condition: '1 > 0' }, { isHidden: true }), measure, flow('End_If'), dose];
  assert.deepEqual([...body.runtimeVarNames([], guarded, [])], []);
});

test('a saved workflow asks for what its disabled step saved, and not for what that step read', () => {
  const saved = (...script) => ({ prep: [], script: body.toSavedBlocks(script), cleanup: [] });
  const none = () => [];
  assert.deepEqual(Object.keys(body.scanDynamicParams(saved(measure, dose), none)), []);
  assert.deepEqual(Object.keys(body.scanDynamicParams(saved(off(measure), dose), none)), ['mass']);
  assert.deepEqual(Object.keys(body.scanDynamicParams(saved(off(block('rinse', { volume: '#volume' })), dose))), ['mass']);
  assert.deepEqual(body.scanReturnVars(saved(off(measure), dose)), []);
  assert.deepEqual(body.workflowOutputs(saved(off(measure), block('weigh', {}, { returnVar: 'tare' })), none).map(o => o.path), ['tare']);
  const prompt = flow('User_Input', { variable_name: 'answer' });
  assert.deepEqual([...body.scanLiveInputVars(saved(off(prompt)))], []);
  // Cloud's plain-JS copy of the scans agrees.
  assert.deepEqual(Object.keys(cloudInputs(saved(off(block('rinse', { volume: '#volume' })), dose))), ['mass']);
  assert.deepEqual(cloudOutputs(saved(off(measure), dose)), []);
});

// --- what is written from the canvas ------------------------------------------------------------

test('the Python preview is the script a run is: no disabled step in it', () => {
  const code = generatePythonCode([], [block('rinse', { volume: 1 }), off(block('dispense', { volume: 2 })), block('stir', {})], [], {});
  assert.match(code, /pump\.rinse\(/);
  assert.match(code, /pump\.stir\(/);
  assert.doesNotMatch(code, /dispense/);
});

test('a disabled step that reaches the wire says so, for the edge to drop', () => {
  assert.equal(toWireBlock(off(block('a'))).disabled, true);
  assert.equal('disabled' in toWireBlock(block('a')), false);
});
