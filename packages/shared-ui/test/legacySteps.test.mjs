// The original IvoryOS's built-in steps, as the Designer's JSON import reads them. The desktop app
// converts Hub templates with its own copy (desktop/src/hubCatalog.js builtInStep); both are held
// to tests/fixtures/legacy_steps.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { importSource } from './tsImport.mjs';

const { fromLegacyBuiltIn, withoutReferenceMarks } = await importSource('flowControl');
const { toSequenceBlocks } = await importSource('workflowBody');
const { fromLegacySteps, fromLegacyWorkflow } = await importSource('legacyWorkflow');
const fixtures = JSON.parse(readFileSync(new URL('../../../tests/fixtures/legacy_steps.json', import.meta.url), 'utf8'));

for (const c of fixtures.cases) {
  test(c.name, () => assert.deepEqual(fromLegacyBuiltIn(c.legacy), c.expected));
}

// Only the keys the fixture names are compared: each copy adds its own bookkeeping.
const picked = (steps, expected) => steps.map((step, i) =>
  Object.fromEntries(Object.keys(expected[i] || step).map(key => [key, step[key]])));

for (const c of fixtures.sequences) {
  test(`sequence: ${c.name}`, () => assert.deepEqual(picked(fromLegacySteps(c.legacy), c.expected), c.expected));
}

test('an f-string keeps its literal text and its doubled braces', () => {
  assert.equal(withoutReferenceMarks('f"{{#a}} {#b:.2f} #c" + #d'), 'f"{{#a}} {b:.2f} #c" + d');
  assert.equal(withoutReferenceMarks('rf"x{#a}" + "{#b}"'), 'rf"x{a}" + "{#b}"');
});

// A Classic export as the Designer reads it: phases share what they save, the workflows it reuses
// come back for saving, and what changed in a way the person would not expect is said.
const classic = {
  name: 'screen', description: 'old', script_dict: {
    prep: [{ instrument: 'variable', action: 'n', args: { statement: 2 }, arg_types: { statement: 'int' }, return: '' }],
    script: [
      { instrument: 'repeat', action: 'repeat', args: { statement: '#n' } },
      { instrument: 'workflows', action: 'outer', args: {}, return: '', workflow: [
        { instrument: 'workflows', action: 'inner', args: {}, return: ['m'], workflow: [
          { instrument: 'deck.balance', action: 'weigh', args: {}, return: 'mass' }] },
      ] },
      { instrument: 'repeat', action: 'endrepeat', args: {} },
      { instrument: 'deck.pump', action: 'prime', args: {}, disabled: true },
      { instrument: 'if', action: 'if', args: { statement: '#limit > m' } },
      { instrument: 'if', action: 'endif', args: {} },
    ],
    cleanup: [],
  },
};

