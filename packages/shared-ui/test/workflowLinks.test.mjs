// What the pages say about a chain of linked workflows (issues 111, 112). The walk itself is the
// edge's (tests/automated/test_workflow_link_map.py); these are the words drawn from its answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { importSource } from './tsImport.mjs';

const { linkChangeKey, linkChangeText, viaText, countLinked, describeUsers } = await importSource('workflowLinks');

test('a change says what happened to the version that runs', () => {
  assert.equal(linkChangeText({ kind: 'behind', name: 'wash', via: [], version: 1, head_version: 2 }),
    'v2 saved, this still runs v1');
  assert.equal(linkChangeText({ kind: 'followed', name: 'wash', via: [], head_version: 3 }),
    'changed, this now runs v3');
  assert.equal(linkChangeText({ kind: 'missing', name: 'wash', via: [], version: 7, head_version: 2 }),
    'v7 no longer exists');
  assert.equal(linkChangeText({ kind: 'missing', name: 'wash', via: [], head_version: null }),
    'no longer exists');
});

test('a closed notice stays closed for that change and no other', () => {
  const v2 = { kind: 'behind', name: 'wash', via: ['prep'], version: 1, head_version: 2 };
  // The same change reached another way is the same news.
  assert.equal(linkChangeKey(v2), linkChangeKey({ ...v2, via: [] }));
  // The next version is not.
  assert.notEqual(linkChangeKey(v2), linkChangeKey({ ...v2, head_version: 3 }));
  assert.notEqual(linkChangeKey(v2), linkChangeKey({ ...v2, kind: 'followed' }));
});

test('the path is said only for a workflow reached through another', () => {
  assert.equal(viaText([]), '');
  assert.equal(viaText(undefined), '');
  assert.equal(viaText(['wf2']), 'through wf2');
  assert.equal(viaText(['wf3', 'wf2']), 'through wf3 › wf2');
});

test('a workflow linked along two branches is counted once', () => {
  const wash = { name: 'wash', mode: 'pinned', version: 1, uses: [] };
  assert.equal(countLinked([{ name: 'a', mode: 'pinned', uses: [wash] }, { name: 'b', mode: 'latest', uses: [wash] }]), 3);
  assert.equal(countLinked(undefined), 0);
});

test('the save warning tells followers from pinned users, with the path and version', () => {
  const said = describeUsers([
    { name: 'calibration', direct: true, via: [], follows: true, versions: [] },
    { name: 'prepare', direct: true, via: [], follows: false, versions: [1] },
    { name: 'screen', direct: false, via: ['prepare'], follows: false, versions: [1, 2] },
  ]);
  assert.deepEqual(said.follows, ['calibration']);
  assert.deepEqual(said.pinned, ['prepare (on v1)', 'screen (through prepare, on v1, v2)']);
});
