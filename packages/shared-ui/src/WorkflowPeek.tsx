"use client";

/**
 * Right-hand drawer for reading a linked workflow, and for moving along a chain of them.
 *
 * A link is one card standing in for a whole protocol, and its steps are otherwise invisible until
 * the run is already underway. Unlike a copy — which can simply be expanded in place, because its
 * steps genuinely belong to this workflow — a link's steps belong to a different workflow and are
 * read-only here. A drawer rather than a modal so the canvas stays visible beside it: the point is
 * usually to compare the linked steps against what surrounds them.
 *
 * A link inside the workflow shown opens in the same drawer, the way stepping into a function
 * does, with the way back along the top (workflow 3 › workflow 2 › workflow 1). It used to be one
 * plain row that could not be opened, so seeing what workflow 3 really runs meant opening each
 * workflow in turn (issue 112). The Links tab draws the whole chain around the workflow shown,
 * what uses it above and what it uses below, and every workflow on it opens here too.
 *
 * It is also the Library's preview (issue 113): the card keeps only what helps pick a workflow, and
 * the details are here. A host that can read a workflow's versions gets a History tab: when it was
 * made and last saved, and every version, each one openable.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, ChevronRight, Layers, Link2, PencilLine, Scissors, X } from 'lucide-react';

import {
  LIBRARY_INSTRUMENT, activeBlocks, disabledBy, flattenSavedBody, linkRenames, savedStepNames, scanDynamicParams, workflowOutputs,
  type SavedWorkflowBody,
} from './workflowBody';
import { valueText } from './paramTypes';
import { besideDock, drawerBesideDock } from './dockSpace';
import { LinkMap, type LinkMapPick } from './LinkMap';
import { countLinked, linkChangeText, linkNodeOf, viaText, type LinkMapData, type LinkNode, type WorkflowIO } from './workflowLinks';
import { Reference, WorkflowIOPanel, referenceName } from './WorkflowIO';

export type WorkflowPeekTarget = {
  name: string;
  version?: number;
  mode?: 'pinned' | 'latest';
  /** Values the caller filled in for the workflow's `#vars`, so the preview shows real numbers. */
  params?: Record<string, any>;
  /** The names saved by the steps before the link, so a `#name` it is given can be told apart: an
   *  earlier step's value, or one the run still has to ask for. */
  saved?: string[];
  /** The outputs the link saves under another name: `{name in the workflow: name here}`. */
  renames?: Record<string, string>;
  /**
   * The workflow being edited, rather than a saved one: it has no steps to show here (they are on
   * the canvas beside the drawer), only its links.
   */
  canvas?: boolean;
};

/** One saved version, as the edge lists them (`GET /api/workflows/{name}/versions`, newest first). */
export type WorkflowVersionEntry = {
  version: number;
  /** When it was saved, in milliseconds. */
  updated_at: number;
  note?: string;
  author?: string;
  steps: number;
};

type View = 'steps' | 'links' | 'history';

type Props = {
  target: WorkflowPeekTarget | null;
  /**
   * The target's steps, when the host has them. Leave undefined to have the drawer read them
   * with `loadWorkflow`, as it does for every workflow opened from inside it.
   */
  body?: SavedWorkflowBody | null;
  isLoading?: boolean;
  error?: string | null;
  /** Head version, when newer than the pinned one. */
  latestVersion?: number;
  onClose: () => void;
  onDetach?: () => void;
  onUpdate?: () => void;
  /** Opens the linked workflow itself for editing. Host-provided: only the page knows how to
   *  deal with whatever is currently unsaved on the canvas. */
  onEdit?: () => void;
  /** The same, for a workflow reached by moving along the chain, and for a version opened from
   *  History (any workflow, the target included). */
  onEditOther?: (name: string, version?: number) => void;
  /** Where Edit goes, for the button's text. Cloud edits in Edge Sequence, not the Designer. */
  editLabel?: string;
  /** A line under the name, when the host has something to say about these steps. */
  note?: React.ReactNode;
  /**
   * The workflow is being used as a step inside another, where only its main steps run
   * (workflowBody.ts mainOnlyLink): its Prep and Cleanup are shown, marked as not run here.
   * Cloud leaves this off: a workflow node there is the run, and runs all three.
   */
  mainOnly?: boolean;
  /** Reads one saved workflow, at a version or the newest. Without it a link inside is a plain row. */
  loadWorkflow?: (name: string, version?: number) => Promise<SavedWorkflowBody>;
  /** Reads the chain around a workflow (workflowLinks.ts). Without it there is no Links tab. */
  loadLinks?: (target: WorkflowPeekTarget) => Promise<LinkMapData>;
  /** Reads a workflow's saved versions, newest first. Without it there is no History tab. */
  loadVersions?: (name: string) => Promise<WorkflowVersionEntry[]>;
  /** Where the drawer was opened from, as the first step of the way back: the workflow on the canvas. */
  origin?: string;
  /** Which tab to open on. */
  view?: View;
  /** Changes when the saved workflows do, so what was read is read again. */
  revision?: string | number;
};

