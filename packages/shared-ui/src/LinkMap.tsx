"use client";

/**
 * A workflow's place among the others, drawn as one chain read top to bottom: the workflows that
 * use it above, itself in the middle, the workflows it uses below (issue 112).
 *
 * Mostly a line, sometimes a tree, so it is a tree with its branches drawn rather than a graph
 * that needs laying out. The half above is the same tree turned over: whatever links a workflow
 * sits above it, so reading down the page is always reading down the chain a run follows.
 *
 * Every workflow on it opens that workflow. What each says is what the edge already knows about
 * it: the version that runs, whether a newer one is saved, whether it still runs on this deck.
 */

import React from 'react';
import { AlertTriangle, ChevronRight, Link2, Pin, RefreshCw } from 'lucide-react';

import type { LinkMapData, LinkNode, UserNode } from './workflowLinks';
import { ioLine } from './WorkflowIO';

/** A workflow picked on the map, with the links followed to reach it (down), or none (up). */
export type LinkMapPick =
  | { direction: 'down'; path: LinkNode[] }
  | { direction: 'up'; node: UserNode };

type Props = {
  data: LinkMapData;
  /** What to call the workflow in the middle when it has no name yet. */
  selfLabel?: string;
  /** Say what the workflow in the middle takes and saves too. Off for the canvas, whose own steps
   *  the edge is not sent (only its links). */
  selfIO?: boolean;
  onPick?: (pick: LinkMapPick) => void;
};

const RAIL = 'border-gray-300 dark:border-white/15';

/** Small label on a node. Colour means something or is grey (AGENTS.md 10a). */
function Chip({ tone = 'plain', title, children }: {
  tone?: 'plain' | 'warn' | 'bad';
  title?: string;
  children: React.ReactNode;
}) {
  const look = tone === 'warn'
    ? 'bg-amber-50 border-amber-300 text-amber-700 dark:bg-amber-500/20 dark:border-amber-700/40 dark:text-amber-300'
    : tone === 'bad'
      ? 'bg-red-50 border-red-200 text-red-700 dark:bg-red-900/20 dark:border-red-800/40 dark:text-red-300'
      : 'bg-white border-gray-200 text-gray-500 dark:bg-white/5 dark:border-white/10 dark:text-gray-400';
  return (
    <span title={title} className={`inline-flex items-center gap-0.5 shrink-0 px-1.5 py-0.5 rounded border text-[10px] font-semibold ${look}`}>
      {children}
    </span>
  );
}

/** How a link resolves: pinned to a version, or following the newest. */
function LinkChip({ mode, version }: { mode?: string; version?: number | null }) {
  return mode === 'latest'
    ? <Chip title="Follows the newest saved version"><RefreshCw className="w-2.5 h-2.5" />latest{version ? ` · v${version}` : ''}</Chip>
    : <Chip title={`Pinned to v${version}: runs this version until the link is updated`}><Pin className="w-2.5 h-2.5" />v{version}</Chip>;
}

/** What it takes and what it saves: `volume → rinsed`. */
function IOLine({ text }: { text: string }) {
  if (!text) return null;
  return <span title={text} className="block truncate text-left font-mono text-[11px] text-gray-500 dark:text-gray-400">{text}</span>;
}

function NodeCard({ name, onClick, chips, muted, io }: {
  name: string;
  io?: string;
  onClick?: () => void;
  chips: React.ReactNode;
  muted?: boolean;
}) {
  const body = (
    <>
      <Link2 className="w-3.5 h-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
      {/* As written: a name a person chose. */}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-left text-xs font-medium text-gray-800 dark:text-gray-100">{name}</span>
        <IOLine text={io || ''} />
      </span>
      {chips}
      {onClick && <ChevronRight className="w-3.5 h-3.5 shrink-0 text-gray-300 dark:text-gray-600 group-hover/node:text-accent-fg" />}
    </>
  );
  const look = `group/node w-full flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border bg-gray-50 dark:bg-white/[0.03] border-gray-200 dark:border-white/10 ${muted ? 'opacity-60' : ''}`;
  if (!onClick) return <div className={look}>{body}</div>;
  return (
    <button type="button" onClick={onClick} title={`Open ${name}`}
      className={`${look} hover:border-accent-tint hover:bg-accent-soft transition-colors`}>
      {body}
    </button>
  );
}