test('a Classic export: workflows it reuses come first, each converted, and what changed is said', () => {
  const imported = fromLegacyWorkflow(classic);
  assert.equal(imported.name, 'screen');
  // n is saved in prep, so the loop reads it as it is; limit is filled in at run time.
  assert.deepEqual(imported.script.map(s => `${s.action} ${JSON.stringify(s.args)}`), [
    'Set_Variable {"variable_name":"repeat_i","value":"0","type":"int"}',
    'While {"condition":"repeat_i < n"}',
    'outer {}',
    'Set_Variable {"variable_name":"repeat_i","value":"repeat_i + 1","type":"int"}',
    'End_While {}',
    'prime {}',
    'Set_Variable {"variable_name":"limit","value":"#limit","type":"auto"}',
    'If {"condition":"limit > m"}',
    'End_If {}',
  ]);
  assert.deepEqual(imported.workflows.map(w => w.name), ['inner', 'outer']);
  const [inner, outer] = imported.workflows;
  // outer reuses inner, which hands mass back as m; outer hands m on under its own name.
  assert.deepEqual(outer.script[0].return_bindings, [{ path: 'mass', var: 'm' }]);
  assert.deepEqual([outer.script[0].instrument, outer.script[0].ref], ['Library Workflows', { name: 'inner', mode: 'latest' }]);
  assert.equal(imported.script[2].return_bindings, undefined);
  assert.deepEqual(inner.script.map(s => s.return), ['mass']);
  // The disabled step is still there, still disabled, and nothing is said: nothing changed.
  assert.deepEqual(imported.script.filter(s => s.disabled).map(s => s.action), ['prime']);
  assert.equal(imported.notes.length, 2);
  assert.match(imported.notes[0], /While loop counting with repeat_i/);
  assert.match(imported.notes[1], /#limit/);
});

test('only an opening step carries a disabled flag: an Else or an End is never switched off', () => {
  const off = { disabled: true };
  const steps = fromLegacySteps([
    { instrument: 'if', action: 'if', args: { statement: 'True' }, ...off },
    { instrument: 'if', action: 'else', args: {}, ...off },
    { instrument: 'if', action: 'endif', args: {}, ...off },
    { instrument: 'repeat', action: 'repeat', args: { statement: 2 }, ...off },
    { instrument: 'repeat', action: 'endrepeat', args: {}, ...off },
    { instrument: 'comment', action: 'comment', args: { statement: 'on' } },
  ]);
  assert.deepEqual(steps.map(s => [s.action, !!s.disabled]), [
    ['If', true], ['Else', false], ['End_If', false],
    // A disabled Repeat: its counter and its While are off, which switches the loop off whole.
    ['Set_Variable', true], ['While', true], ['Set_Variable', false], ['End_While', false],
    ['Comment', false],
  ]);
});

test('a workflow of this version with a disabled step is not taken for a Classic one', () => {
  // `disabled` is this version's key too. Read as Classic's, the step was converted away on load.
  const saved = [
    { instrument: 'pump', action: 'prime', args: {}, return: '', disabled: true },
    { instrument: 'pump', action: 'rinse', args: {}, return: '' },
  ];
  assert.deepEqual(toSequenceBlocks(saved, {}).map(b => [b.method, !!b.isHidden]), [['prime', true], ['rinse', false]]);
  // And a Classic list of steps keeps its disabled step through the same door.
  const classicSteps = [
    { instrument: 'deck.pump', action: 'prime', args: {}, disabled: true },
    { instrument: 'wait', action: 'wait', args: { statement: 1 } },
  ];
  assert.deepEqual(toSequenceBlocks(classicSteps, {}).map(b => [b.method, !!b.isHidden]), [['prime', true], ['Sleep', false]]);
});

test('a reused workflow renamed in its step hands its value back under the new name', () => {
  const [link] = fromLegacySteps([{ instrument: 'workflows', action: 'inner', args: {}, return: ['m'], workflow: [
    { instrument: 'deck.balance', action: 'weigh', args: {}, return: 'mass' }] }]);
  assert.deepEqual(link.return_bindings, [{ path: 'mass', var: 'm' }]);
});

test('an imported step that saved a list opens with its names as text, so the Designer can draw it', () => {
  const [block] = toSequenceBlocks([{ instrument: 'deck.hplc', action: 'run', args: {}, return: ['area', '', 'height'] }]);
  assert.equal(block.instrument, 'hplc');
  assert.equal(block.returnVar, 'area, height');
  assert.deepEqual(block.returnBindings, [{ path: '0', var: 'area' }, { path: '2', var: 'height' }]);
});

test('a saved workflow of this version is read as it is', () => {
  const saved = [
    { instrument: 'Flow_Control', action: 'If', args: { condition: 'x > 1' }, return: '' },
    { instrument: 'pump', action: 'prime', args: {}, return: 'a, b' },
  ];
  assert.deepEqual(toSequenceBlocks(saved).map(b => [b.instrument, b.method, b.params, b.returnVar]),
    [['Flow_Control', 'If', { condition: 'x > 1' }, ''], ['pump', 'prime', {}, 'a, b']]);
});

test('an imported legacy workflow opens with Set variable steps, batch flags kept', () => {
  const [count, total] = toSequenceBlocks([
    { instrument: 'variable', action: 'count', args: { statement: 3 }, arg_types: { statement: 'int' }, return: '' },
    { instrument: 'math_variable', action: 'total', args: { statement: '#count * 2' }, arg_types: { statement: 'float' }, return: '', batch_action: true },
  ]);
  assert.deepEqual([count.instrument, count.method, count.params], ['Flow_Control', 'Set_Variable', { variable_name: 'count', value: '3', type: 'int' }]);
  assert.deepEqual([total.method, total.params.value, total.isBatchAction], ['Set_Variable', 'count * 2', true]);
  // Its schema is the built-in step's, so the card has its fields.
  assert.deepEqual(Object.keys(total.schema.parameters), ['variable_name', 'value', 'type']);
});