const PHASES: { key: 'prep' | 'script' | 'cleanup'; label: string }[] = [
  { key: 'prep', label: 'Prep' },
  { key: 'script', label: 'Main' },
  { key: 'cleanup', label: 'Cleanup' },
];

function phaseBlocks(body: SavedWorkflowBody | null, key: 'prep' | 'script' | 'cleanup') {
  if (!body) return [];
  if (key === 'script') return body.script || body.sequence || [];
  return body[key] || [];
}

/** flattenSavedBody takes an optional body; null is this component's "nothing loaded" state. */
function stepCount(body: SavedWorkflowBody | null) {
  return flattenSavedBody(body ?? undefined).length;
}

/** Substitute the caller's values for `#var` placeholders, matching what expansion will do. */
function resolved(value: any, params: Record<string, any>): any {
  if (typeof value === 'string' && value.startsWith('#')) {
    const supplied = params[value.substring(1)];
    if (supplied !== undefined && supplied !== '') return supplied;
  }
  if (Array.isArray(value)) return value.map((v) => resolved(v, params));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolved(v, params)]));
  }
  return value;
}

const keyOf = (t: WorkflowPeekTarget) =>
  `${t.canvas ? 'canvas:' : ''}${t.name}@${t.mode === 'latest' || !t.version ? 'latest' : t.version}`;

/** The version to ask for: none for a link that follows the newest. */
const versionOf = (t: WorkflowPeekTarget) => (t.mode === 'latest' ? undefined : t.version);

const crumbFromNode = (node: LinkNode): WorkflowPeekTarget => ({
  name: node.name,
  version: node.version ?? undefined,
  mode: node.mode,
});

type Loaded<T> = { key: string; value?: T; error?: string };

const savedAt = (ms: number) => (ms ? new Date(ms).toLocaleString() : 'unknown time');

/**
 * When a workflow was first and last saved, and every version, newest first. The dates used to be
 * on every Library card, which is the wrong place for something hardly anyone needs at a glance; the
 * Library sorts by them still.
 */
