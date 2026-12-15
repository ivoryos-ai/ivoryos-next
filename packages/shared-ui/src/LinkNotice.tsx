"use client";

/**
 * "A workflow this one uses has changed", said where the workflow is being worked on.
 *
 * A link to a saved workflow is a dependency on something another edit can change, and the change
 * may be several links away: workflow 3 uses workflow 2, which uses workflow 1, and a new version
 * of workflow 1 said nothing in workflow 3. The notice never changes what runs. A pinned link
 * keeps its version until someone updates it, and a link that follows the newest version has
 * already taken the change; either way the person is told, and decides.
 *
 * One line: the first change, how many more, the way to the chain, and a way to close it. Closing
 * is remembered by the host for these changes only, so the next change says so again.
 *
 * A loop is the exception: it is not news but a workflow that will not run, so it is said first,
 * with the step to take out, and cannot be closed. It shows as the loop is made, before a save.
 */

import React from 'react';
import { AlertTriangle, X } from 'lucide-react';

import { linkChangeText, loopPath, viaText, type LinkChange } from './workflowLinks';

type Props = {
  changes: LinkChange[];
  /** Opens the chain (the Links view of the drawer). */
  onView?: () => void;
  onDismiss?: () => void;
};

export function LinkNotice({ changes, onView, onDismiss }: Props) {
  if (!changes.length) return null;
  const first = changes[0];
  const rest = changes.length - 1;
  const loop = first.kind === 'loop';
  const bad = loop || changes.some(c => c.kind === 'missing');
  const everything = changes
    .map(c => `${c.name}: ${linkChangeText(c)}${c.via.length ? ` (${viaText(c.via)})` : ''}`)
    .join('\n');

  return (
    <div
      role="status"
      title={everything}
      className={`shrink-0 flex items-center gap-2 px-6 py-1.5 border-b text-xs ${bad
        ? 'bg-red-50 border-red-200 text-red-700 dark:bg-red-900/20 dark:border-red-800/40 dark:text-red-300'
        : 'bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-500/10 dark:border-amber-700/40 dark:text-amber-300'}`}
    >
      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        {loop ? <>
          <strong className="font-semibold">Loop: {loopPath(first).join(' › ')}.</strong>
          {' '}This will not run until the {first.via[0] || first.name} step is taken out.
        </> : <>
          <strong className="font-semibold">{first.name}</strong> {linkChangeText(first)}
          {first.via.length > 0 && <span className="opacity-70"> · {viaText(first.via)}</span>}
        </>}
        {rest > 0 && <span className="opacity-70"> · and {rest} more</span>}
      </span>
      {onView && (
        <button type="button" onClick={onView}
          className="shrink-0 px-2 py-0.5 rounded border font-semibold bg-white/70 border-current/30 hover:bg-white dark:bg-white/5 dark:hover:bg-white/10">
          See links
        </button>
      )}
      {onDismiss && !loop && (
        <button type="button" onClick={onDismiss} title="Close until something else changes" aria-label="Close"
          className="shrink-0 p-1 -mr-1 rounded hover:bg-black/5 dark:hover:bg-white/10">
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}

export default LinkNotice;
