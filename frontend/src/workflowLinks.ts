"use client";
import { useCallback, useEffect, useMemo, useState } from 'react';
import { API_BASE } from '@/config';
import {
  LIBRARY_INSTRUMENT, linkChangeKey, toSavedBlocks,
  type LinkChange, type LinkMapData, type SequenceBlock, type WorkflowPeekTarget, type WorkflowVersionEntry,
} from '@ivoryos/shared-ui';

/**
 * The chain of linked workflows, read from the edge (issues 111 and 112): what a workflow uses all
 * the way down, what uses it all the way up, and which of the workflows it uses have changed.
 *
 * The edge does the walk (workflows.py `link_map`): it follows a pinned link at the version it is
 * pinned to, which the pages, holding only the newest bodies, cannot.
 */

async function read(res: Response): Promise<LinkMapData> {
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `The links could not be read (${res.status})`);
  return data;
}

/** The chain around one saved workflow, at a version or the newest. */
export function fetchWorkflowLinks(name: string, version?: number): Promise<LinkMapData> {
  const query = version ? `?version=${version}` : '';
  return fetch(`${API_BASE}/api/workflows/${encodeURIComponent(name)}/links${query}`).then(read);
}

/** One saved workflow's steps, at a version or the newest. */
export async function fetchSavedWorkflow(name: string, version?: number) {
  const query = version ? `?version=${version}` : '';
  const res = await fetch(`${API_BASE}/api/workflows/${encodeURIComponent(name)}${query}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

/** Every saved version of a workflow, newest first (the drawer's History tab). */
export async function fetchWorkflowVersions(name: string): Promise<WorkflowVersionEntry[]> {
  const res = await fetch(`${API_BASE}/api/workflows/${encodeURIComponent(name)}/versions`);
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data.versions || [];
}

/** The steps that are links, which is all the chain depends on. */
const linkBlocksOf = (lists: SequenceBlock[][]) =>
  lists.flatMap(list => (list || []).filter(b => b.instrument === LIBRARY_INSTRUMENT));

/** The chain around the canvas, saved or not: its links are read from what is on it now. */
export function fetchCanvasLinks(name: string, lists: SequenceBlock[][]): Promise<LinkMapData> {
  return fetch(`${API_BASE}/api/workflow-links`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, body: { prep: [], script: toSavedBlocks(linkBlocksOf(lists)), cleanup: [] } }),
  }).then(read);
}

/** What the drawer's Links tab asks for (shared-ui WorkflowPeek `loadLinks`). */
export const linksLoader = (canvas: () => Promise<LinkMapData>) =>
  (target: WorkflowPeekTarget): Promise<LinkMapData> =>
    target.canvas ? canvas() : fetchWorkflowLinks(target.name, target.mode === 'latest' ? undefined : target.version);

// Notices a person closed, per workflow: `{[workflow name]: [change keys]}`. A change is named by
// what happened (linkChangeKey), so the next version of the same workflow is a new notice.
const SEEN_KEY = 'ivoryos_link_notices_seen';

function readSeen(): Record<string, string[]> {
  try {
    const stored = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}');
    return stored && typeof stored === 'object' ? stored : {};
  } catch {
    return {};
  }
}

/**
 * The chain around the workflow on the Designer's canvas, kept current, and the changes to the
 * workflows it uses that the person has not closed yet.
 *
 * Read again when the canvas's links change and whenever a saved workflow does (`revision`, from
 * the catalogue the page socket keeps current), so a version saved in another tab, pushed from
 * Cloud or accepted from the assistant is said here without a reload. Nothing is asked of the
 * edge for a canvas with no links whose name no saved workflow has.
 */
export function useCanvasLinks(
  name: string,
  lists: SequenceBlock[][],
  revision: string,
  savedNames: ReadonlySet<string>,
) {
  const [map, setMap] = useState<LinkMapData | null>(null);
  const [seen, setSeen] = useState<Record<string, string[]>>({});
  // After hydration, as every stored preference is read (AGENTS.md section 11).
  useEffect(() => { setSeen(readSeen()); }, []);

  const signature = useMemo(
    () => JSON.stringify(linkBlocksOf(lists).map(b => [b.method, b.ref?.mode ?? '', b.ref?.version ?? ''])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    lists,
  );
  const worthAsking = signature !== '[]' || (!!name && savedNames.has(name));

  const load = useCallback(
    () => fetchCanvasLinks(name, lists),
    // The lists are read when it is called; it is made again only when what it would send changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [name, signature],
  );

  useEffect(() => {
    if (!worthAsking) { setMap(null); return; }
    let live = true;
    // A name being typed changes on every key; wait for it to settle.
    const timer = setTimeout(() => {
      load().then(data => { if (live) setMap(data); }).catch(() => { if (live) setMap(null); });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [load, worthAsking, revision]);

  const owner = name || '';
  const changes: LinkChange[] = useMemo(() => {
    const closed = new Set(seen[owner] || []);
    // A loop is never closed: it is not news, it is why the workflow will not run.
    return (map?.changes || []).filter(change => change.kind === 'loop' || !closed.has(linkChangeKey(change)));
  }, [map, seen, owner]);

  const dismiss = useCallback(() => {
    const next = { ...readSeen(), [owner]: (map?.changes || []).map(linkChangeKey) };
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(next)); } catch { /* private mode: closed for now */ }
    setSeen(next);
  }, [map, owner]);

  return { map, changes, dismiss, load };
}