function VersionHistory({ versions, pinned, onOpen, editLabel }: {
  versions: WorkflowVersionEntry[];
  pinned?: number;
  onOpen?: (version: number, newest: boolean) => void;
  editLabel?: string;
}) {
  const newest = versions[0];
  const first = versions[versions.length - 1];
  return (
    <>
      <dl className="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
        <dt className="text-gray-400">First saved</dt>
        <dd className="text-gray-700 dark:text-gray-200">{savedAt(first.updated_at)}</dd>
        <dt className="text-gray-400">Last saved</dt>
        <dd className="text-gray-700 dark:text-gray-200">
          {savedAt(newest.updated_at)}
          <span className="text-gray-400"> · {versions.length === 1 ? '1 version' : `${versions.length} versions`}</span>
        </dd>
      </dl>
      <ul className="space-y-1.5">
        {versions.map(v => {
          const isNewest = v.version === newest.version;
          return (
            <li key={v.version} className="flex items-center justify-between gap-3 px-2.5 py-2 rounded-lg bg-gray-50 dark:bg-white/[0.03] border border-gray-100 dark:border-white/5">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-bold text-gray-800 dark:text-gray-100">v{v.version}</span>
                  {isNewest && (
                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-gray-200 text-gray-600 dark:bg-white/10 dark:text-gray-300">newest</span>
                  )}
                  {pinned === v.version && !isNewest && (
                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-amber-50 border-amber-300 text-amber-700 dark:bg-amber-500/20 dark:border-amber-700/40 dark:text-amber-300">this link runs it</span>
                  )}
                  <span className="text-[11px] text-gray-400">{v.steps === 1 ? '1 step' : `${v.steps} steps`}</span>
                </div>
                <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5 break-words">
                  {savedAt(v.updated_at)}
                  {v.author ? ` · ${v.author}` : ''}
                  {v.note ? ` · ${v.note}` : ''}
                </p>
              </div>
              {onOpen && (
                <button
                  type="button"
                  onClick={() => onOpen(v.version, isNewest)}
                  title={isNewest
                    ? `Opens v${v.version} in ${editLabel || 'the Designer'}`
                    : `Opens v${v.version} in ${editLabel || 'the Designer'}. Nothing is rolled back until it is saved, which makes it the newest.`}
                  className="shrink-0 px-3 py-1.5 text-xs font-medium rounded-lg bg-white border border-gray-200 text-gray-700 hover:bg-gray-50 dark:bg-white/5 dark:border-white/10 dark:text-gray-300 dark:hover:bg-white/10"
                >
                  Open
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function WorkflowPeek({
  target, body, isLoading, error, latestVersion, onClose, onDetach, onUpdate, onEdit, onEditOther,
  editLabel, note, mainOnly, loadWorkflow, loadLinks, loadVersions, origin, view: openOn, revision,
}: Props) {
  // The way here: the target first, then each workflow stepped into. `past` is the ways left
  // behind by a jump to a workflow that is not below the one shown (one that uses it).
  const [trail, setTrail] = useState<WorkflowPeekTarget[]>([]);
  const [past, setPast] = useState<WorkflowPeekTarget[][]>([]);
  const [view, setView] = useState<View>('steps');
  const [bodies, setBodies] = useState<Loaded<SavedWorkflowBody>>({ key: '' });
  const [links, setLinks] = useState<Loaded<LinkMapData>>({ key: '' });
  const [versions, setVersions] = useState<Loaded<WorkflowVersionEntry[]>>({ key: '' });

  const targetKey = target ? keyOf(target) : '';
  useEffect(() => {
    setTrail(target ? [target] : []);
    setPast([]);
    setView(target?.canvas || openOn === 'links' ? 'links' : openOn === 'history' && loadVersions ? 'history' : 'steps');
    // Opened again on the same link is the same place; a new target starts over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, openOn]);

  // The latest of each loader, so a host passing a new function each render reads nothing twice.
  const loaders = useRef({ loadWorkflow, loadLinks, loadVersions });
  loaders.current = { loadWorkflow, loadLinks, loadVersions };

  const current = trail[trail.length - 1] ?? target;
  const currentKey = current ? keyOf(current) : '';
  // The target's own steps come from the host when it has them (the Designer already holds the
  // version a block is pinned to; Cloud holds what the device published).
  const atTarget = !!target && trail.length <= 1 && currentKey === targetKey;
  const hostHasBody = atTarget && body !== undefined;
  const isCanvas = !!current?.canvas;

  useEffect(() => {
    if (!current || isCanvas || hostHasBody) return;
    const load = loaders.current.loadWorkflow;
    const key = `${currentKey}#${revision ?? ''}`;
    if (!load) { setBodies({ key, error: `'${current.name}' cannot be read from here.` }); return; }
    let live = true;
    setBodies(prev => (prev.key === key ? prev : { key }));
    load(current.name, versionOf(current))
      .then(value => { if (live) setBodies({ key, value }); })
      .catch(e => { if (live) setBodies({ key, error: `Could not read '${current.name}' (${e?.message || e}).` }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentKey, hostHasBody, isCanvas, revision]);

  const canMap = !!loadLinks;
  useEffect(() => {
    if (!current || !canMap) return;
    const key = `${currentKey}#${revision ?? ''}`;
    let live = true;
    setLinks(prev => (prev.key === key ? prev : { key }));
    loaders.current.loadLinks!(current)
      .then(value => { if (live) setLinks({ key, value }); })
      .catch(e => { if (live) setLinks({ key, error: String(e?.message || e) }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentKey, canMap, revision]);

  // Versions belong to the workflow, not to the version shown, so they are keyed by name. Read only
  // once the tab is opened: most previews are opened for the steps.
  const canHistory = !!loadVersions;
  const historyKey = current && !isCanvas ? `${current.name}#${revision ?? ''}` : '';
  useEffect(() => {
    if (!historyKey || !current || !canHistory || view !== 'history') return;
    let live = true;
    setVersions(prev => (prev.key === historyKey ? prev : { key: historyKey }));
    loaders.current.loadVersions!(current.name)
      .then(value => { if (live) setVersions({ key: historyKey, value }); })
      .catch(e => { if (live) setVersions({ key: historyKey, error: `Could not read the versions of '${current.name}' (${e?.message || e}).` }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyKey, canHistory, view]);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target, onClose]);

  const stepInto = useCallback((steps: WorkflowPeekTarget[], to: View = 'steps') => {
    setTrail(prev => [...prev, ...steps]);
    setView(to);
  }, []);

  const loadKey = `${currentKey}#${revision ?? ''}`;
  const shownBody: SavedWorkflowBody | null = hostHasBody
    ? (body ?? null)
    : (bodies.key === loadKey ? bodies.value ?? null : null);
  const shownError = hostHasBody ? error : (bodies.key === loadKey ? bodies.error : null);
  const shownLoading = hostHasBody ? !!isLoading : (!isCanvas && bodies.key === loadKey && !bodies.value && !bodies.error);
  const map = links.key === loadKey ? links.value : undefined;

  if (!target || !current) return null;

  const params = current.params || {};
  const total = stepCount(shownBody);
  const tracksLatest = current.mode === 'latest';
  const head = atTarget && latestVersion ? latestVersion : map?.head_version ?? undefined;
  const isStale = !isCanvas && !!(head && current.version && head > current.version && !tracksLatest);
  // Inside another workflow a link is a step: its main steps only, whatever the host said of the target.
  const stepOnly = atTarget ? !!mainOnly : trail.length > 1;
  const parent = trail.length > 1 ? trail[trail.length - 2] : null;
  // What it takes and what it saves. The edge's answer when the host can ask for it; otherwise
  // read off the steps in hand, unless some are links: their steps are not here to read, and
  // "nothing saved" would be wrong.
  const holdsLinks = flattenSavedBody(shownBody ?? undefined).some((b: any) => b.instrument === LIBRARY_INSTRUMENT);
  const io: WorkflowIO | null = isCanvas ? null : map?.outputs ? map : shownBody && !holdsLinks && !canMap ? {
    inputs: Object.entries(scanDynamicParams(shownBody, () => [])).map(([name, p]: [string, any]) => ({ name, type: p.type })),
    outputs: workflowOutputs(shownBody, () => []),
  } : null;
  const savedBefore = new Set(current.saved || []);
  const outputsOfLink = (block: any) =>
    (linkNodeOf(map?.uses, String(block.action || block.method || ''), block.ref)?.outputs || []).map(o => o.path);
  const linkedCount = map ? countLinked(map.uses) + map.users.length : 0;
  const tabs: View[] = isCanvas ? [] : ['steps', ...(canMap ? ['links' as View] : []), ...(canHistory ? ['history' as View] : [])];
  const showTabs = tabs.length > 1;
  const shownVersions = versions.key === historyKey ? versions : null;
  // Shown as a link of something (a step on the canvas, a node on Cloud, a step of the workflow
  // above), or as a saved workflow opened on its own (from the Library, or one that uses another).
  const asLink = trail.length > 1 || (atTarget && (!!origin || hostHasBody));
  // Which version this is, on hover: the card or row that opened it already says.
  const versionNote = isCanvas ? undefined
    : tracksLatest || !current.version ? 'Runs the newest saved version'
    : `${asLink ? 'Pinned to ' : ''}v${current.version}`;

  const pick = (p: LinkMapPick) => {
    if (p.direction === 'down') { stepInto(p.path.map(crumbFromNode)); return; }
    // A workflow that uses this one is not below it: start a new way from there, keeping this
    // one to come back to.
    setPast(prev => [...prev, trail]);
    setTrail([{ name: p.node.name, version: p.node.version ?? undefined, mode: 'pinned' }]);
    setView('links');
  };

  const back = () => {
    const before = past[past.length - 1];
    if (before) { setPast(past.slice(0, -1)); setTrail(before); }
  };
  // The breadcrumb is the way back. Only a jump to a workflow that uses this one leaves it, and
  // only there is a Back arrow needed.
  const jumped = trail.length <= 1 && past.length > 0;

  return (
    <>
      {/* Deliberately light: the canvas behind stays legible, since the reason to open this is to
          read the linked steps against the steps around them. A click on it does nothing: the
          panel is moved around in, and one stray click lost the place. */}
      <div className="fixed inset-0 z-[110] bg-black/20" style={besideDock} />

      <aside style={drawerBesideDock('28rem')} className="fixed inset-y-0 right-0 z-[120] w-full flex flex-col bg-white dark:bg-[#111] border-l border-gray-200 dark:border-white/10 shadow-2xl">
        <header className="shrink-0 px-4 py-3.5 border-b border-gray-200 dark:border-white/10">
          {/* The breadcrumb: the way here, each workflow on it a click back. It starts at the one on
              the canvas, which is only named: going there would close the panel, and that is what
              the close button is for. */}
          {(origin || trail.length > 1 || jumped) && (
            <nav aria-label="Breadcrumb" className="flex items-center gap-1 flex-wrap mb-2 text-[11px] text-gray-500 dark:text-gray-400">
              {jumped && (
                <button type="button" onClick={back} title="Back" aria-label="Back"
                  className="p-1 -ml-1 rounded hover:bg-gray-100 dark:hover:bg-white/10 hover:text-gray-800 dark:hover:text-gray-100">
                  <ArrowLeft className="w-3.5 h-3.5" />
                </button>
              )}
              {origin && past.length === 0 && (
                <>
                  <span className="max-w-[10rem] truncate">{origin}</span>
                  <ChevronRight className="w-3 h-3 shrink-0 opacity-50" />
                </>
              )}
              {trail.map((crumb, i) => {
                const last = i === trail.length - 1;
                return (
                  <React.Fragment key={`${i}:${keyOf(crumb)}`}>
                    {last ? (
                      <span className="max-w-[10rem] truncate font-semibold text-gray-800 dark:text-gray-100">{crumb.name}</span>
                    ) : (
                      <button type="button" onClick={() => setTrail(trail.slice(0, i + 1))}
                        className="max-w-[10rem] truncate hover:text-gray-800 dark:hover:text-gray-100 hover:underline">
                        {crumb.name}
                      </button>
                    )}
                    {!last && <ChevronRight className="w-3 h-3 shrink-0 opacity-50" />}
                  </React.Fragment>
                );
              })}
            </nav>
          )}

          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              {/* Verbatim — a user-chosen workflow name, not an introspected identifier. */}
              <h2 title={versionNote} className="text-base font-bold text-gray-900 dark:text-white break-words">
                {current.name}
              </h2>
              {shownBody?.description && (
                <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5 break-words">{shownBody.description}</p>
              )}
            </div>
            <button
              onClick={onClose}
              aria-label="Close"
              className="p-1.5 -mr-1 shrink-0 rounded-md text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-white/10 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {atTarget && !isCanvas && asLink && view === 'steps' && note && (
            <p className="mt-2.5 text-[11px] text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-white/[0.03] border border-gray-200 dark:border-white/10 rounded-lg px-2 py-1.5">
              {note}
            </p>
          )}

          {isStale && atTarget && onUpdate && (
            <button
              onClick={onUpdate}
              className="mt-2 w-full inline-flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg border text-[11px] font-bold bg-amber-50 border-amber-300 text-amber-700 hover:bg-amber-100 dark:bg-amber-500/20 dark:border-amber-700/40 dark:text-amber-300"
            >
              <AlertTriangle className="w-3 h-3" />
              v{head} is available — update this step
            </button>
          )}
          {/* Further down the chain the link belongs to the workflow above, so it is updated there. */}
          {isStale && !(atTarget && onUpdate) && (
            <p className="mt-2 flex items-center gap-1.5 px-2 py-1.5 rounded-lg border text-[11px] font-semibold bg-amber-50 border-amber-300 text-amber-700 dark:bg-amber-500/20 dark:border-amber-700/40 dark:text-amber-300">
              <AlertTriangle className="w-3 h-3 shrink-0" />
              <span>v{head} is saved{parent ? <>. The link is in <strong>{parent.name}</strong></> : ''}</span>
            </p>
          )}

          {showTabs && (
            <div className="mt-3 -mb-3.5 flex gap-4 text-xs font-semibold">
              {tabs.map(tab => (
                <button key={tab} type="button" onClick={() => setView(tab)}
                  className={`pb-2 border-b-2 transition-colors ${view === tab
                    ? 'border-accent text-accent-fg'
                    : 'border-transparent text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'}`}>
                  {tab === 'steps' ? 'Steps' : tab === 'links' ? 'Links' : 'History'}
                  {tab === 'links' && linkedCount > 0 && (
                    <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-gray-100 dark:bg-white/10 text-[10px] text-gray-500 dark:text-gray-400">{linkedCount}</span>
                  )}
                  {tab === 'links' && !!map?.changes.length && (
                    <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-amber-500 align-middle" title="A workflow this uses has changed" />
                  )}
                </button>
              ))}
            </div>
          )}
        </header>

        <div className="flex-1 overflow-y-auto px-4 py-3">
          {view === 'history' && !isCanvas ? (
            <>
              {!shownVersions?.value && !shownVersions?.error && <p className="text-sm text-gray-400 py-8 text-center">Loading…</p>}
              {shownVersions?.error && (
                <div className="flex items-start gap-2 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-500/30">
                  <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                  <p className="text-xs text-red-600 dark:text-red-300 break-words">{shownVersions.error}</p>
                </div>
              )}
              {shownVersions?.value?.length === 0 && <p className="text-sm text-gray-400 py-8 text-center">No history recorded yet.</p>}
              {!!shownVersions?.value?.length && (
                <VersionHistory
                  versions={shownVersions.value}
                  // The version a link runs, worth pointing out only when it is not the newest.
                  pinned={asLink && !tracksLatest ? current.version : undefined}
                  onOpen={onEditOther ? (version, newest) => onEditOther(current.name, newest ? undefined : version) : undefined}
                  editLabel={editLabel}
                />
              )}
            </>
          ) : view === 'links' || isCanvas ? (
            <>
              {!map && !links.error && <p className="text-sm text-gray-400 py-8 text-center">Loading…</p>}
              {links.key === loadKey && links.error && (
                <div className="flex items-start gap-2 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-500/30">
                  <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                  <p className="text-xs text-red-600 dark:text-red-300 break-words">{links.error}</p>
                </div>
              )}
              {map && (
                <>
                  {map.changes.length > 0 && (
                    <ul className="mb-3 space-y-1">
                      {map.changes.map((change, i) => (
                        <li key={i} className={`flex items-start gap-1.5 px-2 py-1.5 rounded-lg border text-[11px] ${change.kind === 'missing'
                          ? 'bg-red-50 border-red-200 text-red-700 dark:bg-red-900/20 dark:border-red-800/40 dark:text-red-300'
                          : 'bg-amber-50 border-amber-300 text-amber-700 dark:bg-amber-500/20 dark:border-amber-700/40 dark:text-amber-300'}`}>
                          <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                          <span className="min-w-0 break-words">
                            <strong className="font-semibold">{change.name}</strong> {linkChangeText(change)}
                            {change.via.length > 0 && <span className="opacity-70"> · {viaText(change.via)}</span>}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <LinkMap data={map} selfLabel={current.name} selfIO={!isCanvas} onPick={pick} />
                </>
              )}
            </>
          ) : (
            <>
              {shownLoading && <p className="text-sm text-gray-400 py-8 text-center">Loading…</p>}

              {shownError && !shownLoading && (
                <div className="flex items-start gap-2 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-500/30">
                  <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                  <p className="text-xs text-red-600 dark:text-red-300 break-words">{shownError}</p>
                </div>
              )}

              {!shownLoading && !shownError && total === 0 && (
                <p className="text-sm text-gray-400 py-8 text-center">This workflow has no steps.</p>
              )}

              {!shownLoading && !shownError && io && total > 0 && (
                <WorkflowIOPanel io={io} params={params} saved={savedBefore} renames={current.renames}
                  asStep={stepOnly} asLink={asLink} />
              )}

              {!shownLoading && !shownError && PHASES.map(({ key, label }) => {
                const blocks = phaseBlocks(shownBody, key);
                if (!blocks.length) return null;
                const notRun = stepOnly && key !== 'script';
                // Steps switched off in this workflow: shown, dimmed, and not run (disabledBy).
                const offSteps = disabledBy(blocks);
                // What each step here can read, and what it leaves for the next.
                const readable = new Set(savedBefore);
                if (!stepOnly && key !== 'prep') activeBlocks(phaseBlocks(shownBody, 'prep')).forEach(b => savedStepNames(b, () => outputsOfLink(b)).forEach(n => readable.add(n)));
                if (!stepOnly && key === 'cleanup') activeBlocks(phaseBlocks(shownBody, 'script')).forEach(b => savedStepNames(b, () => outputsOfLink(b)).forEach(n => readable.add(n)));
                return (
                  <section key={key} className={`mb-4 last:mb-0 ${notRun ? 'opacity-50' : ''}`}
                    title={notRun ? `Not run here: used as a step, a workflow runs its main steps only. Its ${label.toLowerCase()} runs when it is run on its own or as a stage.` : undefined}>
                    <div className="flex items-center gap-2 mb-1.5">
                      <div className="h-px bg-gray-200 dark:bg-white/10 flex-1" />
                      <span className="text-[11px] font-medium text-gray-400">
                        {label} · {blocks.length}{notRun ? ' · not run as a step' : ''}
                      </span>
                      <div className="h-px bg-gray-200 dark:bg-white/10 flex-1" />
                    </div>
                    <div className="space-y-1">
                      {blocks.map((block: any, i: number) => {
                        const args = Object.entries(block.args || block.params || {});
                        const isBatch = !!(block.batch_action ?? block.isBatchAction);
                        const instrument = block.instrument || block.module || '';
                        const method = block.action || block.method || '';
                        const before = new Set(readable);
                        const saves = savedStepNames(block, () => outputsOfLink(block));
                        const isOff = offSteps.has(i);
                        // A disabled step saves nothing for the steps after it.
                        if (!isOff) saves.forEach(n => readable.add(n));
                        const offLook = isOff ? ' opacity-50' : '';
                        const offTag = isOff && (
                          <span title="Switched off in this workflow: it is not run" className="text-[10px] font-semibold px-1.5 py-0.5 rounded border border-gray-300 text-gray-500 dark:border-white/15 dark:text-gray-400">disabled</span>
                        );
                        const argLine = (args.length > 0 || saves.length > 0) && (
                          <p className="text-[11px] text-gray-500 dark:text-gray-400 font-mono mt-0.5 break-words text-left">
                            {args.map(([k, v]) => {
                              const value = resolved(v, params);
                              const substituted = value !== v;
                              const reference = referenceName(value);
                              return (
                                <span key={k} className={substituted ? 'text-gray-900 dark:text-white' : ''}>
                                  {k}={reference !== null
                                    ? <Reference name={reference} reused={before.has(reference)} />
                                    : typeof value === 'object' ? JSON.stringify(value) : valueText(value)}{' '}
                                </span>
                              );
                            })}
                            {saves.length > 0 && (
                              <span title="Saved under this name, for later steps to read" className="text-gray-900 dark:text-white whitespace-nowrap">→ {saves.join(', ')}</span>
                            )}
                          </p>
                        );
                        const number = (
                          <span className="text-[10px] font-mono text-gray-400 dark:text-gray-600 w-4 shrink-0 text-right pt-0.5">
                            {i + 1}
                          </span>
                        );

                        // A link inside this workflow: a step that is itself a workflow, and opens.
                        if (instrument === LIBRARY_INSTRUMENT && method) {
                          const ref = block.ref || {};
                          const follows = ref.mode === 'latest' || !ref.version;
                          const node = linkNodeOf(map?.uses, String(method), ref);
                          const into: WorkflowPeekTarget = {
                            name: String(method),
                            version: follows ? node?.version ?? undefined : ref.version,
                            mode: follows ? 'latest' : 'pinned',
                            params: resolved(block.args || block.params || {}, params),
                            saved: [...before],
                            renames: linkRenames(block),
                          };
                          const canOpen = !!loadWorkflow && !node?.missing && !node?.cycle;
                          const row = (
                            <div className="flex items-start gap-2">
                              {number}
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <Link2 className="w-3 h-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
                                  <span className="text-xs font-semibold text-emerald-800 dark:text-emerald-200 break-words">{String(method)}</span>
                                  <span className="text-[10px] font-semibold text-emerald-700/70 dark:text-emerald-400/70">
                                    {follows ? 'latest' : `v${ref.version}`}
                                  </span>
                                  {node?.behind && (
                                    <span title={`v${node.head_version} is saved. This still runs v${node.version}.`}
                                      className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded border bg-amber-50 border-amber-300 text-amber-700 dark:bg-amber-500/20 dark:border-amber-700/40 dark:text-amber-300">
                                      <AlertTriangle className="w-2.5 h-2.5" /> v{node.head_version} saved
                                    </span>
                                  )}
                                  {node?.missing && (
                                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded border bg-red-50 border-red-200 text-red-700 dark:bg-red-900/20 dark:border-red-800/40 dark:text-red-300">missing</span>
                                  )}
                                  {offTag}
                                </div>
                                {argLine}
                              </div>
                              {canOpen && <ChevronRight className="w-3.5 h-3.5 shrink-0 mt-0.5 text-emerald-500/70 group-hover/link:text-emerald-700 dark:group-hover/link:text-emerald-200" />}
                            </div>
                          );
                          const look = `group/link block w-full px-2.5 py-1.5 rounded-lg border bg-emerald-50/70 dark:bg-emerald-900/20 border-emerald-200/70 dark:border-emerald-800/40${offLook}`;
                          return canOpen ? (
                            <button key={i} type="button" onClick={() => stepInto([into])} title={`Open ${method}`}
                              className={`${look} hover:bg-emerald-100/70 dark:hover:bg-emerald-900/30 transition-colors`}>
                              {row}
                            </button>
                          ) : <div key={i} className={look}>{row}</div>;
                        }

                        return (
                          <div key={i} className={`px-2.5 py-1.5 rounded-lg bg-gray-50 dark:bg-white/[0.03] border border-gray-100 dark:border-white/5${offLook}`}>
                            <div className="flex items-start gap-2">
                              {number}
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-gray-200 text-gray-600 dark:bg-white/10 dark:text-gray-300 capitalize">
                                    {String(instrument).replace(/_/g, ' ')}
                                  </span>
                                  <span className="text-xs font-medium text-gray-800 dark:text-gray-100 capitalize">
                                    {String(method).replace(/_/g, ' ')}
                                  </span>
                                  {key === 'script' && isBatch && (
                                    <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-purple-50 text-purple-700 border border-purple-200 dark:bg-purple-500/20 dark:text-purple-300 dark:border-purple-700/40">
                                      <Layers className="w-2.5 h-2.5" /> Batch
                                    </span>
                                  )}
                                  {offTag}
                                </div>
                                {argLine}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </>
          )}
        </div>

        {/* The step on the canvas can be detached or edited; a workflow reached along the chain can
            only be opened, since the link to it belongs to another workflow. */}
        {atTarget && !isCanvas && (onDetach || onEdit) && (
          <footer className="shrink-0 px-4 py-3 border-t border-gray-200 dark:border-white/10 bg-gray-50 dark:bg-white/[0.02] space-y-2">
            {onEdit && (
                <button
                  onClick={onEdit}
                  title={`Opens ${current.name} itself. A link pinned to a version keeps it until it is updated.`}
                  className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-sm font-medium bg-white border border-accent-tint text-accent-fg hover:bg-accent-soft dark:bg-white/5"
                >
                  <PencilLine className="w-4 h-4" />
                  Edit {current.name} in {editLabel || 'the Designer'}
                </button>
            )}
            {onDetach && (
                <button
                  onClick={onDetach}
                  title={`Puts these steps here as an editable copy that no longer tracks ${current.name}.`}
                  className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-sm font-medium bg-white border border-emerald-300 text-emerald-700 hover:bg-emerald-50 dark:bg-white/5 dark:border-emerald-700/40 dark:text-emerald-300 dark:hover:bg-white/10"
                >
                  <Scissors className="w-4 h-4" />
                  Detach into this workflow
                </button>
            )}
          </footer>
        )}
        {!atTarget && !isCanvas && onEditOther && (
          <footer className="shrink-0 px-4 py-3 border-t border-gray-200 dark:border-white/10 bg-gray-50 dark:bg-white/[0.02]">
            <button
              onClick={() => onEditOther(current.name, versionOf(current))}
              className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-sm font-medium bg-white border border-accent-tint text-accent-fg hover:bg-accent-soft dark:bg-white/5"
            >
              <PencilLine className="w-4 h-4" />
              Edit {current.name} in {editLabel || 'the Designer'}
            </button>
          </footer>
        )}
      </aside>
    </>
  );
}

export default WorkflowPeek;
