"use client";

/**
 * What a linked workflow takes in and what it gives back, said where the link is looked at.
 *
 * A link is one card standing in for a whole workflow, and the two things the workflow around it
 * needs to know were nowhere on it: which values it runs with, and which names later steps can
 * read once it has run. With links inside links the answer is further down than anyone reads, so
 * the edge works it out (workflows.py `workflow_io`) and this draws it.
 *
 * An input is one of three things, and telling them apart is the point: a value given here, a
 * value an earlier step saved (`#rinsed`, reused), or one still open, which the run asks for (a
 * field on Once, a column on Iterate, the search space on Optimize).
 */

import React from 'react';
import { CornerLeftUp } from 'lucide-react';

import { valueText } from './paramTypes';
import { viaText, type LinkNode, type WorkflowIO } from './workflowLinks';

/** The name a whole-value `#name` reads, or null for anything else. */
export const referenceName = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.startsWith('#') && text.length > 1 ? text.slice(1).trim() : null;
};

const SAVED = 'Saved by an earlier step: this reads its value';
const OPEN = 'Nothing before this saves it: the run asks for it';

/** A `#name`, marked when it reuses what an earlier step saved. */
export function Reference({ name, reused }: { name: string; reused: boolean }) {
  return (
    <span title={reused ? SAVED : OPEN} className="inline-flex items-center gap-0.5 rounded bg-gray-100 px-1 text-gray-900 dark:bg-white/10 dark:text-white">
      {reused && <CornerLeftUp className="w-2.5 h-2.5 shrink-0 text-gray-500 dark:text-gray-400" aria-label="from an earlier step" />}
      #{name}
    </span>
  );
}

type Row = { name: string; value?: React.ReactNode; note?: string; title?: string };

function Rows({ label, rows, empty }: { label: string; rows: Row[]; empty: string }) {
  return (
    <div className="flex gap-2">
      <dt className="w-14 shrink-0 text-[10px] font-semibold text-gray-400 leading-5">{label}</dt>
      <dd className="min-w-0 flex-1 text-[12px] leading-5">
        {rows.length === 0 && <span className="text-gray-400">{empty}</span>}
        {rows.map(row => (
          <div key={row.name} title={row.title} className="flex items-baseline gap-x-1.5 flex-wrap">
            <span className="font-mono text-gray-800 dark:text-gray-100 break-all">{row.name}</span>
            {row.value !== undefined && <span className="font-mono text-gray-800 dark:text-gray-100 break-all">{row.value}</span>}
            {row.note && <span className="text-[11px] text-gray-400 dark:text-gray-500">{row.note}</span>}
          </div>
        ))}
      </dd>
    </div>
  );
}

export function WorkflowIOPanel({ io, params, saved, renames, asStep, asLink }: {
  io: WorkflowIO;
  /** The values the link gives it. */
  params: Record<string, any>;
  /** The names saved before the link runs. */
  saved: ReadonlySet<string>;
  /** The outputs the link saves under another name. */
  renames?: Record<string, string>;
  /** Used as a step, so only what its main steps read matters. */
  asStep?: boolean;
  /** Shown as a link of something; a saved workflow opened on its own has no values yet. */
  asLink?: boolean;
}) {
  const inputs: Row[] = (io.inputs || []).filter(i => !asStep || i.main !== false).map(input => {
    if (!asLink) return { name: input.name, note: input.type };
    const value = params[input.name];
    const reference = referenceName(value);
    if (reference !== null) {
      const reused = saved.has(reference);
      return { name: input.name, value: <>= <Reference name={reference} reused={reused} /></>, note: reused ? 'from an earlier step' : 'filled in at run' };
    }
    if (value === undefined || value === '') {
      // Nothing given: the workflow's own `#name` is left for the run, which may have it by then.
      return { name: input.name, note: saved.has(input.name) ? 'from an earlier step' : 'filled in at run' };
    }
    return { name: input.name, value: `= ${typeof value === 'object' && value !== null ? JSON.stringify(value) : valueText(value)}` };
  });
  (io.open || []).forEach(open => inputs.push({
    name: open.name,
    note: saved.has(open.name) ? 'from an earlier step' : `filled in at run, for ${open.via[open.via.length - 1]}`,
    title: viaText(open.via),
  }));
  const outputs: Row[] = (io.outputs || []).map(output => {
    const name = renames?.[output.path];
    return {
      name: name || output.path,
      note: name ? `${output.path} in the workflow` : output.via?.length ? `from ${output.via[output.via.length - 1]}` : undefined,
      title: viaText(output.via),
    };
  });

  return (
    <dl className="mb-4 space-y-1.5 rounded-lg border border-gray-200 dark:border-white/10 px-3 py-2">
      <Rows label="Inputs" rows={inputs} empty="none" />
      <Rows label="Outputs" rows={outputs} empty="nothing saved" />
    </dl>
  );
}

/** `volume → rinsed`: one line under a workflow on the map. Nothing for one that has neither. */
export function ioLine(node: Pick<LinkNode, 'inputs' | 'open' | 'outputs'>): string {
  const takes = [...(node.inputs || []).filter(i => i.main !== false).map(i => i.name), ...(node.open || []).map(o => o.name)];
  const gives = (node.outputs || []).map(o => o.path);
  if (!takes.length && !gives.length) return '';
  return `${takes.join(', ')}${takes.length ? ' ' : ''}→ ${gives.join(', ') || 'nothing saved'}`;
}
