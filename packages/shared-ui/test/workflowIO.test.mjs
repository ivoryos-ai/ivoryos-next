// What a linked workflow takes in and gives back, as the pages read it from a body in hand, and
// the script written from it (the edge's own answer is tested in tests/automated/test_linked_outputs.py).
import test from 'node:test';
import assert from 'node:assert/strict';
import { importSource } from './tsImport.mjs';

const body = await importSource('workflowBody');
const values = await importSource('returnValues');
const { generatePythonCode } = await importSource('generatePythonCode');

const LIB = body.LIBRARY_INSTRUMENT;
const pump = (args, ret = '') => ({ instrument: 'pump', action: 'rinse', args, arg_types: { volume: 'float' }, return: ret });
const link = (name, args = {}, bindings) => ({ instrument: LIB, action: name, args, return: '', ...(bindings ? { return_bindings: bindings } : {}) });
const saved = (...script) => ({ prep: [], script, cleanup: [] });

const workflows = {
  rinse: saved(pump({ volume: '#volume' }, 'rinsed')),
  wash: saved(link('rinse', { volume: '#wash_volume' }), pump({ volume: '#rinsed' })),
  screen: saved(link('wash', { wash_volume: 3 }, [{ path: 'rinsed', var: 'washed' }])),
};
const outputsOf = name => body.workflowOutputs(workflows[name], (i, m) => (i === LIB ? outputsOf(m) : [])).map(o => ({ ...o }));
const names = name => outputsOf(name).map(o => o.path);

test('a link saves what the linked workflow saves, under the name the link gives it', () => {
  assert.deepEqual(names('wash'), ['rinsed']);
  assert.deepEqual(names('screen'), ['washed']);
});

test('a name a step saves before it is read is not something the caller fills in', () => {
  assert.deepEqual(Object.keys(body.scanDynamicParams(workflows.wash, names)), ['wash_volume']);
  // Read first, saved later: still an input.
  assert.deepEqual(Object.keys(body.scanDynamicParams(saved(pump({ volume: '#t' }), pump({}, 't')), names)), ['t']);
  // Saved by prep, which a workflow used as a step does not run.
  const prepped = { prep: [pump({}, 'tare')], script: [pump({ volume: '#tare' })], cleanup: [] };
  assert.deepEqual(Object.keys(body.scanDynamicParams(prepped, names)), ['tare']);
});

test('a name saved again reads as the last value that was saved', () => {
  const template = ['n', 'n', 'kept', 'n'].map(returnVar => ({ returnVar }));
  const steps = [1, 2, 3].map(result => ({ outputs: { result } }));
  assert.equal(values.readNamedOutput('n', template, [...steps, { outputs: null }]), 2);
  assert.equal(values.readNamedOutput('kept', template, steps), 3);
});

test('the script hands a value up through each linked workflow', () => {
  const code = generatePythonCode([], body.toSequenceBlocks(workflows.screen.script, {}), [], {}, { workflows, instruments: {} });
  assert.match(code, /def wash\(wash_volume\):/);
  assert.match(code, /rinsed = rinse\(volume=wash_volume\)/);
  assert.match(code, /return rinsed/);
});

test('a copied workflow keeps the version its own links are pinned to', () => {
  const ref = { name: 'rinse', mode: 'pinned', version: 1 };
  const wash = { ...saved({ ...link('rinse', { volume: 2.5 }), ref }, pump({})), version: 3 };
  const copied = body.reuseWorkflow('wash', wash, {}, 'copy');
  assert.deepEqual(copied[0].ref, ref);
  assert.equal(copied[1].ref, undefined);
  const block = { id: '1', instrument: LIB, method: 'wash', params: {}, ref: { name: 'wash', mode: 'pinned', version: 3 } };
  assert.deepEqual(body.detachLink(block, wash, {})[0].ref, ref);
});

test('a copied link whose output name is taken is renamed on the link, not only in the message', () => {
  const block = { id: '1', instrument: LIB, method: 'rinse', params: {}, returnVar: '',
    schema: { return_paths: [{ path: 'rinsed', type: 'float', numeric: true }] } };
  const { blocks, renamed } = body.uniquifyReturnVars([block], new Set(['rinsed']));
  assert.deepEqual(renamed, [{ from: 'rinsed', to: 'rinsed_2' }]);
  assert.deepEqual(blocks[0].returnBindings, [{ path: 'rinsed', var: 'rinsed_2' }]);
});
