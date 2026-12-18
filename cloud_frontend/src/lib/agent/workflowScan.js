'use strict';
// A saved workflow's open inputs and its outputs, from its body, for Node code that cannot import
// the TypeScript originals in packages/shared-ui/src/workflowBody.ts (scanDynamicParams,
// scanReturnVars). Same rules: an arg whose value is "#name" is an input, a `return` (or
// `returnVar`) is a comma list of outputs, and `return_bindings` name outputs too.
//
// A disabled step (`disabled: true`) is not part of the workflow: it asks for nothing and saves
// nothing, and a disabled If or While takes its block with it, through the matching End. The same
// rule as `activeBlocks` there and `active_blocks` on the edge (workflows.py).
const END = { If: 'End_If', While: 'End_While' };
const flow = (s) => (s && (s.instrument === 'Flow_Control' || s.instrument === 'Flow Control') ? String(s.method || s.action || '') : '');

function activeSteps(steps) {
  const out = [];
  for (let i = 0; i < steps.length; i++) {
    const method = flow(steps[i]);
    const off = steps[i] && (steps[i].disabled || steps[i].isHidden) && !['Else', 'End_If', 'End_While'].includes(method);
    if (!off) { out.push(steps[i]); continue; }
    if (!END[method]) continue;
    let depth = 0;
    for (let j = i + 1; j < steps.length; j++) {
      const m = flow(steps[j]);
      if (m === method) depth++;
      else if (m === END[method]) {
        if (depth === 0) { i = j; break; }
        depth--;
      }
    }
  }
  return out;
}

const stepsOf = (body) => ['prep', 'script', 'sequence', 'cleanup'].flatMap((k) => (Array.isArray(body?.[k]) ? activeSteps(body[k]) : []));

function walk(value, found) {
  if (typeof value === 'string') {
    const m = /^#\s*([A-Za-z_]\w*)\s*$/.exec(value);
    if (m) found.add(m[1]);
  } else if (Array.isArray(value)) value.forEach((v) => walk(v, found));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => walk(v, found));
}

function scanDynamicParams(body) {
  const found = new Set();
  for (const step of stepsOf(body)) walk(step.args || step.params || {}, found);
  const out = {};
  for (const name of found) out[name] = { type: 'str', required: true };
  return out;
}

function scanReturnVars(body) {
  const out = [];
  for (const step of stepsOf(body)) {
    const names = String(step.return || step.returnVar || '').split(',').map((s) => s.trim()).filter(Boolean);
    for (const b of step.return_bindings || step.returnBindings || []) if (b && b.var) names.push(String(b.var));
    for (const n of names) if (!out.includes(n)) out.push(n);
  }
  return out;
}

module.exports = { scanDynamicParams, scanReturnVars, activeSteps };