/** What a workflow uses: itself, then the workflows it links hanging below it. */
function DownTree({ nodes, path, onPick }: {
  nodes: LinkNode[];
  path: LinkNode[];
  onPick?: (pick: LinkMapPick) => void;
}) {
  return (
    <ul className="ml-3">
      {nodes.map((node, i) => {
        const last = i === nodes.length - 1;
        const here = [...path, node];
        const dead = node.missing || node.cycle;
        return (
          <li key={`${node.name}@${node.version ?? 'latest'}`} className="relative pl-4 pt-1.5">
            {/* The branch: down the side to this node's middle, and on past it unless it is the last. */}
            <span className={`absolute left-0 top-0 border-l ${RAIL} ${last ? 'h-[1.375rem]' : 'h-full'}`} />
            <span className={`absolute left-0 top-[1.375rem] w-4 border-t ${RAIL}`} />
            <NodeCard
              name={node.name}
              muted={dead}
              io={ioLine(node)}
              onClick={!dead && onPick ? () => onPick({ direction: 'down', path: here }) : undefined}
              chips={<>
                {(node.count ?? 1) > 1 && <Chip title={`Linked by ${node.count} steps`}>×{node.count}</Chip>}
                {node.missing
                  ? <Chip tone="bad">{node.head_version ? `v${node.version} is gone` : 'missing'}</Chip>
                  : node.cycle
                    ? <Chip tone="bad" title="This leads back to a workflow above it">loop</Chip>
                    : <LinkChip mode={node.mode} version={node.version} />}
                {node.behind && (
                  <Chip tone="warn" title={`v${node.head_version} is saved. This still runs v${node.version}.`}>
                    <AlertTriangle className="w-2.5 h-2.5" />v{node.head_version} saved
                  </Chip>
                )}
                {node.runs === false && <Chip tone="bad" title="No longer runs on this deck">won&apos;t run</Chip>}
              </>}
            />
            {!!node.uses?.length && <DownTree nodes={node.uses} path={here} onPick={onPick} />}
          </li>
        );
      })}
    </ul>
  );
}

/** What uses a workflow: the same tree turned over, so whatever links a workflow sits above it. */
function UpTree({ nodes, onPick }: { nodes: UserNode[]; onPick?: (pick: LinkMapPick) => void }) {
  return (
    <ul className="ml-3">
      {nodes.map((node, i) => {
        const first = i === 0;
        const old = node.head_version != null && node.version != null && node.version !== node.head_version;
        return (
          <li key={`${node.name}@${node.version}`} className="relative pl-4 pb-1.5">
            {!!node.used_by?.length && <UpTree nodes={node.used_by} onPick={onPick} />}
            <span className={`absolute left-0 bottom-0 border-l ${RAIL} ${first ? 'h-[1.375rem]' : 'h-full'}`} />
            <span className={`absolute left-0 bottom-[1.375rem] w-4 border-t ${RAIL}`} />
            <NodeCard
              name={node.name}
              onClick={onPick ? () => onPick({ direction: 'up', node }) : undefined}
              chips={<>
                {old && <Chip title={`An older version of ${node.name}. Its newest is v${node.head_version}.`}>v{node.version}</Chip>}
                <LinkChip mode={node.link?.mode} version={node.link?.version} />
              </>}
            />
          </li>
        );
      })}
    </ul>
  );
}

export function LinkMap({ data, selfLabel, selfIO, onPick }: Props) {
  const hasUp = data.used_by.length > 0;
  const hasDown = data.uses.length > 0;

  if (!hasUp && !hasDown) {
    return (
      <p className="text-sm text-gray-400 py-8 text-center">
        Links no other workflow, and none links it.
      </p>
    );
  }

  // Each half is named on the branch that joins it to the workflow in the middle, so the word sits
  // where the eye already is and the line is not broken by a heading.
  const caption = `ml-3 pl-3 border-l ${RAIL} py-1 text-[11px] text-gray-400`;

  return (
    <div>
      {hasUp && (
        <>
          <UpTree nodes={data.used_by} onPick={onPick} />
          <p className={caption}>↑ used by</p>
        </>
      )}

      <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-accent-tint bg-accent-soft text-accent-fg">
        <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-bold">{data.name || selfLabel || 'This workflow'}</span>
          {selfIO && <IOLine text={ioLine(data)} />}
        </span>
        {data.version ? <span className="text-[10px] font-semibold opacity-80">v{data.version}</span> : null}
      </div>

      {hasDown && (
        <>
          <p className={caption}>↓ uses</p>
          <DownTree nodes={data.uses} path={[]} onPick={onPick} />
        </>
      )}
    </div>
  );
}

export default LinkMap;
