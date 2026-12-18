"use client";

import React, { useState, useEffect, useRef } from 'react';
import { DragDropContext, Droppable, Draggable, DropResult } from '@hello-pangea/dnd';
import { ArrowRight, CornerLeftUp, Trash2, Settings2, ChevronDown, AlertTriangle, Eye, EyeOff, PanelRightOpen, ChevronRight, Search, Layers, Link2, Copy, CopyPlus, Scissors, ListChecks, MoreHorizontal, Wrench, ShieldCheck, Grid3x3, Plus, Repeat, X, Workflow as WorkflowIcon } from 'lucide-react';
import {
  LIBRARY_INSTRUMENT,
  collectReturnVars,
  detachLink,
  groupBounds,
  linkRenames,
  newGroupId,
  diffSteps,
  flattenSavedBody,
  constructStart,
  disabledBy,
  returnVarNames,
  reuseWorkflow,
  scanDynamicParams,
  uniquifyReturnVars,
  type DiffRow,
  type ReuseMode,
} from './workflowBody';
import { confirmDialog, notify, promptDialog } from './dialogs';
import { ExtraArguments } from './ExtraArguments';
import { DictInput } from './DictInput';
import { BoolSelect } from './BoolSelect';
import { compactValue, dictProblems, readDictValue } from './dictArgs';
import { WorkflowPeek, type WorkflowPeekTarget } from './WorkflowPeek';
import { linkNodeOf, loopBelow, type LinkMapData, type LinkNode } from './workflowLinks';
import { WorkflowDiff } from './WorkflowDiff';
import { SuggestInput } from './SuggestInput';
import { AutoFillToggle, FoldAllToggle, LOGIC_TOOLS, ToolChip, ToolboxGroupHeader, ToolboxGroupTitle, ToolboxInstrumentHeader, logicStepLook } from './Toolbox';
import { FLOW_CONTROL_INSTRUMENTS, SET_VARIABLE_TYPES, isSetVariable, setVariableReads, wholeReference, withoutReferenceMarks } from './flowControl';
import { fieldGuard, guardHint, guardProblem, guardSuggestions, unitOf } from './safety';
import { formatReference, referenceCount, referenceStart, referencesProblem, wellChoices, type TrayChoice } from './labware';
import { TrayPicker } from './TrayPicker';
import { addedObject, defaultParams, isOptionalObject, objectGiven } from './objectArgs';
import { isNumericType, isBoolType, isTextType, choiceProblem, containerKind, containerProblem, containerExample, parseContainerText, valueText, asBool } from './paramTypes';
import { NONE_VALUE, blankChoiceOf, choiceSuggestions } from './runConfig';

/** The toolbox groups folded away, per browser. */
const FOLDED_TOOLBOX_KEY = 'ivoryos_toolbox_folded';

// One named variable bound to one addressable leaf of a step's return value. `path` is the
// dotted pointer the backend's introspection published in `schema.return_paths`
// ("metrics.purity", "0" for a tuple element, "" for the whole result).
export type ReturnBinding = { path: string; var: string };

export type PhaseId = 'prep' | 'canvas' | 'cleanup';
/** The three phases as tabs over the canvas, in run order. `short` is what the tab says. */
const PHASES: { id: PhaseId; name: string; short: string; when: string }[] = [
  { id: 'prep', name: 'Prep', short: 'once, first', when: 'runs once, before the first sample' },
  { id: 'canvas', name: 'Main', short: 'every sample', when: 'runs for every sample or trial' },
  { id: 'cleanup', name: 'Cleanup', short: 'once, last', when: 'runs once, after the last sample' },
];

export type SequenceBlock = {
  id: string;
  instrument: string;
  method: string;
  schema: any;
  params: Record<string, any>;
  isExpanded?: boolean;
  // Flat, comma-separated variable names, in leaf order. Still the canonical list every other
  // page reads (Optimize objectives, Data History columns, codegen), and still what the backend
  // falls back to positionally — `returnBindings` is what makes each name point at a *specific*
  // field rather than at whatever came out in that position.
  returnVar?: string;
  returnBindings?: ReturnBinding[];
  isHidden?: boolean;
  // Only meaningful in the Main Workflow. Default (false/undefined) = "per-sample": when run
  // against a spreadsheet, this step repeats once per row. true = "batch": the step runs once
  // per batch group (a configurable number of consecutive rows, e.g. 4 samples heated together),
  // not once per row — its #vars are read from whichever one row in the group has them filled in.
  isBatchAction?: boolean;
  // Set on a *linked* block (instrument === 'Library Workflows'): it stays a single collapsed
  // reference and resolves to the named saved workflow at run time, so editing that workflow
  // changes this one too. Pinned to a version by default.
  ref?: { name: string; version?: number; body_hash?: string; mode?: 'pinned' | 'latest' };
  // Consecutive blocks sharing a `group.id` form one group. A group is **organisation only** —
  // a way to collapse, move and delete a run of steps as one. Copying a saved workflow creates one
  // (with `from` recording where the steps came from), and groups can also be made by hand. It
  // establishes no relationship with the source: version updates belong to `ref` links.
  group?: { id: string; name: string; from?: { name: string; version?: number } };
};

// `unit` is what the driver declared the value to be in (`-> Annotated[float, Unit("°C")]`).
export type ReturnLeaf = { path: string; type: string; numeric: boolean; unit?: string };

/** After an item of a hover-opened menu is chosen with the mouse. The menu is also shown while
 *  anything in it holds focus (for keyboard use), and a mouse click leaves the clicked button
 *  focused, so after Disable step the menu stayed open wherever the cursor went until something
 *  else was clicked. Blurred, the hover rule alone decides; a keyboard activation (`detail` 0)
 *  keeps its place. */
const leaveMenu = (e: React.MouseEvent<HTMLElement>) => {
  if (e.detail > 0) e.currentTarget.blur();
};

const isNumericTypeName = (t: string | undefined): boolean => {
  const bare = String(t || '').replace(/Optional\[|\]/g, '').trim();
  return bare === 'int' || bare === 'float';
};

/** A method's return value flattened into the individual leaves a variable can be bound to.
 *
 * A driver method rarely returns one bare number — it returns a dataclass or Pydantic model
 * holding several numbers plus metadata, and an optimizer can only take numbers. The backend
 * publishes those leaves as `return_paths` (dotted for nesting, index for a fixed-length tuple,
 * empty for a scalar, each flagged `numeric`). The fallbacks below derive the same thing from
 * `return_info`/`return_type` so a sequence saved against an older schema still renders.
 */
export const getReturnLeaves = (schema: any): ReturnLeaf[] => {
  if (!schema) return [];
  if (Array.isArray(schema.return_paths)) return schema.return_paths as ReturnLeaf[];

  const returnType: string = schema.return_type || 'None';
  if (returnType === 'None' || returnType === 'NoneType') return [];

  const info = schema.return_info;
  if (info?.is_object && info.fields) {
    return Object.keys(info.fields).map(k => ({
      path: k,
      type: info.fields[k]?.type || 'Any',
      numeric: isNumericTypeName(info.fields[k]?.type),
      ...(info.fields[k]?.unit ? { unit: String(info.fields[k].unit) } : {}),
    }));
  }
  const tupleMatch = returnType.match(/tuple\[(.*)\]/i);
  if (tupleMatch && tupleMatch[1] && !tupleMatch[1].includes('...')) {
    return tupleMatch[1].split(',').map((t, i) => ({ path: String(i), type: t.trim(), numeric: isNumericTypeName(t) }));
  }
  return [{ path: '', type: returnType, numeric: isNumericTypeName(returnType) }];
};

/** The variable name currently bound to one leaf. Falls back to the flat `returnVar` list by
 *  position, so a sequence saved before pointers existed still shows its names in the right
 *  boxes (and keeps them there until the user edits one). */
export const getBoundVar = (block: { returnVar?: string; returnBindings?: ReturnBinding[] }, leaf: ReturnLeaf, leaves: ReturnLeaf[]): string => {
  const explicit = block.returnBindings?.find(b => b.path === leaf.path);
  if (explicit) return explicit.var || '';
  if (block.returnBindings?.length) return '';
  const parts = String(block.returnVar || '').split(',').map(s => s.trim());
  return parts[leaves.findIndex(l => l.path === leaf.path)] || '';
};

interface WorkflowEditorProps {
  statusData: any;
  prepSequence: SequenceBlock[];
  setPrepSequence: (seq: SequenceBlock[]) => void;
  sequence: SequenceBlock[];
  setSequence: (seq: SequenceBlock[]) => void;
  cleanupSequence: SequenceBlock[];
  setCleanupSequence: (seq: SequenceBlock[]) => void;
  header?: React.ReactNode;
  /** Pinned to the bottom of the module toolbox, below the instrument list. The Designer
   *  puts the assistant toggle here so the two ways of building a sequence — drag a module
   *  in, or describe what you want — sit in the same column. */
  toolboxFooter?: React.ReactNode;
  /** Hide the module toolbox entirely. The Designer sets this while the assistant panel is
   *  open: the panel takes the column the toolbox was in, because picking a module out of a
   *  list and describing what you want are alternatives, not things you do side by side.
   *  Reordering and editing blocks on the canvas still work — only the drag *source* goes. */
  hideToolbox?: boolean;
  /**
   * Latest saved version per workflow name, from `GET /api/workflows`. Drives the "source has been
   * updated" badge on copied groups and pinned links — the notification that replaces the old
   * behaviour of silently swapping the steps out from under the user.
   */
  workflowVersions?: Record<string, number>;
  /**
   * Loads one exact saved version. Needed by Detach, which must inline the version a step is
   * pinned to rather than the head the toolbox happens to have cached. Without it, Detach on a
   * pinned step is refused instead of quietly substituting different steps.
   */
  fetchWorkflowVersion?: (name: string, version: number) => Promise<any>;
  /**
   * Opens a saved workflow for editing. Only the host page can do this: it owns whatever is
   * currently unsaved on the canvas and has to decide what happens to it first.
   */
  onEditWorkflow?: (name: string, version?: number) => void;
  /**
   * Reads the chain of linked workflows around one (workflowLinks.ts): the Links tab of the
   * drawer a link opens. Without it the drawer shows steps only.
   */
  loadLinks?: (target: WorkflowPeekTarget) => Promise<LinkMapData>;
  /**
   * The workflows the canvas links, as the edge describes them: what each one takes and saves at
   * the version its link is pinned to. Without it a link shows what the newest version does.
   */
  linkNodes?: LinkNode[];
  /**
   * Saved workflows that use the open one, directly or through others. Adding one here, linked or
   * copied (a copy brings its links along), makes a loop, so the toolbox shows it but does not
   * give it out.
   */
  usersOfCurrent?: ReadonlySet<string>;
  /**
   * The workflow currently open. Used to keep it out of its own toolbox — a workflow cannot
   * reuse itself, and the server refuses such a save outright, so offering it is a dead end.
   * Tracked as a prop rather than captured when the toolbox is built, because the Designer can
   * switch which workflow it is editing without remounting.
   */
  currentWorkflowName?: string;
}

export default function WorkflowEditor({
  statusData,
  prepSequence,
  setPrepSequence,
  sequence,
  setSequence,
  cleanupSequence,
  setCleanupSequence,
  header,
  toolboxFooter,
  hideToolbox,
  workflowVersions,
  fetchWorkflowVersion,
  onEditWorkflow,
  loadLinks,
  linkNodes,
  usersOfCurrent,
  currentWorkflowName
}: WorkflowEditorProps) {
  const [expandedToolbox, setExpandedToolbox] = useState<Record<string, boolean>>({});
  // Prep, Main and Cleanup are tabs over one canvas, in run order, each with its step count.
  // Prep and Cleanup used to sit in an overlay behind a 12px vertical rail on the right edge,
  // where nobody looked, so a workflow could carry a prep its author had forgotten. One list is
  // shown at a time; a step dropped on another phase's tab goes to the end of that phase. Nothing
  // switches tabs while something is being dragged: a spring-loaded switch under the cursor made
  // the canvas jump about.
  const [activePhase, setActivePhase] = useState<PhaseId>('canvas');
  const [isDragging, setIsDragging] = useState(false);
  // The tab under the pointer while something is dragged, tracked here rather than with a
  // Droppable per tab: the drag library decides what a drag is over from the *centre of the
  // dragged box*, and a card is as wide as the list, so its centre sits far to the right of the
  // cursor and a tab under the cursor was never hit. The pointer is what people aim with.
  const [hoverTab, setHoverTab] = useState<PhaseId | null>(null);
  const hoverTabRef = useRef<PhaseId | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  // Holding a dragged step over another phase's tab switches the canvas to that phase, so the
  // step can be put exactly where it belongs rather than at the end; the canvas then stays there.
  // All three lists are mounted, stacked in one grid cell, only while a drag is on: the library
  // measures every Droppable at lift and never again, so a list mounted or moved later is
  // invisible to it. They mount in onBeforeCapture (which hello-pangea runs inside flushSync,
  // before it measures), the inactive ones hide with `visibility` rather than `display`, all
  // share the active list's origin, and only the visible one accepts drops (`isDropDisabled`,
  // one of the few changes the library honours mid-drag).
  const [allPhasesMounted, setAllPhasesMounted] = useState(false);
  const activePhaseRef = useRef<PhaseId>('canvas');
  activePhaseRef.current = activePhase;
  const canvasScrollRef = useRef<HTMLDivElement>(null);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
const HOLD_TO_SWITCH_MS = 500;
  const switchPhase = (id: PhaseId) => {
    setActivePhase(id);
    // A list the pointer has not scrolled starts at its top; scrolling the container mid-drag is
    // something the library follows.
    canvasScrollRef.current?.scrollTo({ top: 0 });
  };
  // Listeners go on in the library's own drag-start callback, not from an effect: an effect runs
  // after a render, and a quick drag (lift, one move, release) was over before it. The release
  // is read too, since the pointer may wander during the drop animation, which is when the
  // library reports the drop.
  const pointerTracker = useRef<{ move: (e: PointerEvent) => void; up: (e: PointerEvent) => void } | null>(null);
  const startTrackingPointer = () => {
    stopTrackingPointer();
    const tabAt = (x: number, y: number): PhaseId | null => {
      for (const el of Array.from(stripRef.current?.querySelectorAll<HTMLElement>('[data-phase-tab]') ?? [])) {
        const r = el.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return el.dataset.phaseTab as PhaseId;
      }
      return null;
    };
    const move = (e: PointerEvent) => {
      const t = tabAt(e.clientX, e.clientY);
      if (t === hoverTabRef.current) return;
      hoverTabRef.current = t;
      setHoverTab(t);
      if (holdTimer.current) clearTimeout(holdTimer.current);
      holdTimer.current = t && t !== activePhaseRef.current ? setTimeout(() => switchPhase(t), HOLD_TO_SWITCH_MS) : null;
    };
    const up = (e: PointerEvent) => {
      move(e);
      if (holdTimer.current) clearTimeout(holdTimer.current);
      holdTimer.current = null;
      window.removeEventListener('pointermove', move);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    pointerTracker.current = { move, up };
  };
  const stopTrackingPointer = () => {
    const t = pointerTracker.current;
    if (t) { window.removeEventListener('pointermove', t.move); window.removeEventListener('pointerup', t.up); }
    pointerTracker.current = null;
    if (holdTimer.current) clearTimeout(holdTimer.current);
    holdTimer.current = null;
    hoverTabRef.current = null;
    setHoverTab(null);
  };
  useEffect(() => stopTrackingPointer, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Where the pointer took hold of a card, from its left edge. The chip that stands in for the
  // card while it is dragged is centred there, so it stays under the cursor whatever the card's width.
  const grabX = useRef(0);
  const [searchQuery, setSearchQuery] = useState("");
  const [emptyHashFields, setEmptyHashFields] = useState<Set<string>>(new Set());
  const [autoFillVariables, setAutoFillVariables] = useState(false);
  // Copy is the default: dragging a saved workflow in inlines its steps so they can be edited on
  // the spot, which is what people overwhelmingly mean by reuse. Link is the deliberate exception
  // for shared boilerplate that should change everywhere at once.
  // Link, not copy. Dropping a saved workflow in should keep it *one* thing: edit the source and
  // every sequence using it follows. Copy inlines the steps and quietly forks the protocol, which
  // is occasionally what you want but a poor thing to get by default.
  const [reuseMode, setReuseMode] = useState<ReuseMode>('link');
  // Copied groups start collapsed — dropping a twelve-step protocol onto the canvas as twelve
  // loose cards buries whatever else is already there. This tracks the ones the user has opened;
  // absent means collapsed.
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  // Step selection, for grouping several at once. Scoped to one phase: a group is a run of
  // consecutive blocks within a single list, so a selection spanning Prep and Main could not
  // become one. Picking a step in another list starts a fresh selection rather than failing later.
  const [selection, setSelection] = useState<{ listId: string; ids: string[] }>({ listId: '', ids: [] });
  // The linked-workflow drawer. A link's steps live in another workflow, so they are shown
  // read-only beside the canvas rather than expanded into it like a copy's.
  const [peek, setPeek] = useState<
    { target: WorkflowPeekTarget; listId: string; blockId: string } | null
  >(null);
  const [peekBody, setPeekBody] = useState<any>(null);
  const [peekError, setPeekError] = useState<string | null>(null);
  const [peekLoading, setPeekLoading] = useState(false);
  /**
   * `#var` list of each pinned version actually referenced on the canvas, keyed `name@version`.
   *
   * A linked block also carries a snapshot of this on `block.schema`, but that snapshot is only
   * written when the block is created or re-pinned, so it drifts out of step with `ref` — a block
   * pinned to v5 could be rendering v1's (or an empty) parameter list. When it renders *nothing*,
   * a value the step is really passing becomes invisible: the run still substitutes it, and the
   * result can look identical to the newer version by coincidence. Resolving the pinned body is
   * what makes the fields on screen match what will actually run.
   */
  const [pinnedParams, setPinnedParams] = useState<Record<string, Record<string, any>>>({});
  // The "what changes if I update?" modal. Updating replaces real hardware instructions — and for
  // a copy it also discards local edits — so it is shown before, not confirmed blind.
  const [diff, setDiff] = useState<{
    title: string; fromLabel: string; toLabel: string; rows: DiffRow[];
    warning?: string; applyLabel: string; apply: () => void;
    paramChanges?: { added: string[]; removed: { key: string; value: any }[] };
  } | null>(null);

  useEffect(() => {
    const saved = localStorage.getItem('ivoryos_autofill_variables');
    if (saved !== null) setAutoFillVariables(saved === 'true');
    const savedReuse = localStorage.getItem('ivoryos_reuse_mode');
    if (savedReuse === 'copy' || savedReuse === 'link') setReuseMode(savedReuse);
  }, []);

  const toggleReuseMode = () => {
    setReuseMode(prev => {
      const next = prev === 'copy' ? 'link' : 'copy';
      localStorage.setItem('ivoryos_reuse_mode', next);
      return next;
    });
  };

  const toggleAutoFillVariables = () => {
    setAutoFillVariables(prev => {
      const next = !prev;
      localStorage.setItem('ivoryos_autofill_variables', String(next));
      return next;
    });
  };

  // A new block's initial params (objectArgs.ts). In auto-fill mode every leaf parameter defaults
  // to '#paramName' instead of its schema default, so a block dragged in for optimization is
  // immediately wired up as a variable — just delete the '#' on any param that should stay fixed.
  const buildDefaultParams = defaultParams;

  // Adds an optional object argument to a step (its fields' defaults, ready to fill in), or takes
  // it out again so the driver's own default applies. `path` is dotted for one inside another.
  const setObjectArgument = (blockId: string, listId: string, path: string, info: any | null) => {
    updateBlock(listId, blockId, block => {
      const params = JSON.parse(JSON.stringify(block.params || {}));
      const keys = path.split('.');
      let curr = params;
      for (const k of keys.slice(0, -1)) {
        if (!objectGiven(curr[k])) curr[k] = {};
        curr = curr[k];
      }
      const last = keys[keys.length - 1];
      if (info) curr[last] = addedObject(info);
      else delete curr[last];
      return { ...block, params };
    });
  };

  const hashFieldKey = (listId: string, blockId: string, paramKey: string) => `${listId}::${blockId}::${paramKey}`;

  // Only flag a bare '#' with no variable name once the user leaves the field —
  // flagging on every keystroke would warn mid-typing, before they've had a chance to name it.
  const handleHashBlur = (listId: string, blockId: string, paramKey: string, value: string) => {
    const key = hashFieldKey(listId, blockId, paramKey);
    setEmptyHashFields(prev => {
      const isEmpty = value.trim() === '#';
      if (isEmpty === prev.has(key)) return prev;
      const next = new Set(prev);
      if (isEmpty) next.add(key); else next.delete(key);
      return next;
    });
  };

  const clearHashWarning = (listId: string, blockId: string, paramKey: string) => {
    const key = hashFieldKey(listId, blockId, paramKey);
    setEmptyHashFields(prev => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  };

  useEffect(() => {
    // Initialize toolbox state (all collapsed) when statusData changes
    if (statusData && statusData.instruments) {
        const insts: Record<string, boolean> = {};
        Object.keys(statusData.instruments).forEach(k => insts[k] = false);
        setExpandedToolbox(prev => ({ ...insts, ...prev })); // preserve existing state
    }
  }, [statusData]);

  const instruments = statusData?.instruments || {};

  const pinnedKey = (name: string, version?: number) => `${name}@${version ?? 'head'}`;

  const linkTargetOf = (block: SequenceBlock) => {
    if (block.instrument !== LIBRARY_INSTRUMENT || !block.ref) return null;
    const name = block.ref.name || block.method;
    const version = block.ref.mode === 'latest' ? undefined : block.ref.version;
    return { name, version, key: pinnedKey(name, version) };
  };

  // Resolves each distinct pinned version referenced on the canvas exactly once. Bounded by the
  // number of links actually present, and the head version needs no fetch at all.
  useEffect(() => {
    const wanted = new Map<string, { name: string; version?: number }>();
    [prepSequence, sequence, cleanupSequence].forEach(list => (list || []).forEach(block => {
      const target = linkTargetOf(block);
      if (target) wanted.set(target.key, { name: target.name, version: target.version });
    }));

    // Deliberately no in-flight ref and no "cancelled" bail. Both were here and between them they
    // dropped the result entirely: React StrictMode runs mount effects twice, the first pass was
    // cancelled by its own cleanup after the fetch resolved, and the second refused to retry
    // because the key was still marked in flight. The functional guard below is enough — a
    // duplicate GET of an immutable version is cheap, and re-running after each resolution
    // terminates because every key is then present.
    (async () => {
      for (const [key, { name, version }] of wanted) {
        if (pinnedParams[key]) continue;
        const entry = instruments[LIBRARY_INSTRUMENT]?.[name];
        let body = entry?.body;
        if (version !== undefined && body && version !== body.version) {
          if (!fetchWorkflowVersion) continue;
          try {
            body = await fetchWorkflowVersion(name, version);
          } catch {
            continue;   // leave the snapshot in place rather than blanking the fields
          }
        }
        if (!body) continue;
        const params = scanDynamicParams(body,
          linked => (instruments[LIBRARY_INSTRUMENT]?.[linked]?.return_paths || []).map((l: any) => l.path));
        setPinnedParams(prev => (prev[key] ? prev : { ...prev, [key]: params }));
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prepSequence, sequence, cleanupSequence, statusData, pinnedParams]);

  const getSequenceList = (id: string) => {
    if (id === 'prep') return prepSequence;
    if (id === 'canvas') return sequence;
    if (id === 'cleanup') return cleanupSequence;
    return [];
  };

  const setSequenceList = (id: string, list: SequenceBlock[]) => {
    if (id === 'prep') setPrepSequence(list);
    if (id === 'canvas') setSequence(list);
    if (id === 'cleanup') setCleanupSequence(list);
  };

  const onDragEnd = (result: DropResult) => {
    const tab = hoverTabRef.current; // before the tracker resets it
    stopTrackingPointer();
    setIsDragging(false);
    setAllPhasesMounted(false);
    // Escape, or anything else that cancels, moves nothing, whatever the pointer was over.
    if (result.reason === 'CANCEL') return;
    const { source } = result;
    let { destination } = result;
    // Released over a tab of a phase other than the one it came from: to the end of that phase,
    // whatever the library made of the drop, and the canvas goes there. The index counts rendered
    // rows (a collapsed group is one row), which is what dropTarget maps back onto the list.
    if (tab && tab !== source.droppableId) {
      destination = { droppableId: tab, index: buildDragRows(getSequenceList(tab), tab).rows.length };
      if (tab !== activePhaseRef.current) switchPhase(tab);
    }
    if (!destination) return;

    const destId = destination.droppableId;
    const sourceId = source.droppableId;

    if (sourceId === 'toolbox' && ['prep', 'canvas', 'cleanup'].includes(destId)) {
      const [instrument, method] = result.draggableId.split('::');
      const methodSchema = statusData.instruments[instrument][method];
      
      const isFlowControlBlock = instrument === "Flow Control" || instrument === "Flow_Control";
      const defaultParams = buildDefaultParams(methodSchema.parameters, autoFillVariables && !isFlowControlBlock);

      const destList = Array.from(getSequenceList(destId));
      
      const createBlock = (m_inst: string, m_method: string, m_params: any = {}) => {
          const m_schema = statusData.instruments[m_inst] && statusData.instruments[m_inst][m_method] 
                            ? statusData.instruments[m_inst][m_method] 
                            : { parameters: m_params };
          return {
            id: `block-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
            instrument: m_inst,
            method: m_method,
            schema: m_schema,
            params: m_params,
            returnVar: ""
          };
      };

      // Reusing a saved workflow. `copy` inlines its steps (default — no live dependency, edit
      // freely); `link` drops a single reference that resolves at run time and therefore *does*
      // change when the source workflow is edited.
      // Drop positions come back as indices over the *rendered* rows, which is not the same as
      // the underlying array once a collapsed group is standing in for several steps.
      const target = dropTarget(destList, destId, destination.index);
      const dropAt = target.at;
      // Membership follows position, as for a step moved in the list: steps landing inside an open
      // group join it. Steps bringing a group of their own (a copied workflow) go after that group
      // instead, since groups do not nest and one split in two would leave two runs sharing an id.
      const place = (blocks: SequenceBlock[]) => {
        if (!target.inside) return { at: dropAt, blocks };
        if (blocks.some(b => b.group)) return { at: target.inside.startIndex + target.inside.size, blocks };
        return { at: dropAt, blocks: blocks.map(b => ({ ...b, group: target.group })) };
      };

      if (instrument === LIBRARY_INSTRUMENT) {
        const entry = statusData.instruments[instrument]?.[method] || {};
        const blocks = reuseWorkflow(method, entry.body, statusData.instruments, reuseMode);
        if (!blocks.length) return;
        // Auto-fill applies to a *link* the same way it applies to any other block: the link's
        // parameters are the #vars the saved workflow leaves open, and those are exactly what an
        // Optimization run needs bound. It deliberately does not touch a copy — a copy arrives
        // with the protocol's real arguments, and overwriting those with #var would throw the
        // protocol away.
        if (autoFillVariables && reuseMode === 'link' && blocks.length === 1 && blocks[0].ref) {
          blocks[0].params = buildDefaultParams(blocks[0].schema?.parameters, true);
        }
        // A copied protocol brings its output variables with it; rename any that this workflow is
        // already using, so the two can't silently overwrite each other in the run context.
        void (async () => {
          const placed = place(await adoptReturnVars(blocks));
          const list = Array.from(getSequenceList(destId));
          list.splice(Math.min(placed.at, list.length), 0, ...placed.blocks);
          setSequenceList(destId, list);
        })();
        return;
      }

      if (instrument === "Flow Control" && method === "If_Else_Block") {
          const placed = place([
              createBlock("Flow_Control", "If", { condition: "True" }),
              createBlock("Flow_Control", "Else", {}),
              createBlock("Flow_Control", "End_If", {})
          ]);
          destList.splice(placed.at, 0, ...placed.blocks);
      } else if (instrument === "Flow Control" && method === "While_Loop") {
          const placed = place([
              createBlock("Flow_Control", "While", { condition: "False" }),
              createBlock("Flow_Control", "End_While", {})
          ]);
          destList.splice(placed.at, 0, ...placed.blocks);
      } else {
          // Normal block
          const created = createBlock(instrument, method, defaultParams);
          if (instrument === "Flow Control" && method === "Sleep") {
              created.instrument = "Flow_Control"; // standardise the instrument name for backend
          }
          const placed = place([created]);
          const newBlock = placed.blocks[0];
          destList.splice(placed.at, 0, newBlock);
          // Dropped to be filled in: it opens, and whatever was open closes.
          if (!isFlowControlBlock || method === 'User_Input') setOpenStep({ listId: destId, id: newBlock.id });
      }

      setSequenceList(destId, destList);
      return;
    }

    if (['prep', 'canvas', 'cleanup'].includes(sourceId) && ['prep', 'canvas', 'cleanup'].includes(destId)) {
      const sourceList = Array.from(getSequenceList(sourceId));
      const destList = sourceId === destId ? sourceList : Array.from(getSequenceList(destId));

      // A collapsed group is one draggable covering several real steps, so a move lifts a *range*,
      // not a single block — this is what makes "drag the whole group" work.
      const movedRow = buildDragRows(sourceList, sourceId).rows[source.index];
      const moved = rowSlice(movedRow);
      if (!moved) return;
      // Read against the list as drawn, before anything is taken out of it.
      const target = dropTarget(destList, destId, destination.index, sourceId === destId ? source.index : undefined);
      const items = sourceList.splice(moved.start, moved.size);

      // Membership follows position. A single step dropped *inside* a group joins it; dropped
      // anywhere else it leaves whatever group it was in — which is what makes dragging a step out
      // produce a plain step rather than a one-step group of its own. A whole collapsed group keeps
      // its own identity, and dropped inside an open group goes after it rather than splitting it.
      let at = target.at;
      if (movedRow?.kind === 'block') {
        if (items[0].group?.id !== target.group?.id) items[0] = { ...items[0], group: target.group };
      } else if (target.inside) {
        at = target.inside.startIndex + target.inside.size;
      }
      // Positions after the lifted steps moved up by their number.
      if (sourceId === destId && at > moved.start) at -= moved.size;
      destList.splice(at, 0, ...items);

      setSequenceList(sourceId, sourceList);
      if (sourceId !== destId) {
        setSequenceList(destId, destList);
      }
    }
  };

  const updateBlock = (listId: string, blockId: string, updater: (block: SequenceBlock) => SequenceBlock) => {
    const list = getSequenceList(listId);
    setSequenceList(listId, list.map(b => b.id === blockId ? updater(b) : b));
  };

  // A wells argument being picked (labware.ts): the plates it may name, and where the picker opens.
  const [wellPick, setWellPick] = useState<{
    listId: string; blockId: string; paramKey: string; choices: TrayChoice[]; start: TrayChoice; title: string; initial: string[];
  } | null>(null);

  const handleParamChange = (blockId: string, param: string, value: any, type: string, listId: string) => {
    updateBlock(listId, blockId, block => {
      let parsedValue = value;
      // A '#name' and the <None> / <default> markers are kept as typed; the edge resolves them.
      if (typeof value === 'string' && !value.startsWith('#') && !blankChoiceOf(value)) {
        // By the type's exact name (paramTypes.ts): "int" in "Dict[str, int]" used to make a
        // dict's text a number whenever it happened to parse as one. A dict or a list stays
        // text; the edge parses it at the call.
        if (isBoolType(type)) {
          if (value.toLowerCase() === 'true') parsedValue = true;
          else if (value.toLowerCase() === 'false') parsedValue = false;
        } else if (isNumericType(type)) {
          if (!isNaN(Number(value)) && value !== '') parsedValue = Number(value);
        }
      }
      if (param.includes('.')) {
          const keys = param.split('.');
          const newParams = JSON.parse(JSON.stringify(block.params || {}));
          let curr = newParams;
          for (let i = 0; i < keys.length - 1; i++) {
              if (!curr[keys[i]]) curr[keys[i]] = {};
              curr = curr[keys[i]];
          }
          curr[keys[keys.length - 1]] = parsedValue;
          return { ...block, params: newParams };
      }
      return { ...block, params: { ...block.params, [param]: parsedValue } };
    });
  };

  /** Argument names already given to this same method elsewhere in the workflow.
   *
   *  The weakness of a free-text row is that the scientist has to know the option's spelling;
   *  a vendor option used once is almost always used again, so the second time it is a pick
   *  from the list rather than something to remember. (A driver that declares its options as a
   *  TypedDict skips all of this and gets real fields.) */
  const kwargNamesUsedFor = (instrument: string, method: string, schemaNames: Set<string>): string[] => {
    const names = new Set<string>();
    [prepSequence, sequence, cleanupSequence].forEach(list => (list || []).forEach(b => {
      if (b.instrument !== instrument || b.method !== method) return;
      Object.keys(b.params || {}).forEach(k => {
        if (!schemaNames.has(k) && !k.startsWith('_')) names.add(k);
      });
    }));
    return Array.from(names).sort();
  };

  const handleReturnVarChange = (blockId: string, value: string, listId: string) => {
    updateBlock(listId, blockId, block => ({ ...block, returnVar: value }));
  };

  // Binds one variable name to one return leaf. Writes both shapes: `returnBindings` (the
  // pointer the backend resolves by path) and the derived flat `returnVar` in leaf order, which
  // everything downstream — Optimize's objective list, Data History's columns, codegen — still
  // reads as the list of names this step produces.
  const handleReturnBindingChange = (blockId: string, leaves: ReturnLeaf[], path: string, value: string, listId: string) => {
    updateBlock(listId, blockId, block => {
      const bindings = leaves
        .map(leaf => ({ path: leaf.path, var: (leaf.path === path ? value : getBoundVar(block, leaf, leaves)).trim() }))
        .filter(b => b.var);
      return {
        ...block,
        returnBindings: bindings,
        returnVar: bindings.map(b => b.var).join(', '),
      };
    });
  };

  // A linked workflow's outputs: every one is kept, under the workflow's own name unless one is
  // typed here (an empty entry keeps the default). returnVar lists the names in effect, which is
  // what Optimize, Data History and later steps' #name suggestions read.
  const handleLinkOutputChange = (blockId: string, leaves: ReturnLeaf[], path: string, value: string, listId: string) => {
    updateBlock(listId, blockId, block => {
      const current = (p: string) => block.returnBindings?.find(b => b.path === p)?.var || '';
      const bindings = leaves.map(l => ({ path: l.path, var: l.path === path ? value : current(l.path) }));
      return { ...block, returnBindings: bindings, returnVar: bindings.map(b => b.var.trim() || b.path).join(', ') };
    });
  };

  // What a linked step saves, as the version it runs does: the edge's list for that version, else
  // the toolbox's (the newest) for a step with none in its snapshot. Kept on the step so #name
  // suggestions, Run or Configure, and Optimize read it. A snapshot goes stale when a workflow
  // further down changes, so it is put right whenever the edge says otherwise. Not an edit (the
  // signature ignores the schema snapshot), so nothing turns "Unsaved".
  useEffect(() => {
    const live = statusData?.instruments?.[LIBRARY_INSTRUMENT] || {};
    const patch = (list: SequenceBlock[]) => {
      let changed = false;
      const next = list.map(b => {
        if (b.instrument !== LIBRARY_INSTRUMENT) return b;
        const had = (b.schema as any)?.return_paths;
        const told = linkNodeOf(linkNodes, b.ref?.name || b.method, b.ref)?.outputs;
        const paths = told ?? (Array.isArray(had) ? had : live[b.method]?.return_paths);
        if (!Array.isArray(paths) || paths === had || JSON.stringify(paths) === JSON.stringify(had)) return b;
        changed = true;
        return { ...b, schema: { ...(b.schema || {}), return_paths: paths } };
      });
      return changed ? next : null;
    };
    const p = patch(prepSequence), m = patch(sequence), c = patch(cleanupSequence);
    if (p) setPrepSequence(p);
    if (m) setSequence(m);
    if (c) setCleanupSequence(c);
  }, [statusData, linkNodes, prepSequence, sequence, cleanupSequence]); // eslint-disable-line react-hooks/exhaustive-deps

  // One step is open for editing at a time; every other step shows its one-line summary. A
  // click anywhere outside the open step closes it (see the effect below), so finishing an edit
  // never needs a hunt for the fold control. This is editor state, not the step's: the old
  // per-step `isExpanded` flag let any number stay open and gave a step with nothing but an output
  // (Balance.tare) no way to close at all.
  const [openStep, setOpenStep] = useState<{ listId: string; id: string } | null>(null);
  const isOpenStep = (listId: string, blockId: string) => openStep?.listId === listId && openStep.id === blockId;
  const toggleExpand = (blockId: string, listId: string) => {
    setOpenStep(prev => (prev?.listId === listId && prev.id === blockId ? null : { listId, id: blockId }));
  };
  useEffect(() => {
    if (!openStep) return;
    const close = (e: Event) => {
      const t = e.target as Element | null;
      if (!t || typeof t.closest !== 'function') return;
      if (t.closest(`[data-step-key="${openStep.listId}:${openStep.id}"]`)) return;
      // A suggestion list or a dialog opened from this step is part of editing it.
      if (t.closest('[data-ivoryos-popover], [role="dialog"]')) return;
      setOpenStep(null);
    };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) setOpenStep(null); };
    document.addEventListener('mousedown', close, true);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', close, true); document.removeEventListener('keydown', key); };
  }, [openStep]);

  // A folded step lists its arguments; clicking one opens the step on that field.
  const paramFieldId = (listId: string, blockId: string, paramKey: string) => `param-${listId}-${blockId}-${paramKey}`;
  const editParam = (blockId: string, listId: string, paramKey: string) => {
    setOpenStep({ listId, id: blockId });
    setTimeout(() => {
      const el = document.getElementById(paramFieldId(listId, blockId, paramKey)) as HTMLInputElement | null;
      el?.focus();
      el?.select?.();
    }, 30);
  };

  // Disable or enable a step. An If or While is switched off as a whole, through its End (shared-ui
  // disabledBy), by the flag on its opening step alone: the steps inside keep their own, so one
  // that was off before stays off when the block comes back on. So Disable on an Else or an End
  // acts on the If or While it belongs to, and Enable on a step that is off because of the block
  // around it switches that block back on.
  const toggleHideBlock = (blockId: string, listId: string) => {
    const list = getSequenceList(listId);
    const index = list.findIndex(b => b.id === blockId);
    if (index === -1) return;
    const owner = disabledBy(list).get(index);
    const start = constructStart(list, index);
    const target = owner !== undefined ? owner : start !== -1 ? start : index;
    updateBlock(listId, list[target].id, block => ({ ...block, isHidden: owner === undefined }));
  };

  const toggleBatchAction = (blockId: string, listId: string) => {
    updateBlock(listId, blockId, block => ({ ...block, isBatchAction: !block.isBatchAction }));
  };

  /**
   * Open the drawer for a link block, resolving the exact version it is pinned to. The cached
   * toolbox entry is only ever the head, so a step pinned to v1 next to a v4 head would otherwise
   * be previewed as v4 — showing steps that are not the ones it will run.
   */
  const openPeek = async (block: SequenceBlock, listId: string) => {
    if (!block.ref) return;
    const name = block.ref.name || block.method;
    const entry = instruments[LIBRARY_INSTRUMENT]?.[name];
    const target: WorkflowPeekTarget = {
      name,
      version: block.ref.version,
      mode: block.ref.mode,
      params: block.params || {},
      saved: getVariablesBefore(listId, getSequenceList(listId).findIndex(b => b.id === block.id)),
      renames: linkRenames(block),
    };

    setPeek({ target, listId, blockId: block.id });
    setPeekError(null);
    setPeekBody(entry?.body ?? null);

    const pinned = block.ref.mode !== 'latest' ? block.ref.version : undefined;
    if (!pinned || pinned === entry?.body?.version) {
      if (!entry?.body) setPeekError(`'${name}' is not available from this server right now.`);
      return;
    }
    if (!fetchWorkflowVersion) {
      setPeekBody(null);
      setPeekError(`This step is pinned to v${pinned}, which can't be loaded here.`);
      return;
    }
    setPeekLoading(true);
    try {
      setPeekBody(await fetchWorkflowVersion(name, pinned));
    } catch (e: any) {
      setPeekBody(null);
      setPeekError(`Could not load '${name}' v${pinned} (${e?.message || e}).`);
    } finally {
      setPeekLoading(false);
    }
  };

  const closePeek = () => { setPeek(null); setPeekBody(null); setPeekError(null); };

  /**
   * One saved workflow, for the drawer to step into: the newest from the toolbox, which already
   * holds it, and any other version from the server. Never the newest in place of a pinned one.
   */
  const loadSavedWorkflow = async (name: string, version?: number) => {
    const head = instruments[LIBRARY_INSTRUMENT]?.[name]?.body;
    if (head && (version === undefined || version === head.version)) return head;
    if (version === undefined) throw new Error('it is not available from this server right now');
    if (!fetchWorkflowVersion) throw new Error(`v${version} cannot be loaded here`);
    return fetchWorkflowVersion(name, version);
  };

  /**
   * Output names already in use across all three phases, so incoming copies can be given
   * collision-free ones. `ignore` skips a range that is about to be replaced (a group being
   * refreshed, or the link block being detached), which would otherwise reserve its own names
   * against itself.
   */
  const takenReturnVars = (ignore?: { listId: string; start: number; size: number }) => {
    const lists: [string, SequenceBlock[]][] = [
      ['prep', prepSequence], ['canvas', sequence], ['cleanup', cleanupSequence],
    ];
    const blocks: SequenceBlock[] = [];
    lists.forEach(([id, list]) => list.forEach((block, index) => {
      if (ignore && ignore.listId === id && index >= ignore.start && index < ignore.start + ignore.size) return;
      blocks.push(block);
    }));
    return collectReturnVars(blocks);
  };

  /** Applies the renames and tells the user, since a silent rename is its own kind of surprise. */
  const adoptReturnVars = async (
    blocks: SequenceBlock[],
    ignore?: { listId: string; start: number; size: number },
  ) => {
    const { blocks: adopted, renamed } = uniquifyReturnVars(blocks, takenReturnVars(ignore));
    if (renamed.length) {
      await notify(
        renamed.map(r => `  ${r.from}  →  ${r.to}`).join('\n'),
        {
          title: renamed.length === 1 ? 'Renamed one output variable' : `Renamed ${renamed.length} output variables`,
        },
      );
    }
    return adopted;
  };

  // Open or closed is kept per group id, not per first step: keyed by the first step, a step
  // dragged into a group's top place or its first step dragged out closed the group (issue 75).
  const groupKey = (listId: string, groupId: string) => `${listId}::${groupId}`;

  type GroupInfo = {
    startIndex: number; size: number; key: string; firstId: string;
    id: string; name: string; from?: { name: string; version?: number };
  };
  type DragRow =
    | { kind: 'collapsed'; group: GroupInfo; dndIndex: number }
    | { kind: 'header'; group: GroupInfo; dndIndex: number }
    | { kind: 'block'; index: number; dndIndex: number; group?: GroupInfo }
    | { kind: 'cap'; group: GroupInfo; dndIndex: number };

  /**
   * What the list actually renders, and how those rows map back onto the underlying flat array.
   *
   * Every rendered row is a Draggable, and its drag index is its position. A collapsed group is one
   * row standing for all of its steps (`rowSlice`), which is what lets it move as a unit. An open
   * group's header and its "end of" line are Draggables too, with dragging disabled (issue 75): as
   * plain elements between Draggables the library neither moved them aside while a step was dragged
   * past (cards slid over them) nor counted them as positions, so "just above the end line" and
   * "just below it" were one drop index, and a step dropped at a group's first or last place, even
   * picked up and put back where it was, landed outside the group. As rows of their own, each gap
   * the eye sees is a drop index of its own, and `dropTarget` reads the group from its neighbours.
   *
   * An earlier version kept collapsed members mounted and hid them with `display:none`. That left
   * zero-sized draggables in the index space, so a collapsed group could not be grabbed at all and
   * drop positions were wrong for every other block in the list.
   */
  const buildDragRows = (list: SequenceBlock[], listId: string) => {
    const bounds = groupBounds(list);
    const rows: DragRow[] = [];

    let i = 0;
    while (i < list.length) {
      const info = bounds.get(i);
      if (info) {
        const group: GroupInfo = { ...info, startIndex: i, key: groupKey(listId, info.id), firstId: list[i].id };
        if (expandedGroups[group.key]) {
          rows.push({ kind: 'header', group, dndIndex: rows.length });
          for (let j = i; j < i + info.size; j++) {
            rows.push({ kind: 'block', index: j, dndIndex: rows.length, group });
          }
          rows.push({ kind: 'cap', group, dndIndex: rows.length });
        } else {
          rows.push({ kind: 'collapsed', group, dndIndex: rows.length });
        }
        i += info.size;
      } else {
        rows.push({ kind: 'block', index: i, dndIndex: rows.length });
        i += 1;
      }
    }
    return { rows };
  };

  /** The real steps a row picks up: one step, a collapsed group's whole range, or none (header, end line). */
  const rowSlice = (row: DragRow | undefined): { start: number; size: number } | null => {
    if (!row) return null;
    if (row.kind === 'block') return { start: row.index, size: 1 };
    if (row.kind === 'collapsed') return { start: row.group.startIndex, size: row.group.size };
    return null;
  };

  /**
   * Where a drop lands, from the drag library's index: the place in the real list (before any
   * removal of the dragged steps) and the open group it falls inside, if any.
   *
   * `skip` is the dragged row's own index for a move within one list: the library counts positions
   * with that row taken out. A gap is inside a group when the row above it is that group's header or
   * one of its steps and the row below is one of its steps or its end line.
   */
  const dropTarget = (list: SequenceBlock[], listId: string, dndIndex: number, skip?: number) => {
    const rows = buildDragRows(list, listId).rows.filter(r => r.dndIndex !== skip);
    const above = rows[dndIndex - 1];
    const below = rows[dndIndex];
    const at = !below ? list.length
      : below.kind === 'block' ? below.index
      : below.kind === 'cap' ? below.group.startIndex + below.group.size
      : below.group.startIndex;
    const opening = above && (above.kind === 'header' || (above.kind === 'block' && above.group)) ? above.group : undefined;
    const closing = below && (below.kind === 'cap' || (below.kind === 'block' && below.group)) ? below.group : undefined;
    const inside = opening && closing && opening.key === closing.key ? opening : undefined;
    return { at, inside, group: inside ? list[inside.startIndex]?.group : undefined };
  };

  /**
   * The group's header row. Rendered plain when the group is open (its steps follow below), and
   * inside a Draggable when collapsed, so the whole group can be picked up and moved as one.
   */
  const renderGroupHeader = (listId: string, group: GroupInfo, open: boolean) => {
    // Deliberately no version badge and no "update" action. A group is organisation, not a link:
    // it has no ongoing relationship with whatever the steps were copied from, so advertising
    // staleness here would promise a relationship that does not exist. `from` is a label only.
    return (
      <div className={`flex items-center gap-2 flex-wrap px-2.5 py-1.5 rounded-lg border border-gray-300 dark:border-white/15 bg-gray-100/80 dark:bg-white/[0.06] text-[11px] text-gray-600 dark:text-gray-300 ${
        open ? '' : 'cursor-grab active:cursor-grabbing'
      }`}>
        <button
          type="button"
          onClick={() => toggleGroup(listId, group.id)}
          title={open
            ? 'Collapse these steps — collapsed, the whole group can be dragged as one'
            : 'Show the steps in this group. Drag this bar to move the whole group.'}
          className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
        >
          {open ? <ChevronDown className="w-3.5 h-3.5 shrink-0 text-gray-400" />
                : <ChevronRight className="w-3.5 h-3.5 shrink-0 text-gray-400" />}
          <Copy className="w-3 h-3 shrink-0 text-gray-400" />
          {/* Verbatim: a workflow name is typed by a person, unlike an instrument or method
              name introspected from Python where underscores and lower case are an artefact of
              the identifier rather than a choice. */}
          <span className="font-bold truncate">{group.name}</span>
          <span className="text-gray-400 dark:text-gray-500 shrink-0">
            {group.size} step{group.size === 1 ? '' : 's'}
          </span>
          {group.from && (
            <span className="text-gray-400 dark:text-gray-500 shrink-0 truncate">
              · copied from {group.from.name}{group.from.version ? ` v${group.from.version}` : ''}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => renameGroup(listId, group.startIndex, group.size)}
          title="Rename this group"
          className="px-1.5 py-0.5 rounded border text-[10px] font-bold shrink-0 bg-white border-gray-200 text-gray-600 hover:bg-gray-50 dark:bg-white/5 dark:border-white/10 dark:text-gray-300"
        >
          Rename
        </button>
        <button
          type="button"
          onClick={() => ungroup(listId, group.startIndex, group.size)}
          title="Dissolve the group. The steps stay exactly as they are, just no longer drawn as a unit."
          className="px-1.5 py-0.5 rounded border text-[10px] font-bold shrink-0 bg-white border-gray-200 text-gray-600 hover:bg-gray-50 dark:bg-white/5 dark:border-white/10 dark:text-gray-300"
        >
          Ungroup
        </button>
        {/* An icon beside the delete, not a third word: the header is narrow, and its name comes first. */}
        <button
          type="button"
          onClick={() => duplicateGroup(listId, group.startIndex, group.size)}
          title="Duplicate this group: a copy of every step, as a new group right after it"
          aria-label="Duplicate this group"
          className="p-1 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-200/70 dark:hover:text-gray-200 dark:hover:bg-white/10 shrink-0"
        >
          <CopyPlus className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => removeGroup(listId, group.startIndex, group.size)}
          title="Remove every step in this group"
          className="p-1 rounded text-red-400 hover:text-red-600 hover:bg-red-50 dark:hover:text-red-300 dark:hover:bg-red-900/30 shrink-0"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  };

  const toggleGroup = (listId: string, groupId: string) =>
    setExpandedGroups(prev => ({ ...prev, [groupKey(listId, groupId)]: !prev[groupKey(listId, groupId)] }));

  /** Drop a whole group at once, rather than making the user delete N cards one by one. */
  const removeGroup = async (listId: string, startIndex: number, size: number) => {
    const list = Array.from(getSequenceList(listId));
    const name = list[startIndex]?.group?.name;
    const ok = await confirmDialog(
      `Remove all ${size} step(s) in '${name}'?`,
      { title: 'Remove group', confirmLabel: 'Remove', tone: 'danger' },
    );
    if (!ok) return;
    list.splice(startIndex, size);
    setSequenceList(listId, list);
  };

  /**
   * The whole group again, right after it: each step a copy with its own id and parameters, as
   * Duplicate step does. The copy is a group of its own (a new id, or the two would read as one
   * group), named after the original, and opened or closed as the original is.
   */
  const duplicateGroup = (listId: string, startIndex: number, size: number) => {
    const list = Array.from(getSequenceList(listId));
    const original = list[startIndex]?.group;
    if (!original) return;
    const taken = new Set(list.map(b => b.group?.name).filter(Boolean) as string[]);
    let name = `${original.name} (copy)`;
    for (let n = 2; taken.has(name); n += 1) name = `${original.name} (copy ${n})`;
    const group = { ...original, id: newGroupId(), name };
    const copies = list.slice(startIndex, startIndex + size).map(b => ({
      ...b,
      id: newBlockId(),
      params: JSON.parse(JSON.stringify(b.params || {})),
      group,
    }));
    if (!copies.length) return;
    list.splice(startIndex + size, 0, ...copies);
    setSequenceList(listId, list);
    setExpandedGroups(prev => ({ ...prev, [groupKey(listId, group.id)]: !!prev[groupKey(listId, original.id)] }));
  };

  /** Dissolve the grouping. The steps are untouched — they just stop being drawn as a unit. */
  const ungroup = (listId: string, startIndex: number, size: number) => {
    const list = Array.from(getSequenceList(listId));
    for (let i = startIndex; i < startIndex + size && i < list.length; i++) {
      list[i] = { ...list[i], group: undefined };
    }
    setSequenceList(listId, list);
  };

  const isSelected = (listId: string, blockId: string) =>
    selection.listId === listId && selection.ids.includes(blockId);

  const toggleSelect = (listId: string, blockId: string) => setSelection(prev => {
    if (prev.listId !== listId) return { listId, ids: [blockId] };
    const ids = prev.ids.includes(blockId)
      ? prev.ids.filter(id => id !== blockId)
      : [...prev.ids, blockId];
    return { listId, ids };
  });

  const clearSelection = () => setSelection({ listId: '', ids: [] });

  /**
   * Selecting is a mode, not a permanent affordance. Checkboxes on every card all the time is a
   * lot of chrome for something used occasionally, so they only appear once this is switched on.
   * Being in the mode *is* `selection.listId` — there is no second flag to keep in step.
   */
  const toggleSelectMode = (listId: string) => setSelection(prev => (
    prev.listId === listId ? { listId: '', ids: [] } : { listId, ids: [] }
  ));

  const renderSelectToggle = (listId: string) => {
    const on = selection.listId === listId;
    return (
      <button
        type="button"
        onClick={() => toggleSelectMode(listId)}
        title={on ? 'Leave select mode' : 'Select several steps to put them in a group'}
        className={`flex items-center space-x-1.5 text-[11px] font-medium transition-colors ${
          on
            ? 'text-gray-900 dark:text-white'
            : 'text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200'
        }`}
      >
        <ListChecks className="w-3.5 h-3.5" />
        <span>Select</span>
      </button>
    );
  };

  const nextGroupName = (list: SequenceBlock[]) => {
    const taken = new Set(list.map(b => b.group?.name).filter(Boolean) as string[]);
    let n = 1;
    while (taken.has(`Group ${n}`)) n += 1;
    return `Group ${n}`;
  };

  /** Where the current selection sits, and whether it can simply be wrapped where it is. */
  const selectionInfo = (listId: string) => {
    const list = getSequenceList(listId);
    const indices = list
      .map((block, index) => ({ block, index }))
      .filter(({ block }) => selection.ids.includes(block.id))
      .map(({ index }) => index)
      .sort((a, b) => a - b);
    if (!indices.length) return null;

    const first = indices[0];
    const last = indices[indices.length - 1];
    const contiguous = last - first === indices.length - 1;
    const anyGrouped = indices.some(i => list[i].group);
    // Only offer "add to" when the run sits flush against exactly one group, so joining it keeps
    // the group contiguous without moving anything.
    const neighbour = !anyGrouped && contiguous
      ? (list[first - 1]?.group ?? list[last + 1]?.group)
      : undefined;
    return { list, indices, first, last, contiguous, neighbour };
  };

  /**
   * Put the selected steps in a group — a new one, or `adopt` to extend the group they abut.
   *
   * A group is a *consecutive* run, so a scattered selection has to be brought together first.
   * That reorders the workflow, which changes what runs when, so it is never done silently.
   */
  const groupSelection = async (listId: string, adopt?: SequenceBlock['group']) => {
    const info = selectionInfo(listId);
    if (!info) return;
    const { indices, first, contiguous } = info;

    if (!contiguous) {
      const ok = await confirmDialog(
        'The selected steps are not next to each other. Grouping them moves them together, which '
        + 'changes the order they run in.',
        { title: 'Move steps together?', confirmLabel: 'Move and group', tone: 'danger' },
      );
      if (!ok) return;
    }

    const list = Array.from(getSequenceList(listId));
    const picked = indices.map(i => list[i]);
    [...indices].reverse().forEach(i => list.splice(i, 1));

    const group = adopt ?? { id: newGroupId(), name: nextGroupName(list) };
    list.splice(first, 0, ...picked.map(block => ({ ...block, group })));

    setSequenceList(listId, list);
    setExpandedGroups(prev => ({ ...prev, [groupKey(listId, group.id)]: true }));
    clearSelection();
  };

  const renameGroup = async (listId: string, startIndex: number, size: number) => {
    const list = Array.from(getSequenceList(listId));
    const current = list[startIndex]?.group;
    if (!current) return;
    const name = await promptDialog('What should this group be called?', {
      title: 'Rename group', defaultValue: current.name, confirmLabel: 'Rename',
    });
    if (!name) return;
    for (let i = startIndex; i < startIndex + size && i < list.length; i++) {
      list[i] = { ...list[i], group: { ...list[i].group!, name } };
    }
    setSequenceList(listId, list);
  };

  /** Turn a link into an owned copy: the steps are inlined here and stop tracking the source. */
  const detachBlock = async (index: number, listId: string) => {
    const list = Array.from(getSequenceList(listId));
    const block = list[index];
    if (!block?.ref) return;
    const name = block.ref.name || block.method;
    const entry = instruments[LIBRARY_INSTRUMENT]?.[name];
    if (!entry?.body) {
      await notify(`'${name}' is not available from this server right now.`,
                   { title: 'Cannot detach', tone: 'error' });
      return;
    }

    // Detach must inline the version this step was actually pinned to, not whatever the library
    // currently holds. The cached toolbox entry is the head, so a step pinned to v1 sitting next to
    // a v4 head would otherwise be silently swapped to v4 by a button labelled "Detach" — the exact
    // substitution-without-telling-you that pinning exists to prevent.
    let body = entry.body;
    const pinned = block.ref.mode !== 'latest' ? block.ref.version : undefined;
    if (pinned && pinned !== entry.body?.version) {
      if (!fetchWorkflowVersion) {
        await notify(
          `This step is pinned to '${name}' v${pinned}, and that version can't be loaded here. `
          + `Update the step to the latest version first if that's what you want.`,
          { title: 'Cannot detach', tone: 'error' },
        );
        return;
      }
      try {
        body = await fetchWorkflowVersion(name, pinned);
      } catch (e: any) {
        await notify(`Could not load '${name}' v${pinned} (${e?.message || e}).`,
                     { title: 'Cannot detach', tone: 'error' });
        return;
      }
    }

    // Re-read: an await happened, so the list may have moved under us.
    const current = Array.from(getSequenceList(listId));
    const at = current.findIndex(b => b.id === block.id);
    if (at === -1) return;
    const inlined = await adoptReturnVars(
      detachLink(block, body, instruments),
      { listId, start: at, size: 1 },
    );
    current.splice(at, 1, ...inlined);
    setSequenceList(listId, current);
  };

  const applyRelink = (blockId: string, listId: string) => {
    updateBlock(listId, blockId, block => {
      if (!block.ref) return block;
      const name = block.ref.name || block.method;
      const entry = instruments[LIBRARY_INSTRUMENT]?.[name];
      if (!entry?.body) return block;

      // Values for parameters the new version no longer exposes are dropped rather than carried
      // along: keeping them would leave the step holding an argument nothing reads, which is what
      // used to surface later as a "no longer supported" warning with no way to clear it.
      const nextParams = entry.parameters || {};
      const kept = Object.fromEntries(
        Object.entries(block.params || {}).filter(([key]) => key in nextParams)
      );

      return {
        ...block,
        params: kept,
        schema: { ...block.schema, parameters: nextParams },
        ref: { ...block.ref, version: entry.body.version, body_hash: entry.body.body_hash },
      };
    });
  };

  /**
   * Re-pin a link to the newest saved version, after showing what that changes. The steps a link
   * runs are invisible on the canvas, so "v4 available — update" without a diff would be asking
   * someone to re-point hardware instructions at something they have never seen.
   */
  const relinkToLatest = async (blockId: string, listId: string) => {
    const block = getSequenceList(listId).find(b => b.id === blockId);
    if (!block?.ref) return;
    const name = block.ref.name || block.method;
    const entry = instruments[LIBRARY_INSTRUMENT]?.[name];
    if (!entry?.body) {
      await notify(`'${name}' is not available from this server right now.`,
                   { title: 'Cannot update', tone: 'error' });
      return;
    }

    const pinned = block.ref.mode !== 'latest' ? block.ref.version : undefined;
    let currentBody = entry.body;
    if (pinned && pinned !== entry.body.version && fetchWorkflowVersion) {
      try {
        currentBody = await fetchWorkflowVersion(name, pinned);
      } catch {
        // Fall back to comparing head against itself rather than blocking the update outright;
        // the diff then simply shows no differences and the version number still moves.
        currentBody = entry.body;
      }
    }

    // What this step's own inputs become. Separate from the step diff: these are the values the
    // caller supplies, and the update is what adds or drops them.
    const nextParams = entry.parameters || {};
    const supplied = block.params || {};
    const paramChanges = {
      added: Object.keys(nextParams).filter(key => !(key in supplied)),
      removed: Object.keys(supplied).filter(key => !(key in nextParams))
        .map(key => ({ key, value: supplied[key] })),
    };

    setDiff({
      title: name,
      fromLabel: pinned ? `v${pinned}` : 'latest',
      toLabel: `v${entry.body.version}`,
      rows: diffSteps(flattenSavedBody(currentBody), flattenSavedBody(entry.body)),
      paramChanges,
      applyLabel: `Pin to v${entry.body.version}`,
      apply: () => { setDiff(null); applyRelink(blockId, listId); },
    });
  };

  const toggleToolbox = (instName: string) => {
    setExpandedToolbox(prev => ({ ...prev, [instName]: !prev[instName] }));
  };
  // Toolbox groups (Logic, Workflows, Instruments, each instrument) start open; this records the
  // ones folded away, per browser (read after mount, AGENTS.md section 11). `expandedToolbox` is
  // the opposite, for things that start closed.
  const [foldedToolbox, setFoldedToolbox] = useState<Record<string, boolean>>({});
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(FOLDED_TOOLBOX_KEY) || 'null');
      if (saved && typeof saved === 'object') setFoldedToolbox(saved);
    } catch { /* starts open */ }
  }, []);
  const rememberFolds = (next: Record<string, boolean>) => {
    try { localStorage.setItem(FOLDED_TOOLBOX_KEY, JSON.stringify(next)); } catch { /* not kept */ }
    return next;
  };
  const toggleFold = (key: string) => setFoldedToolbox(prev => rememberFolds({ ...prev, [key]: !prev[key] }));
  // Everything at once (FoldAllToggle beside #auto): Logic, Workflows and every instrument fold
  // to one line each, under an open Instruments heading, and open again together.
  const foldAll = (names: string[], folded: boolean) => setFoldedToolbox(prev => {
    const next: Record<string, boolean> = { ...prev, logic: folded, workflows: folded, instruments: false };
    names.forEach(n => { next[`inst:${n}`] = folded; });
    return rememberFolds(next);
  });

  const removeBlock = (index: number, listId: string) => {
    const list = Array.from(getSequenceList(listId));
    const block = list[index];
    const toDelete = [index];

    if (block.method === 'If') {
      let depth = 1;
      for (let i = index + 1; i < list.length; i++) {
        const b = list[i];
        if (b.method === 'If') depth++;
        else if (b.method === 'End_If') depth--;
        
        toDelete.push(i);
        if (depth === 0) break;
      }
    } else if (block.method === 'While') {
      let depth = 1;
      for (let i = index + 1; i < list.length; i++) {
        const b = list[i];
        if (b.method === 'While') depth++;
        else if (b.method === 'End_While') depth--;
        
        toDelete.push(i);
        if (depth === 0) break;
      }
    }

    // Remove from highest index to lowest to avoid shifting issues
    toDelete.sort((a, b) => b - a).forEach(i => {
      list.splice(i, 1);
    });

    setSequenceList(listId, list);
  };

  const newBlockId = () => `block-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

  // How many blocks a flow-control opener owns, including its own matching End_/Else blocks —
  // duplicating or deleting an 'If' has to take the whole construct, or the canvas is left with
  // an unmatched End_If that can never execute.
  const blockGroupLength = (list: SequenceBlock[], index: number): number => {
    const block = list[index];
    const opener = block?.method === 'If' ? 'If' : block?.method === 'While' ? 'While' : null;
    if (!opener) return 1;
    const closer = opener === 'If' ? 'End_If' : 'End_While';
    let depth = 1;
    for (let i = index + 1; i < list.length; i++) {
      if (list[i].method === opener) depth++;
      else if (list[i].method === closer) {
        depth--;
        if (depth === 0) return i - index + 1;
      }
    }
    return list.length - index;
  };

  // Legacy IvoryOS let you copy a configured step instead of dragging a fresh one in and
  // retyping every parameter — by far the fastest way to build a repetitive protocol.
  const duplicateBlock = (index: number, listId: string) => {
    const list = Array.from(getSequenceList(listId));
    const span = blockGroupLength(list, index);
    const copies = list.slice(index, index + span).map(b => ({
      ...b,
      id: newBlockId(),
      params: JSON.parse(JSON.stringify(b.params || {})),
    }));
    list.splice(index + span, 0, ...copies);
    setSequenceList(listId, list);
  };

  // Variables a step can legally reference: only those produced *before* it runs. Legacy scoped
  // its autocomplete the same way (`get_autocomplete_variables(before_id=...)`) so you can't wire
  // a parameter to a value that doesn't exist yet at that point in the run.
  const collectVarsUpTo = (blocks: SequenceBlock[], upTo: number): string[] => {
    const out: string[] = [];
    // A disabled step saves nothing. Judged on the whole list, not the slice: an If switched off
    // above this step may close below it.
    const off = disabledBy(blocks);
    blocks.slice(0, upTo).forEach((b, i) => {
      if (off.has(i)) return;
      const isUserInput = (b.instrument === 'Flow_Control' || b.instrument === 'Flow Control') && b.method === 'User_Input';
      if ((isUserInput || isSetVariable(b)) && b.params?.variable_name) out.push(String(b.params.variable_name).trim());
      returnVarNames(b).forEach(v => out.push(v));
    });
    return out;
  };

  const getVariablesBefore = (listId: string, index: number): string[] => {
    const vars: string[] = [];
    // Phases always run prep -> main -> cleanup, so earlier phases are fully in scope.
    if (listId === 'prep') {
      vars.push(...collectVarsUpTo(prepSequence, index));
    } else if (listId === 'canvas') {
      vars.push(...collectVarsUpTo(prepSequence, prepSequence.length));
      vars.push(...collectVarsUpTo(sequence, index));
    } else {
      vars.push(...collectVarsUpTo(prepSequence, prepSequence.length));
      vars.push(...collectVarsUpTo(sequence, sequence.length));
      vars.push(...collectVarsUpTo(cleanupSequence, index));
    }
    return Array.from(new Set(vars.filter(Boolean)));
  };

  const renderSequenceList = (listId: string, title: string, sequenceList: SequenceBlock[]) => (
    <div>
      {selection.listId === listId && (() => {
        const info = selectionInfo(listId);
        const count = selection.ids.length;
        return (
          <div className="mb-2 flex items-center flex-wrap gap-2 px-2.5 py-1.5 rounded-lg border border-accent-tint/60 bg-accent-soft text-[11px]">
            <span className="font-semibold text-gray-900 dark:text-white">
              {count > 0
                ? `${count} step${count === 1 ? '' : 's'} selected`
                : 'Tick the steps you want to group'}
            </span>
            {info && !info.contiguous && (
              <span className="text-gray-900/70 dark:text-white/70">
                not next to each other — grouping will move them together
              </span>
            )}
            <div className="flex-1" />
            {info?.neighbour && (
              <button
                type="button"
                onClick={() => groupSelection(listId, info.neighbour)}
                className="px-2 py-0.5 rounded border text-[10px] font-bold bg-white border-accent-tint text-accent-fg hover:bg-accent-soft dark:bg-white/5"
              >
                Add to {info.neighbour.name}
              </button>
            )}
            {count > 0 && (
              <button
                type="button"
                onClick={() => groupSelection(listId)}
                className="px-2 py-0.5 rounded text-[10px] font-bold bg-accent text-on-accent hover:bg-accent-hover"
              >
                Group
              </button>
            )}
            <button
              type="button"
              onClick={clearSelection}
              className="px-2 py-0.5 rounded border text-[10px] font-bold bg-white border-gray-200 text-gray-600 hover:bg-gray-50 dark:bg-white/5 dark:border-white/10 dark:text-gray-300"
            >
              {count > 0 ? 'Cancel' : 'Done'}
            </button>
          </div>
        );
      })()}

      <Droppable droppableId={listId} isDropDisabled={listId !== activePhase}>
        {(provided, snapshot) => (
          <div 
            ref={provided.innerRef}
            {...provided.droppableProps}
            className={`min-h-[100px] border-2 border-dashed rounded-xl p-2 transition-colors ${snapshot.isDraggingOver ? 'bg-gray-100/50 dark:bg-white/10 border-gray-300 dark:border-white/20 dark:bg-white/[0.02] dark:border-white/30' : 'border-gray-200 dark:border-white/10'}`}
          >
            {sequenceList.length === 0 ? (
              <div className="h-24 flex flex-col items-center justify-center gap-1 text-gray-400 dark:text-gray-500">
                <p className="text-xs font-medium">Drag steps here</p>
                {/* Empty, the list says when its phase runs: the one place a newcomer reads it. */}
                <p className="text-[11px] first-letter:uppercase">{PHASES.find(p => p.id === listId)?.when ?? title}</p>
              </div>
            ) : (
              <div className="space-y-1.5">
                {(() => {
                  // Pre-compute nesting depth for each block
                  const nestColors = [
                    // No purple: on a step it means "once per batch".
                    'border-l-blue-500', 'border-l-lime-500', 'border-l-amber-500',
                    'border-l-emerald-500', 'border-l-rose-500', 'border-l-cyan-500'
                  ];
                  const nestBgs = [
                    'bg-gray-100/30 dark:bg-white/10', 'bg-lime-50/30 dark:bg-lime-900/10',
                    'bg-amber-50/30 dark:bg-amber-900/10', 'bg-emerald-50/30 dark:bg-emerald-900/10',
                    'bg-rose-50/30 dark:bg-rose-900/10', 'bg-cyan-50/30 dark:bg-cyan-900/10'
                  ];
                  let depth = 0;
                  const depths: number[] = [];
                  for (const b of sequenceList) {
                    if (b.instrument === 'Flow_Control') {
                      if (b.method === 'End_If' || b.method === 'End_While' || b.method === 'Else') depth = Math.max(0, depth - 1);
                      depths.push(depth);
                      if (b.method === 'If' || b.method === 'While' || b.method === 'Else') depth++;
                    } else {
                      depths.push(depth);
                    }
                  }

                  // Steps that are switched off, by their own flag or by the If or While around them.
                  const offSteps = disabledBy(sequenceList);

                  // Only rendered rows get a drag index, so a collapsed group is one draggable
                  // standing for all its steps. See buildDragRows.
                  const { rows } = buildDragRows(sequenceList, listId);

                  return (<>{rows.map((row) => {
                  if (row.kind === 'collapsed') {
                    return (
                      // disableInteractiveElementBlocking: the header is mostly <button>s (the
                      // title, Ungroup, delete), and dnd refuses to start a drag on an interactive
                      // element by default — so grabbing the bar anywhere a user actually aims did
                      // nothing. A click still works: dnd only begins a drag past its movement
                      // threshold.
                      <Draggable
                        key={`group-${row.group.firstId}`}
                        draggableId={`group-${row.group.firstId}`}
                        index={row.dndIndex}
                        disableInteractiveElementBlocking
                      >
                        {(provided, snapshot) => (
                          <div
                            ref={provided.innerRef}
                            {...provided.draggableProps}
                            {...provided.dragHandleProps}
                            // Dragged, the bar hides and a chip stands in, as a step's card does.
                            // Without the chip's explicit visibility the bar vanished the moment
                            // the canvas switched phase mid-drag, because the list it came from
                            // is hidden then and the bar inherited that.
                            style={{ ...provided.draggableProps.style, ...(snapshot.isDragging ? { visibility: 'hidden' as const } : {}) }}
                            onPointerDownCapture={(e) => { grabX.current = e.clientX - e.currentTarget.getBoundingClientRect().left; }}
                            className={`relative ${snapshot.isDragging ? 'z-50' : ''}`}
                          >
                            {snapshot.isDragging && (
                              <div
                                style={{ visibility: 'visible', position: 'absolute', left: grabX.current, top: 0, transform: 'translateX(-50%)' }}
                                className="inline-flex items-center gap-2 h-9 px-2.5 rounded-lg border border-accent bg-white dark:bg-[#1a1a1a] shadow-xl whitespace-nowrap text-[12px] text-gray-700 dark:text-gray-200"
                              >
                                <Copy className="w-3 h-3 shrink-0 text-gray-400" />
                                <span className="font-bold">{row.group.name}</span>
                                <span className="text-gray-400 dark:text-gray-500">{row.group.size} step{row.group.size === 1 ? '' : 's'}</span>
                              </div>
                            )}
                            {renderGroupHeader(listId, row.group, false)}
                          </div>
                        )}
                      </Draggable>
                    );
                  }
                  // An open group's header and end line are fixed Draggables (dragging disabled):
                  // the library moves them aside like any card while a step passes, and each gap
                  // around them is a drop position of its own (issue 75; see buildDragRows).
                  if (row.kind === 'header') {
                    return (
                      <Draggable key={`header-${row.group.firstId}`} draggableId={`header-${row.group.firstId}`} index={row.dndIndex} isDragDisabled>
                        {(provided) => (
                          <div ref={provided.innerRef} {...provided.draggableProps}>
                            {renderGroupHeader(listId, row.group, true)}
                          </div>
                        )}
                      </Draggable>
                    );
                  }
                  if (row.kind === 'cap') {
                    return (
                      <Draggable key={`cap-${row.group.firstId}`} draggableId={`cap-${row.group.firstId}`} index={row.dndIndex} isDragDisabled>
                        {(provided) => (
                          // Closes the group so the eye knows where the copy stops and this workflow's
                          // own steps resume. Carries the same rail and indent as the members above it.
                          <div
                            ref={provided.innerRef}
                            {...provided.draggableProps}
                            className="ml-2.5 pl-3 border-l-2 border-gray-300 dark:border-white/20 text-[10px] text-gray-400 dark:text-gray-500 flex items-center gap-1.5"
                          >
                            <span className="h-px w-3 bg-gray-300 dark:bg-white/20" />
                            end of {row.group.name}
                          </div>
                        )}
                      </Draggable>
                    );
                  }

                  const index = row.index;
                  const block = sequenceList[index];
                  const isExpanded = isOpenStep(listId, block.id);
                  const inExpandedGroup = !!row.group;
                  const blockDepth = depths[index] || 0;
                  const nestColor = blockDepth > 0 ? nestColors[(blockDepth - 1) % nestColors.length] : '';
                  const nestBg = blockDepth > 0 ? nestBgs[(blockDepth - 1) % nestBgs.length] : '';
                  const isFlowBlock = block.instrument === 'Flow_Control' || block.instrument === 'Flow Control';
                  const isOff = offSteps.has(index);
                  // Duplicating a closing/branching half on its own would orphan it — only the
                  // opener (If/While) can be copied, and it copies the whole construct.
                  const isClosingFlowBlock = isFlowBlock && ['End_If', 'End_While', 'Else'].includes(block.method);
                  // User Input is laid out like a method card rather than like the other flow
                  // blocks: what it produces (the variable) sits where a step's Save sits, it can be
                  // per-sample or batch like any step, and its prompt and type are the body.
                  const isUserInputBlock = isFlowBlock && block.method === 'User_Input';
                  // Set variable reads like the assignment it is: `name = value`, inline, with its type.
                  const isSetVariableBlock = isSetVariable(block);
                  const availableVars = getVariablesBefore(listId, index);
                  // On a Library Workflows block the "method" is a saved workflow's name, which the
                  // user typed — it must not be prettified the way a Python identifier is.
                  const isLibraryBlock = block.instrument === LIBRARY_INSTRUMENT;
                  const isMissing = !isFlowBlock && (!statusData.instruments[block.instrument] || !statusData.instruments[block.instrument][block.method]);
                  let borderClass = blockDepth > 0 ? `border-gray-200 dark:border-white/10 border-l-4 ${nestColor}` : 'border-gray-200 dark:border-white/10';
                  
                  // A linked block's stored schema is the parameter list of the version it is
                  // **pinned to**, written whenever `ref` is written. That is what it must show:
                  // pulling the live (head) list in would change the step's parameters before the
                  // user has agreed to move to that version, which is the opposite of pinning.
                  // The new version's list arrives only through the update flow, alongside a diff.
                  //
                  // For an ordinary instrument block the stored schema is just a cache, so an empty
                  // one falls through to the live schema (a block imported from legacy JSON has
                  // `schema: {}` and would otherwise render no parameters at all).
                  const liveSchema = statusData.instruments?.[block.instrument]?.[block.method]?.parameters;
                  let effectiveSchema = block.schema?.parameters;
                  const pinnedTarget = linkTargetOf(block);
                  if (pinnedTarget && pinnedParams[pinnedTarget.key]) {
                    // Straight from the pinned body, so the fields shown are the ones this step
                    // will really pass — the stored snapshot is only a fallback until it resolves.
                    effectiveSchema = pinnedParams[pinnedTarget.key];
                    const told = linkNodeOf(linkNodes, pinnedTarget.name, block.ref)?.inputs;
                    if (told) effectiveSchema = Object.fromEntries(told.map(i => [i.name, { type: i.type || 'str', required: true }]));
                  } else if (block.instrument !== LIBRARY_INSTRUMENT
                      && liveSchema
                      && (!effectiveSchema || Object.keys(effectiveSchema).length === 0)) {
                    effectiveSchema = liveSchema;
                  }
                  
                  const blockWarnings: string[] = [];
                  if (isMissing) {
                      blockWarnings.push(`Method '${block.instrument}.${block.method}' no longer exists.`);
                  }
                  const loop = pinnedTarget ? loopBelow(linkNodeOf(linkNodes, pinnedTarget.name, block.ref)) : null;
                  if (loop) blockWarnings.push(`Makes a loop: ${loop.join(' › ')}. Take this step out.`);

                  // Deliberately no warning for a parameter the schema doesn't list. For a
                  // linked block that only means the *newer* version dropped it — this step is
                  // still pinned to one that wants it, so nothing is wrong yet. It is reported
                  // when the user compares versions to update, and dropped as part of that. The
                  // warning triangle is reserved for something actually broken now: a missing
                  // required parameter, a wrong type, or a method that no longer exists.

                  // A **kwargs method takes arguments this schema cannot list, so the ones this
                  // step carries are not orphans — they are the point. They get their own
                  // name/value editor below (where a name can be changed or a new one added)
                  // instead of a fixed field each, and are kept out of the orphan sweep so they
                  // are not rendered twice.
                  const acceptsKwargs = !isFlowBlock && !!block.schema?.accepts_kwargs;
                  const schemaParamNames = new Set(Object.keys(effectiveSchema || {}));
                  const extraArgs: Record<string, any> = {};
                  if (acceptsKwargs && block.params) {
                    for (const [k, v] of Object.entries(block.params)) {
                      if (!schemaParamNames.has(k) && !k.startsWith('_')) extraArgs[k] = v;
                    }
                  }

                  // Any argument the step carries that the resolved schema doesn't mention gets a
                  // field too. Hiding it is what let `test: 1` sit on a block invisibly, still
                  // being substituted into the run with no way to see or clear it.
                  if (effectiveSchema && block.params) {
                    const orphaned = Object.keys(block.params).filter(
                      k => effectiveSchema[k] === undefined && !(k in extraArgs));
                    if (orphaned.length) {
                      effectiveSchema = { ...effectiveSchema };
                      orphaned.forEach(k => { effectiveSchema[k] = { type: 'unknown', required: false, orphaned: true }; });
                    }
                  }

                  if (!effectiveSchema && block.params && Object.keys(block.params).length > 0) {
                      effectiveSchema = {};
                      for (const key of Object.keys(block.params)) {
                          effectiveSchema[key] = { type: "unknown", required: false };
                      }
                  } else if (!effectiveSchema) {
                      effectiveSchema = {};
                  }

                  const allParams = Object.keys(effectiveSchema);
                  const visibleParams = isFlowBlock
                    ? allParams.filter(p => p !== 'condition' && p !== 'duration_seconds' && p !== 'prompt' && p !== 'variable_name' && p !== 'message')
                    : allParams;
                  const hasParams = visibleParams.length > 0;
                  // `configure(**settings)` lists no parameters and still has something to fill
                  // in, so expandability can't be read off the parameter count alone.
                  const hasBody = hasParams || acceptsKwargs;

                  // Everything this step's return value can be pointed at. A structured result
                  // (dataclass/Pydantic model, or anything nested) gets its own Outputs panel
                  // in the expanded body rather than a row of unlabeled boxes in the header.
                  const linkPaths = isLibraryBlock
                    ? ((block.schema as any)?.return_paths ?? statusData.instruments?.[LIBRARY_INSTRUMENT]?.[block.method]?.return_paths)
                    : undefined;
                  const returnLeaves: ReturnLeaf[] = (isFlowBlock || listId === 'prep' || listId === 'cleanup')
                    ? []
                    : isLibraryBlock ? (Array.isArray(linkPaths) ? linkPaths : []) : getReturnLeaves(block.schema);
                  // A linked workflow's output is saved under its own name unless renamed here, so an
                  // empty field means "the same name", shown as the placeholder.
                  const shownVar = (leaf: ReturnLeaf, leaves: ReturnLeaf[]) => isLibraryBlock
                    ? (block.returnBindings?.find(b => b.path === leaf.path)?.var || '')
                    : getBoundVar(block, leaf, leaves);
                  const savedAs = (leaf: ReturnLeaf, leaves: ReturnLeaf[]) => isLibraryBlock
                    ? (shownVar(leaf, leaves).trim() || leaf.path)
                    : getBoundVar(block, leaf, leaves);
                  const changeSave = (leaves: ReturnLeaf[], path: string, value: string) => isLibraryBlock
                    ? handleLinkOutputChange(block.id, leaves, path, value, listId)
                    : handleReturnBindingChange(block.id, leaves, path, value, listId);
                  const usesOutputPanel = returnLeaves.length > 2 || returnLeaves.some(l => l.path.includes('.'));
                  
                  const checkRequiredParams = (schemaObj: any, prefix: string = '') => {
                      for (const p of Object.keys(schemaObj)) {
                          const pData = schemaObj[p];
                          const fullKey = prefix ? `${prefix}.${p}` : p;

                          if (pData?.is_object && pData?.fields) {
                              // An optional object left out is the driver's default; its fields are
                              // asked for only once it has been added (objectArgs.ts).
                              const objVal = fullKey.split('.').reduce((acc: any, part: string) => acc && acc[part] !== undefined ? acc[part] : undefined, block.params);
                              if (!isOptionalObject(pData) || objectGiven(objVal)) {
                                  checkRequiredParams(pData.fields, fullKey);
                              }
                              continue;
                          }

                          const val = fullKey.split('.').reduce((acc: any, part: string) => acc && acc[part] !== undefined ? acc[part] : undefined, block.params);
                          // A '#' with no name refers to nothing: the run fails on it, and Configure
                          // cannot offer a column for it. Said here, on the step, where it is fixed.
                          if (typeof val === 'string' && val.trim() === '#') {
                              blockWarnings.push(`'${fullKey}' is a # with no variable name after it`);
                              continue;
                          }
                          const isDynamicRef = typeof val === 'string' && val.startsWith('#');
                          // `<None>` (the ∅ button) is a value, the driver gets None, whatever the type.
                          if (blankChoiceOf(val)) continue;

                          // A dict: text that is not one, and keys or values its type cannot take.
                          if (pData?.is_mapping) {
                              dictProblems(val, pData).forEach(p => blockWarnings.push(`'${fullKey}': ${p}`));
                          }

                          // Blank means the default where there is one (None for an Optional, which
                          // the schema marks not required), '' for a text argument (T9); anything
                          // else left blank is missing.
                          if (pData?.required && !isDynamicRef && !isTextType(pData)) {
                              if ((val === undefined || val === '') && (pData.default === undefined || pData.default === '')) {
                                  blockWarnings.push(`Missing required parameter: '${fullKey}'`);
                                  continue;
                              }
                          }

                          // A param typed int/float has to be a '#variable' or an actual number —
                          // anything else would only fail once the run tries to cast it, so flag
                          // it here instead of letting that happen mid-run.
                          if (isNumericType(pData) && !isDynamicRef && val !== undefined && val !== '' && isNaN(Number(val))) {
                              blockWarnings.push(`Parameter '${fullKey}' expects a number (or '#variable'), got '${val}'`);
                              continue;
                          }

                          // A dict or a list typed as text the edge could not read, or holding a key,
                          // value or item of the wrong type (paramTypes.ts).
                          // A dict said its own above, entry by entry.
                          const containerIssue = isDynamicRef || pData?.is_mapping ? null : containerProblem(pData, val);
                          if (containerIssue) {
                              blockWarnings.push(`'${fullKey}' ${containerIssue}`);
                              continue;
                          }

                          // A value outside an Enum's or a Literal's choices, or a bool that is not
                          // True or False: the edge refuses the run for it, so it is said here, judged
                          // as the edge's cast judges it (paramTypes.ts). A bool's options are not
                          // matched as text: the `true` this editor stores was "not one of its choices".
                          const choiceIssue = isDynamicRef ? null : choiceProblem(pData, val);
                          if (choiceIssue) {
                              blockWarnings.push(`'${fullKey}' = ${compactValue(val)} ${choiceIssue}`);
                              continue;
                          }

                          // A value the deck's safety guard will refuse (safety.ts): the edge would
                          // reject the run, so it is said here, on the step that holds the value. An
                          // unset field is judged at the default the driver would use.
                          const guarded = val !== undefined && val !== '' ? val : pData?.default;
                          const refused = isFlowBlock ? null : guardProblem(
                              fieldGuard(statusData?.safety, block.instrument, block.method, fullKey), guarded, statusData?.safety);
                          if (refused) {
                              blockWarnings.push(`'${fullKey}' = ${compactValue(guarded)} ${refused} (safety guard)`);
                          }

                          // Wells that are not on the worktable (`plate[A13]`, a plate that is not
                          // there; labware.ts). The edge refuses the run for it; said here, on the step.
                          if (pData?.wells && !isFlowBlock) {
                              const offPlate = referencesProblem(guarded, wellChoices(statusData?.safety, block.instrument, pData.wells.labware));
                              if (offPlate) blockWarnings.push(`'${fullKey}': ${offPlate}`);
                          }
                      }
                  };
                  checkRequiredParams(effectiveSchema);

                  if (isSetVariableBlock) {
                      const name = String(block.params?.variable_name ?? '').trim();
                      if (name && !/^[A-Za-z_]\w*$/.test(name)) {
                          blockWarnings.push(`'${name}' cannot be a variable name: use letters, digits and _, not starting with a digit`);
                      }
                      const value = block.params?.value;
                      const asText = String(block.params?.type || 'auto') === 'str';
                      if (!asText && typeof value === 'string' && value.trim().startsWith('#') && !wholeReference(value)) {
                          blockWarnings.push(`In a calculation, write variables by name (${withoutReferenceMarks(value).trim()}), not with #`);
                      }
                      // A lone #name is an input like any step's (a column, the optimizer); an
                      // expression can only read what an earlier step has saved by then.
                      const unknown = wholeReference(value) ? [] : setVariableReads(block.params).filter(n => !availableVars.includes(n));
                      if (unknown.length) {
                          blockWarnings.push(`Reads ${unknown.map(n => `'${n}'`).join(', ')}, which no earlier step saves. Set ${unknown.length > 1 ? 'them' : 'it'} in an earlier step, or use #name alone to take a value from the table`);
                      }
                  }

                  // A step that is switched off is not part of the workflow, so nothing about it is
                  // checked: an empty field on it holds no run back.
                  if (isOff) blockWarnings.length = 0;

                  if (blockWarnings.length > 0) {
                      borderClass = `border-amber-400 dark:border-amber-500/50 shadow-[0_0_0_1px_rgba(251,191,36,0.5)] ${blockDepth > 0 ? 'border-l-4 ' + nestColor : ''}`;
                  }
                  // One colour family per kind of built-in step, shared with the toolbox and with
                  // Cloud (Toolbox.tsx logicStepLook). None of them is purple: that is "once per batch".
                  const flowLook = logicStepLook(String(block.method || ''));
                  const flowInputClass = flowLook.input;

                  let bgClass = 'bg-white dark:bg-[#1a1a1a]';
                  if (isFlowBlock) bgClass = flowLook.card;
                  else if (blockDepth > 0) bgClass = `bg-white dark:bg-black/40 ${nestBg}`;

                  const indent = blockDepth > 0 ? { marginLeft: `${blockDepth * 20}px` } : {};

                  // The instrument tag and the method name: the first two things on the folded
                  // row, and all that is shown of a card while it is dragged.
                  const tagEl = isFlowBlock ? (
                    // A built-in step has no instrument, so its own name is the tag.
                    <span title={block.method === 'Sleep' ? 'Wait (Sleep)' : flowLook.label} className={`shrink-0 inline-flex items-center gap-1 h-6 px-1.5 rounded-md border text-[12px] font-semibold ${flowLook.pill}`}>
                      <flowLook.icon className="w-3.5 h-3.5 shrink-0" />
                      {flowLook.label}
                    </span>
                  ) : (
                    <span title={block.instrument.replace(/_/g, ' ')} className="shrink-0 max-w-[10rem] truncate inline-flex items-center h-6 px-1.5 rounded-md bg-gray-100 text-[12px] font-medium text-gray-600 capitalize dark:bg-white/10 dark:text-gray-300">
                      {isLibraryBlock ? 'Workflow' : block.instrument.replace(/_/g, ' ')}
                    </span>
                  );
                  const methodEl = isFlowBlock ? null : (
                    <span
                      title={isLibraryBlock ? block.method : block.method.replace(/_/g, ' ')}
                      className={`text-[13px] font-semibold text-gray-900 dark:text-gray-100 truncate max-w-full ${isLibraryBlock ? '' : 'capitalize'}`}
                    >
                      {isLibraryBlock ? block.method : block.method.replace(/_/g, ' ')}
                    </span>
                  );

                  return (
                    <React.Fragment key={block.id}>
                    <Draggable draggableId={block.id} index={row.dndIndex}>
                            {(provided, snapshot) => (
                              <div
                                ref={provided.innerRef}
                                {...provided.draggableProps}
                                style={{
                                  ...provided.draggableProps.style,
                                  ...indent,
                                  // Indented under the group header. Without this an expanded copy
                                  // is indistinguishable from the workflow's own steps, which is
                                  // the whole thing a group is meant to make obvious. Added to any
                                  // flow-control indent rather than replacing it.
                                  ...(inExpandedGroup
                                    ? { marginLeft: `${(parseInt(String(indent.marginLeft || '0'), 10) || 0) + 10}px` }
                                    : {}),
                                  // Dragged, the card keeps its box (the drag library measured it)
                                  // but paints nothing; the chip below is what moves with the cursor.
                                  ...(snapshot.isDragging ? { visibility: 'hidden' as const } : {}),
                                  // The card's CSS transition leaves out transform (issue 75): the drag
                                  // library moves cards with transforms, and a transition on them
                                  // slid every card back from its old offset after the drop, so the
                                  // list overlapped for a moment before showing where the step went.
                                }}
                                data-step-key={`${listId}:${block.id}`}
                                onPointerDownCapture={(e) => { grabX.current = e.clientX - e.currentTarget.getBoundingClientRect().left; }}
                                className={`
                                  relative ${bgClass} rounded-lg shadow-sm border
                                  transition-[color,background-color,border-color,box-shadow] duration-200 group
                                  ${snapshot.isDragging ? 'z-50' :
                                    // A disabled step is dimmed by a translucent veil drawn over its
                                    // content (::after, under the ⋯ menu's z-30), not by opacity on
                                    // the card: opacity makes the card a stacking context of its own,
                                    // which painted that menu under the cards below it and, lifted
                                    // above them, at half strength. Clicks pass through the veil.
                                    isOff ? "border-gray-200 dark:border-gray-800 after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:bg-white/60 after:content-[''] dark:after:bg-[#1a1a1a]/60" :
                                    'border-gray-200 dark:border-white/10 hover:border-gray-300 dark:hover:border-white/20'
                                  }
                                  ${inExpandedGroup ? 'border-l-2 border-l-gray-300 dark:border-l-white/20 rounded-l-none' : ''}
                                  ${isSelected(listId, block.id) ? 'ring-2 ring-accent' : ''}
                                `}
                              >
                                  {/* While dragged: the instrument and the method only, centred on
                                      the point that was grabbed. The arguments are back the moment
                                      it lands, and a full-width card hanging off the cursor covered
                                      the very list it was being dropped into. */}
                                  {snapshot.isDragging && (
                                    <div
                                      style={{ visibility: 'visible', position: 'absolute', left: grabX.current, top: 0, transform: 'translateX(-50%)' }}
                                      className="inline-flex items-center gap-2 h-9 px-2.5 rounded-lg border border-accent bg-white dark:bg-[#1a1a1a] shadow-xl whitespace-nowrap"
                                    >
                                      {tagEl}{methodEl}
                                    </div>
                                  )}
                                  {/* The handle wraps the provenance strip *and* the top row, so
                                      every card is dragged by its top bar regardless of whether it
                                      carries a strip. With the handle on the top row alone, a
                                      linked card could only be grabbed below its banner, which is
                                      not where anyone aims. Interactive children (the strip's
                                      buttons, the return-var inputs) still block a drag from
                                      starting on them, which is what keeps them clickable. */}
                                  <div {...provided.dragHandleProps} className="cursor-grab active:cursor-grabbing">
                                  {/* Reuse provenance. A link says so loudly, because editing the
                                      workflow it points at will change this step too; a copy just
                                      records where its steps came from. Either way the user can see
                                      which of the two they have — that ambiguity was the whole
                                      problem. */}
                                  {(() => {
                                    // Links only. A copied group carries its provenance on the
                                    // group header row instead, so it is stated once for the whole
                                    // group rather than repeated on every step.
                                    const source = block.ref?.name || (block.ref ? block.method : null);
                                    if (!source) return null;

                                    const pinned = block.ref?.version;
                                    const latest = workflowVersions?.[source];
                                    const tracksLatest = block.ref?.mode === 'latest';
                                    const isStale = !!(latest && pinned && latest > pinned);

                                    return (
                                      <div className="flex items-center gap-2 flex-wrap px-3 py-1 text-[10px] border-b bg-emerald-50/70 dark:bg-emerald-900/20 border-emerald-200/70 dark:border-emerald-800/40 text-emerald-700 dark:text-emerald-400">
                                        <Link2 className="w-3 h-3 shrink-0" />
                                        <span className="font-semibold truncate">
                                          Linked to {source}
                                          {tracksLatest ? ' · tracks latest' : pinned ? ` · v${pinned}` : ''}
                                        </span>
                                        {isStale && !tracksLatest && (
                                          <button
                                            type="button"
                                            onClick={(e) => { e.stopPropagation(); relinkToLatest(block.id, listId); }}
                                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-bold shrink-0 bg-amber-50 border-amber-300 text-amber-700 hover:bg-amber-100 dark:bg-amber-500/20 dark:border-amber-700/40 dark:text-amber-300"
                                          >
                                            <AlertTriangle className="w-2.5 h-2.5" />
                                            v{latest} available — update
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          onClick={(e) => { e.stopPropagation(); openPeek(block, listId); }}
                                          title="Show the steps this link stands for, beside the canvas"
                                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-bold shrink-0 bg-white border-emerald-300 text-emerald-700 hover:bg-emerald-50 dark:bg-white/5 dark:border-emerald-700/40 dark:text-emerald-300"
                                        >
                                          <PanelRightOpen className="w-2.5 h-2.5" /> View steps
                                        </button>
                                        <button
                                          type="button"
                                          onClick={(e) => { e.stopPropagation(); detachBlock(index, listId); }}
                                          title="Inline these steps here so they can be edited. The copy stops tracking the saved workflow."
                                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-bold shrink-0 bg-white border-emerald-300 text-emerald-700 hover:bg-emerald-50 dark:bg-white/5 dark:border-emerald-700/40 dark:text-emerald-300"
                                        >
                                          <Scissors className="w-2.5 h-2.5" /> Detach
                                        </button>
                                      </div>
                                    );
                                  })()}

                                  {/* One line that reads like the call it makes: the instrument, the
                                      method and, folded, its arguments as name=value with what it
                                      saves after an arrow. Compact means no dead space, not small
                                      type: the tag is as wide as its text, the arguments fill the
                                      line, and the controls take only what their icons need.
                                      Folding a card used to hide its arguments entirely, so a step
                                      still needing configuration looked finished; any argument
                                      opens the card on that field. */}
                                  {(() => {
                                    const valueAt = (path: string) => path.split('.').reduce((acc: any, part: string) => (acc && acc[part] !== undefined ? acc[part] : undefined), block.params);
                                    // A dict reads as written in its field, `{kp: 1.5, ki: #ki}`; a list as JSON.
                                    const asValue = (v: object) => (Array.isArray(v) ? JSON.stringify(v) : compactValue(v));
                                    const shown = (v: any, pData?: any) => {
                                      if (typeof v === 'object' && v !== null) return asValue(v);
                                      // A dict or list typed as text reads as the value it is, not as a quoted string.
                                      if (typeof v === 'string' && containerKind(pData)) {
                                        const parsed = parseContainerText(v);
                                        if (parsed !== undefined) return asValue(parsed as object);
                                      }
                                      // A bool as its dropdown offers it, True / False, also when an
                                      // older workflow holds it as the text "true".
                                      const t = valueText(isBoolType(pData) ? asBool(v) ?? v : v);
                                      return t === '' || /\s/.test(t) ? `"${t}"` : t;
                                    };
                                    // `unit`: what the value is in (the Safety page's choice for the
                                    // field, or the driver's own declaration), shown after it.
                                    type Arg = { key: string; name: string; text: string; tone: 'set' | 'var' | 'default' | 'missing' | 'empty'; unit?: string; reused?: boolean };
                                    const args: Arg[] = [];
                                    // A `#name` an earlier step saves is its value, reused; any other is
                                    // filled in when the run is set up. Marked, since which one it is
                                    // decides what the Run page will ask for.
                                    const savedBefore = isExpanded ? [] : getVariablesBefore(listId, index);
                                    const add = (key: string, name: string, pData: any) => {
                                      let v = valueAt(key);
                                      // A dict saved as text (before the table, or imported) reads as one.
                                      if (pData?.is_mapping && typeof v === 'string') {
                                        const read = readDictValue(v);
                                        if (read.kind === 'dict') v = read.value;
                                      }
                                      const unit = isFlowBlock ? undefined
                                        : unitOf(fieldGuard(statusData?.safety, block.instrument, block.method, key), pData?.unit);
                                      if (typeof v === 'string' && v.trim() === '#') args.push({ key, name, text: '#?', tone: 'missing' });
                                      // The <None> marker: sent as None, on purpose (the ∅ button on the open card).
                                      else if (v === NONE_VALUE) args.push({ key, name, text: 'None', tone: 'set', unit });
                                      // null is how a step dropped before None defaults were left out holds one: shown as None, not "null".
                                      else if (v !== undefined && v !== '' && v !== null) args.push({ key, name, text: shown(v, pData), tone: typeof v === 'string' && v.startsWith('#') ? 'var' : 'set', unit, reused: typeof v === 'string' && savedBefore.includes(v.slice(1).trim()) && v.startsWith('#') });
                                      else if (pData?.default !== undefined && pData.default !== '' && pData.default !== null) args.push({ key, name, text: shown(pData.default, pData), tone: 'default', unit });
                                      // A blank text argument with no default is the empty string (T9), not a gap.
                                      else if (pData?.required && isTextType(pData)) args.push({ key, name, text: '""', tone: 'empty', unit });
                                      else args.push({ key, name, text: pData?.required ? '?' : 'None', tone: pData?.required ? 'missing' : 'empty' });
                                    };
                                    const walk = (schemaObj: any, prefix: string) => {
                                      for (const k of Object.keys(schemaObj || {})) {
                                        const pData = schemaObj[k];
                                        const key = prefix ? `${prefix}.${k}` : k;
                                        // An optional object not added reads as what it is: None.
                                        if (pData?.is_object && pData?.fields && isOptionalObject(pData) && !objectGiven(valueAt(key))) add(key, key, { default: null });
                                        else if (pData?.is_object && pData?.fields) walk(pData.fields, key);
                                        else add(key, key, pData);
                                      }
                                    };
                                    if (!isExpanded) {
                                      if (isUserInputBlock) {
                                        add('prompt', 'prompt', { required: true });
                                        // Nothing saved: a pause, with no value and so no type.
                                        if (String(block.params?.variable_name || '').trim()) add('input_type', 'type', { default: 'str' });
                                      } else if (!isFlowBlock) {
                                        walk(Object.fromEntries(visibleParams.map(p => [p, (effectiveSchema as any)[p]])), '');
                                        for (const [k, v] of Object.entries(extraArgs)) {
                                          args.push({ key: k, name: k, text: shown(v), tone: typeof v === 'string' && v.startsWith('#') ? 'var' : 'set' });
                                        }
                                      }
                                    }
                                    const toneClass: Record<Arg['tone'], string> = {
                                      set: 'text-gray-900 dark:text-gray-100',
                                      // A #variable is a value to be filled in later: a token on a grey chip, not a hue.
                                      var: 'rounded bg-gray-100 px-1 text-gray-900 dark:bg-white/10 dark:text-white',
                                      default: 'text-gray-400 dark:text-gray-500',
                                      missing: 'text-amber-600 dark:text-amber-400 font-semibold',
                                      empty: 'text-gray-300 dark:text-gray-600',
                                    };

                                    // What the step saves. Folded, a summary after an arrow; open, the
                                    // names are edited in place after the same arrow.
                                    const saves = (() => {
                                      if (isUserInputBlock) return { leaves: null as ReturnLeaf[] | null, names: [String(block.params?.variable_name || '')].filter(Boolean) };
                                      if (isFlowBlock || listId === 'prep' || listId === 'cleanup') return null;
                                      if (returnLeaves.length === 0 && !block.returnVar) return null;
                                      const leaves: ReturnLeaf[] = returnLeaves.length
                                        ? returnLeaves
                                        : String(block.returnVar || '').split(',').map((_, i) => ({ path: String(i), type: 'Any', numeric: false }));
                                      return { leaves, names: leaves.map(l => savedAs(l, leaves)).filter(Boolean) };
                                    })();
                                    // Anything to edit opens: arguments, outputs, or only the name a result is saved under.
                                    const canExpand = (!isFlowBlock && (hasBody || usesOutputPanel || !!saves)) || isUserInputBlock;
                                    const arrow = <ArrowRight className="w-3.5 h-3.5 shrink-0 text-gray-400 dark:text-gray-500" />;
                                    const saveInput = 'w-24 h-6 rounded-md border border-gray-200 bg-white px-1.5 font-mono text-[12px] text-gray-800 placeholder:text-gray-300 focus:outline-none focus:border-accent dark:border-white/10 dark:bg-white/5 dark:text-gray-100 dark:placeholder:text-gray-600';

                                    return (
                                      <div
                                        onClick={() => canExpand && toggleExpand(block.id, listId)}
                                        className={`px-2.5 py-1.5 flex items-center gap-2 ${canExpand ? 'hover:bg-gray-50/60 dark:hover:bg-white/[0.03] transition-colors' : ''}`}
                                      >
                                        {/* Only in select mode, so the cards stay uncluttered the rest
                                            of the time. A real checkbox, so drag-and-drop refuses to
                                            start on it and ticking one never becomes a drag. */}
                                        {selection.listId === listId && (
                                          <input
                                            type="checkbox"
                                            checked={isSelected(listId, block.id)}
                                            onChange={() => toggleSelect(listId, block.id)}
                                            onClick={(e) => e.stopPropagation()}
                                            title="Select this step"
                                            className="shrink-0 accent-accent cursor-pointer"
                                          />
                                        )}
                                        <div className="min-w-0 flex-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                                          {tagEl}
                                          {methodEl}
                                          {blockWarnings.length > 0 && (
                                            <span title={blockWarnings.join('\n')} className="inline-flex items-center cursor-help shrink-0">
                                              <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
                                            </span>
                                          )}

                                          {/* Folded: the arguments, as the call would be written. */}
                                          {args.map(a => (
                                            <button
                                              key={a.key}
                                              type="button"
                                              onClick={(e) => { e.stopPropagation(); editParam(block.id, listId, a.key); }}
                                              title={`${a.name} = ${a.text}${a.unit ? ` ${a.unit}` : ''}${a.tone === 'default' ? ' (default)' : a.tone === 'missing' ? ' (required, not set)' : a.reused ? ', saved by an earlier step' : a.tone === 'var' ? ', filled in when it runs' : ''}. Click to edit.`}
                                              className="inline-flex items-baseline min-w-0 max-w-full rounded px-0.5 -mx-0.5 font-mono text-[12px] hover:bg-gray-100 dark:hover:bg-white/10"
                                            >
                                              <span className="shrink-0 text-gray-500 dark:text-gray-400">{a.name}</span>
                                              <span className="shrink-0 text-gray-400 dark:text-gray-500">=</span>
                                              <span className={`truncate max-w-[14rem] ${toneClass[a.tone]}`}>
                                                {a.reused && <CornerLeftUp className="inline w-2.5 h-2.5 mr-0.5 text-gray-500 dark:text-gray-400" aria-label="from an earlier step" />}
                                                {a.text}
                                              </span>
                                              {a.unit && <span className="shrink-0 ml-0.5 text-gray-400 dark:text-gray-500">{a.unit}</span>}
                                            </button>
                                          ))}

                                          {/* Built-in steps keep their one or two fields inline, always. */}
                                          {isSetVariableBlock && (() => {
                                            const kind = String(block.params?.type || 'auto');
                                            const value = block.params?.value;
                                            const shownValue = value === undefined || value === null ? '' : String(value);
                                            const valueInvalid = emptyHashFields.has(hashFieldKey(listId, block.id, 'value'));
                                            const field = `h-6 border rounded-md px-1.5 font-mono text-[12px] focus:outline-none ${flowInputClass}`;
                                            return (
                                              <span className="inline-flex flex-wrap items-center gap-1 min-w-0" onClick={(e) => e.stopPropagation()}>
                                                <input
                                                  id={paramFieldId(listId, block.id, 'variable_name')}
                                                  autoComplete="off"
                                                  type="text"
                                                  value={block.params?.variable_name ?? ''}
                                                  placeholder="name"
                                                  title="The variable to set. Later steps read it as #name, and an If or another calculation by its name alone."
                                                  onChange={(e) => handleParamChange(block.id, 'variable_name', e.target.value, 'str', listId)}
                                                  className={`w-24 max-w-full ${field}`}
                                                />
                                                <span className="font-mono text-[12px] text-gray-400 dark:text-gray-500">=</span>
                                                <SuggestInput
                                                  id={paramFieldId(listId, block.id, 'value')}
                                                  type="text"
                                                  suggestions={kind === 'str' ? [] : availableVars}
                                                  mode="word"
                                                  value={shownValue}
                                                  placeholder={kind === 'str' ? 'text, #name fills in' : '1, 2.5, "text", a * 2'}
                                                  title={valueInvalid ? "Add a variable name after '#'" : kind === 'str'
                                                    ? 'Text, kept as written; #name inside it is filled in with that variable.'
                                                    : 'A number, True/False, "text", or a calculation using earlier variables by name, e.g. a * 2 + 1 or round(mass / 3, 2). #name alone takes a value from the table or the optimizer.'}
                                                  onChange={(e) => {
                                                    handleParamChange(block.id, 'value', e.target.value, 'str', listId);
                                                    clearHashWarning(listId, block.id, 'value');
                                                  }}
                                                  onBlur={(e) => {
                                                    // An expression names variables without '#': a value starting with '#'
                                                    // is a reference everywhere else (withoutReferenceMarks).
                                                    const typed = e.target.value;
                                                    const tidy = kind === 'str' ? typed : withoutReferenceMarks(typed);
                                                    if (tidy !== typed) handleParamChange(block.id, 'value', tidy, 'str', listId);
                                                    handleHashBlur(listId, block.id, 'value', tidy);
                                                  }}
                                                  className={`w-48 max-w-full ${field} ${valueInvalid ? '!border-red-400 dark:!border-red-500' : ''}`}
                                                />
                                                <select
                                                  id={paramFieldId(listId, block.id, 'type')}
                                                  value={SET_VARIABLE_TYPES.includes(kind) ? kind : 'auto'}
                                                  onChange={(e) => handleParamChange(block.id, 'type', e.target.value, 'str', listId)}
                                                  title={'auto keeps the value as it is (1 a whole number, 2.5 a decimal, "a" text); str, int, float and bool convert it. With str the value is text, written without quotes.'}
                                                  className={`${field} px-1`}
                                                >
                                                  {SET_VARIABLE_TYPES.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                                                </select>
                                              </span>
                                            );
                                          })()}
                                          {isFlowBlock && !isUserInputBlock && !isSetVariableBlock && block.schema?.parameters && Object.keys(block.schema.parameters).map(paramKey => {
                                            const pData = block.schema!.parameters[paramKey];
                                            const val = block.params[paramKey];
                                            const actualVal = val !== undefined ? val : (pData.default !== undefined && pData.default !== null ? String(pData.default) : '');
                                            const hashInvalid = emptyHashFields.has(hashFieldKey(listId, block.id, paramKey));
                                            return (
                                              <div key={paramKey} className="relative flex items-center min-w-0">
                                                <SuggestInput
                                                  id={paramFieldId(listId, block.id, paramKey)}
                                                  type="text"
                                                  // Conditions are evaluated against the run's variables directly, so they take
                                                  // the bare name (e.g. `temperature > 40`), not the '#name' parameter form. A
                                                  // note or a prompt is free text: nothing to suggest.
                                                  suggestions={pData.options ? pData.options.map((o: any) => String(o)) : paramKey === 'condition' ? availableVars : []}
                                                  mode={paramKey === 'condition' ? 'word' : 'value'}
                                                  value={actualVal}
                                                  placeholder={paramKey === 'duration_seconds' ? 'seconds' : paramKey.replace(/_/g, ' ')}
                                                  title={hashInvalid ? "Add a variable name after '#'" : undefined}
                                                  onChange={(e) => {
                                                    handleParamChange(block.id, paramKey, e.target.value, pData.type || '', listId);
                                                    clearHashWarning(listId, block.id, paramKey);
                                                  }}
                                                  onBlur={(e) => {
                                                    if (e.target.value === '' && pData.default !== undefined && pData.default !== null) {
                                                      handleParamChange(block.id, paramKey, String(pData.default), pData.type || '', listId);
                                                    }
                                                    handleHashBlur(listId, block.id, paramKey, e.target.value);
                                                  }}
                                                  onClick={(e) => e.stopPropagation()}
                                                  className={`${(paramKey === 'prompt' || paramKey === 'message') ? 'w-64' : paramKey === 'condition' ? 'w-48' : 'w-24'} max-w-full h-6 border rounded-md px-1.5 font-mono text-[12px] focus:outline-none ${hashInvalid ? 'border-red-400 dark:border-red-500 focus:border-red-500' : flowInputClass}`}
                                                />
                                                {paramKey === 'duration_seconds' && <span className="ml-1 text-[12px] text-gray-400">s</span>}
                                              </div>
                                            );
                                          })}

                                          {/* What it saves. Folded: a summary that opens the card on it. */}
                                          {saves && !isExpanded && saves.names.length > 0 && (
                                            <button
                                              type="button"
                                              onClick={(e) => { e.stopPropagation(); editParam(block.id, listId, isUserInputBlock ? 'variable_name' : `return-${saves.leaves?.[0]?.path ?? '0'}`); }}
                                              title={`Saves the result as ${saves.names.join(', ')}. Click to edit.`}
                                              className="inline-flex items-center gap-1 rounded px-0.5 -mx-0.5 font-mono text-[12px] text-gray-900 dark:text-white hover:bg-gray-100 dark:text-white dark:hover:bg-white/10"
                                            >
                                              {arrow}
                                              {saves.names.join(', ')}
                                            </button>
                                          )}
                                          {/* Open: edited in place after the same arrow. A structured
                                              return lists its fields in the Outputs panel below instead. */}
                                          {saves && isExpanded && (
                                            <span className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                                              {arrow}
                                              {isUserInputBlock ? (
                                                <input
                                                  id={paramFieldId(listId, block.id, 'variable_name')}
                                                  autoComplete="off"
                                                  type="text"
                                                  value={block.params?.variable_name ?? ''}
                                                  placeholder="optional"
                                                  title="Optional. The answer is stored under this name, for later steps to use as #name. Leave empty to only pause until someone continues."
                                                  onChange={(e) => handleParamChange(block.id, 'variable_name', e.target.value, 'str', listId)}
                                                  className={`w-24 h-6 rounded-md border px-1.5 font-mono text-[12px] focus:outline-none ${flowInputClass}`}
                                                />
                                              ) : usesOutputPanel ? (
                                                <span className="font-mono text-[12px] text-gray-900 dark:text-white" title="Name the fields to keep in Outputs below">
                                                  {saves.names.length ? saves.names.join(', ') : `${returnLeaves.length} outputs`}
                                                </span>
                                              ) : (
                                                saves.leaves!.map((leaf, i) => (
                                                  <span key={leaf.path || i} className="inline-flex items-center gap-1">
                                                    {saves.leaves!.length > 1 && <span className="font-mono text-[11px] text-gray-400">{leaf.path}:</span>}
                                                    <input
                                                      id={paramFieldId(listId, block.id, `return-${leaf.path}`)}
                                                      autoComplete="off"
                                                      type="text"
                                                      value={shownVar(leaf, saves.leaves!)}
                                                      placeholder={isLibraryBlock ? leaf.path : `var_${i + 1}`}
                                                      title={isLibraryBlock ? `Saved as ${leaf.path}, its name in the workflow. Type to save it under another name.` : 'Save the result under this name, for later steps to use as #name'}
                                                      onChange={(e) => changeSave(saves.leaves!, leaf.path, e.target.value)}
                                                      className={saveInput}
                                                    />
                                                  </span>
                                                ))
                                              )}
                                            </span>
                                          )}
                                        </div>

                                        {/* Controls: only as wide as their icons. Once-per-batch is the
                                            exception worth a word, and it is purple wherever it shows. */}
                                        <div className="flex items-center gap-0.5 shrink-0 self-start">
                                          {(!isFlowBlock || isUserInputBlock || isSetVariableBlock) && listId === 'canvas' && (
                                            <button
                                              type="button"
                                              onClick={(e) => { e.stopPropagation(); toggleBatchAction(block.id, listId); }}
                                              title={block.isBatchAction ? "Once per batch: runs once for each batch group (set the group size on the Configure page), not once per row. Click to run it for every sample again." : "Runs for every sample (once per spreadsheet row). Click to run it once per batch instead."}
                                              className={`inline-flex items-center gap-1 h-6 rounded-md text-[12px] font-semibold transition-colors ${
                                                block.isBatchAction
                                                  ? 'px-1.5 bg-purple-50 text-purple-700 ring-1 ring-inset ring-purple-200 dark:bg-purple-500/15 dark:text-purple-300 dark:ring-purple-500/30'
                                                  : 'w-6 justify-center text-gray-400 hover:text-gray-700 hover:bg-gray-100 dark:hover:text-gray-200 dark:hover:bg-white/10'
                                              }`}
                                            >
                                              <Layers className="w-3.5 h-3.5 shrink-0" />
                                              {block.isBatchAction && 'Batch'}
                                            </button>
                                          )}
                                          {/* The rarer actions sit behind one mark, shown on hover or focus. A
                                              disabled step keeps its eye-off mark in the row, since that state
                                              must stay visible. */}
                                          <div className="relative group/more">
                                            <button
                                              type="button"
                                              onClick={(e) => e.stopPropagation()}
                                              title="More: disable or duplicate this step"
                                              className={`w-6 h-6 inline-flex items-center justify-center rounded-md hover:bg-gray-100 dark:hover:bg-white/10 transition-colors ${isOff ? 'text-amber-500' : 'text-gray-400 hover:text-gray-600 dark:hover:text-gray-300'}`}
                                            >
                                              {isOff ? <EyeOff className="w-4 h-4" /> : <MoreHorizontal className="w-4 h-4" />}
                                            </button>
                                            <div className="absolute right-0 top-full mt-1 w-44 py-1 bg-white dark:bg-[#1a1a1a] border border-gray-200 dark:border-white/10 rounded-lg shadow-lg opacity-0 invisible group-hover/more:opacity-100 group-hover/more:visible group-focus-within/more:opacity-100 group-focus-within/more:visible transition-all z-30 text-left">
                                              <button
                                                type="button"
                                                onClick={(e) => { e.stopPropagation(); toggleHideBlock(block.id, listId); leaveMenu(e); }}
                                                className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5"
                                              >
                                                {isOff ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                                                {isOff ? 'Enable step' : 'Disable step'}
                                              </button>
                                              {!isClosingFlowBlock && (
                                                <button
                                                  type="button"
                                                  onClick={(e) => { e.stopPropagation(); duplicateBlock(index, listId); leaveMenu(e); }}
                                                  className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5"
                                                >
                                                  <Copy className="w-3.5 h-3.5" />
                                                  {isFlowBlock ? 'Duplicate block' : 'Duplicate step'}
                                                </button>
                                              )}
                                            </div>
                                          </div>
                                          <button
                                            type="button"
                                            onClick={(e) => { e.stopPropagation(); removeBlock(index, listId); }}
                                            title="Delete this step"
                                            className="w-6 h-6 inline-flex items-center justify-center rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50 dark:hover:text-red-300 dark:hover:bg-red-900/30 transition-colors"
                                          >
                                            <Trash2 className="w-4 h-4" />
                                          </button>
                                        </div>
                                      </div>
                                    );
                                  })()}
                                  </div>

                                  {/* What is wrong with this step is not something to click for.
                                      These used to live inside the expandable body, and a block is
                                      only expandable when it has parameters — so on a method that
                                      takes none ("Method 'x.y' no longer exists" being the case
                                      that matters most) the message had nowhere to appear at all,
                                      leaving a warning triangle whose explanation existed only in
                                      a hover tooltip. */}
                                  {(!isFlowBlock || isSetVariableBlock) && blockWarnings.length > 0 && (
                                    <div className="px-2.5 pb-2 pt-0">
                                      <div className="bg-amber-50/50 dark:bg-amber-900/10 border border-amber-200/50 dark:border-amber-500/20 rounded text-amber-700 dark:text-amber-400 text-[10px] px-2 py-1.5 font-medium">
                                          <ul className="list-disc pl-4 space-y-0.5">
                                              {blockWarnings.map((w, idx) => <li key={idx}>{w}</li>)}
                                          </ul>
                                      </div>
                                    </div>
                                  )}

                                  {isExpanded && isUserInputBlock && (() => {
                                    const typeOptions: string[] = block.schema?.parameters?.input_type?.options?.map(String)
                                      || ['str', 'int', 'float', 'bool'];
                                    const currentType = String(block.params?.input_type || 'str');
                                    const asks = !!String(block.params?.variable_name || '').trim();
                                    return (
                                      // name = value, like a method's arguments (see renderParam below).
                                      <div className="px-2.5 pb-2 flex flex-wrap gap-x-4 gap-y-1.5 items-center font-mono text-[12px]">
                                        <span className="inline-flex items-center gap-1 min-w-0">
                                          <label htmlFor={paramFieldId(listId, block.id, 'prompt')} className="text-gray-600 dark:text-gray-300">prompt</label>
                                          <span className="text-gray-400 dark:text-gray-500">=</span>
                                          <input
                                            id={paramFieldId(listId, block.id, 'prompt')}
                                            autoComplete="off"
                                            type="text"
                                            value={block.params?.prompt ?? ''}
                                            placeholder="What to ask"
                                            onChange={(e) => handleParamChange(block.id, 'prompt', e.target.value, 'str', listId)}
                                            className={`w-64 max-w-full h-6 rounded-md border px-1.5 font-mono text-[12px] focus:outline-none ${flowInputClass}`}
                                          />
                                        </span>
                                        {asks ? <span className="inline-flex items-center gap-1">
                                          <label htmlFor={paramFieldId(listId, block.id, 'input_type')} className="text-gray-600 dark:text-gray-300">type</label>
                                          <span className="text-gray-400 dark:text-gray-500">=</span>
                                          {/* A select, not a datalist: the choices are fixed, and a datalist filters them by
                                              whatever is already typed -- with "str" chosen it offered only "str". */}
                                          <select
                                            id={paramFieldId(listId, block.id, 'input_type')}
                                            value={typeOptions.includes(currentType) ? currentType : 'str'}
                                            onChange={(e) => handleParamChange(block.id, 'input_type', e.target.value, 'str', listId)}
                                            className={`h-6 rounded-md border px-1 font-mono text-[12px] focus:outline-none ${flowInputClass}`}
                                          >
                                            {typeOptions.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                                          </select>
                                        </span> : (
                                          <span className="font-sans text-[11px] text-gray-400 dark:text-gray-500">Pauses until someone presses Continue. Name a variable after the arrow to ask for a value.</span>
                                        )}
                                      </div>
                                    );
                                  })()}

                                  {/* Bottom Row: Params */}
                                  {isExpanded && !isFlowBlock && (
                                    <div className="px-2.5 pb-2 flex flex-col gap-2">
                                      {(() => {
                                        if (!hasParams) return null;
                                        return (
                                        <div className="flex flex-wrap gap-x-4 gap-y-1.5 items-center">
                                          {visibleParams.map((param) => {
                                            const renderParam = (pData: any, paramKey: string, paramName: string, bId: string, lId: string, paramsObj: any): React.ReactNode => {
                                                if (pData.is_object && pData.fields) {
                                                    // An optional object stays None until added: its fields
                                                    // are not something to fill in unless it is wanted.
                                                    const optional = isOptionalObject(pData);
                                                    const objVal = paramKey.split('.').reduce((acc: any, part: string) => acc && acc[part] !== undefined ? acc[part] : undefined, paramsObj);
                                                    if (optional && !objectGiven(objVal)) {
                                                        const firstField = Object.keys(pData.fields)[0];
                                                        return (
                                                            <div key={paramKey} className="inline-flex items-center gap-1 font-mono text-[12px]">
                                                              <span className="whitespace-nowrap text-gray-600 dark:text-gray-300" title={pData.type || undefined}>{paramName}</span>
                                                              <span className="text-gray-400 dark:text-gray-500">=</span>
                                                              <span className="text-gray-300 dark:text-gray-600">None</span>
                                                              <button
                                                                id={paramFieldId(lId, bId, paramKey)}
                                                                type="button"
                                                                onClick={(e) => {
                                                                  e.stopPropagation();
                                                                  setObjectArgument(bId, lId, paramKey, pData);
                                                                  if (firstField) setTimeout(() => document.getElementById(paramFieldId(lId, bId, `${paramKey}.${firstField}`))?.focus(), 30);
                                                                }}
                                                                title={`Give ${paramName} a value${pData.type ? ` (${pData.type})` : ''}. Left as None, the driver's default applies.`}
                                                                className="inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md border border-dashed border-gray-300 px-1.5 font-sans text-[11px] text-gray-500 hover:border-accent hover:text-accent-fg dark:border-white/15 dark:text-gray-400 dark:hover:border-accent"
                                                              >
                                                                <Plus className="h-3 w-3" />
                                                                Add
                                                              </button>
                                                            </div>
                                                        );
                                                    }
                                                    return (
                                                        <div key={paramKey} className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-dashed border-gray-200 px-2 py-1 dark:border-white/10">
                                                            <span className="font-mono text-[12px] text-gray-500 dark:text-gray-400">{paramName}:</span>
                                                            <div className="contents">
                                                                {Object.keys(pData.fields).map(subKey =>
                                                                    renderParam(pData.fields[subKey], `${paramKey}.${subKey}`, subKey, bId, lId, paramsObj)
                                                                )}
                                                            </div>
                                                            {optional && (
                                                              <button
                                                                type="button"
                                                                onClick={(e) => { e.stopPropagation(); setObjectArgument(bId, lId, paramKey, null); }}
                                                                title={`Take ${paramName} out: back to None, the driver's default`}
                                                                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-white/10 dark:hover:text-gray-200"
                                                              >
                                                                <X className="h-3 w-3" />
                                                              </button>
                                                            )}
                                                        </div>
                                                    );
                                                }

                                                const displayType = (pData.type || '').replace(/<class '([^']+)'>/, '$1').replace('typing.', '');
                                                const val = paramKey.split('.').reduce((acc: any, part: string) => acc && acc[part] !== undefined ? acc[part] : undefined, paramsObj);
                                                // A dict is written as it reads, `{kp: 1.5, ki: #ki}`, a
                                                // `#name` per value that should vary (DictInput).
                                                if (pData.is_mapping) {
                                                    return (
                                                        <DictInput
                                                            key={paramKey}
                                                            id={paramFieldId(lId, bId, paramKey)}
                                                            info={pData}
                                                            quiet
                                                            value={val !== undefined ? val : pData.default}
                                                            suggestions={availableVars.map((v: string) => ({ value: `#${v}`, label: 'earlier step' }))}
                                                            onChange={(next) => handleParamChange(bId, paramKey, next, pData.type || '', lId)}
                                                            label={(
                                                                <>
                                                                  <label htmlFor={paramFieldId(lId, bId, paramKey)} className="whitespace-nowrap text-gray-600 dark:text-gray-300" title={displayType || undefined}>
                                                                    {paramName}
                                                                    {pData.required && <span className="text-red-500/80 ml-0.5">*</span>}
                                                                  </label>
                                                                  <span className="text-gray-400 dark:text-gray-500">=</span>
                                                                </>
                                                            )}
                                                        />
                                                    );
                                                }
                                                // A dict or list held as a value (a workflow an assistant wrote, an imported one) is edited as its JSON.
                                                const fieldText = (v: any) => (typeof v === 'object' && v !== null ? JSON.stringify(v) : v);
                                                const actualVal = val !== undefined ? fieldText(val) : (pData.default !== undefined && pData.default !== null ? String(fieldText(pData.default)) : '');
                                                const hashInvalid = emptyHashFields.has(hashFieldKey(lId, bId, paramKey));
                                                // The safety guard's limit on this field, if any: its
                                                // values are offered, and the shield says what it allows.
                                                const guard = fieldGuard(statusData?.safety, block.instrument, block.method, paramKey);
                                                const guardText = guardHint(guard, statusData?.safety);
                                                // What the value is in: chosen with the field's limit on the
                                                // Safety page, or declared by the driver. A label, after the box.
                                                const unit = unitOf(guard, pData.unit);
                                                // A wells argument names its plate and wells together,
                                                // `plate[A1:H1]`, picked on the worktable's plates (labware.ts).
                                                const plates = pData.wells ? wellChoices(statusData?.safety, block.instrument, pData.wells.labware) : [];
                                                const picked = pData.wells ? referenceCount(actualVal, plates) : null;
                                                const guardRefuses = !!guardProblem(guard, actualVal, statusData?.safety)
                                                  || (!!pData.wells && !!referencesProblem(actualVal, plates));

                                                // A bool is picked, True / False / None (BoolSelect), and kept as a JSON
                                                // true / false: typed, it read `true` beside suggestions offering `True`.
                                                // A `#name` keeps the text field; cleared, the dropdown comes back.
                                                if (isBoolType(pData) && !(typeof val === 'string' && val.trim().startsWith('#'))) {
                                                    return (
                                                        <div key={paramKey} className="inline-flex items-center gap-1 font-mono text-[12px]">
                                                          <label htmlFor={paramFieldId(lId, bId, paramKey)} className="whitespace-nowrap text-gray-600 dark:text-gray-300" title={displayType || undefined}>
                                                            {paramName}
                                                            {pData.required && <span className="text-red-500/80 ml-0.5">*</span>}
                                                          </label>
                                                          <span className="text-gray-400 dark:text-gray-500">=</span>
                                                          <BoolSelect
                                                            id={paramFieldId(lId, bId, paramKey)}
                                                            value={val}
                                                            defaultValue={'default' in pData ? pData.default : undefined}
                                                            required={!!pData.required}
                                                            title={guardText || undefined}
                                                            onChange={(next) => {
                                                              handleParamChange(bId, paramKey, next, pData.type || '', lId);
                                                              clearHashWarning(lId, bId, paramKey);
                                                            }}
                                                            onVariable={() => {
                                                              // As #auto names it: after the argument.
                                                              handleParamChange(bId, paramKey, `#${paramKey.split('.').pop()}`, pData.type || '', lId);
                                                              setTimeout(() => (document.getElementById(paramFieldId(lId, bId, paramKey)) as HTMLInputElement | null)?.select(), 30);
                                                            }}
                                                            className={`h-6 rounded-md border bg-white px-1 font-mono text-[12px] text-gray-900 focus:outline-none focus:border-accent dark:bg-white/5 dark:text-gray-100 ${guardRefuses ? 'border-red-400 dark:border-red-500/70' : 'border-gray-200 dark:border-white/10'}`}
                                                          />
                                                        </div>
                                                    );
                                                }

                                                return (
                                                    // name = value, as the call would be written (the folded card reads the same).
                                                    <div key={paramKey} className="inline-flex items-center gap-1 font-mono text-[12px]">
                                                      <label htmlFor={paramFieldId(lId, bId, paramKey)} className="whitespace-nowrap text-gray-600 dark:text-gray-300" title={[displayType, unit ? `in ${unit}` : ''].filter(Boolean).join(', ') || undefined}>
                                                        {paramName}
                                                        {pData.required && <span className="text-red-500/80 ml-0.5">*</span>}
                                                      </label>
                                                      <span className="text-gray-400 dark:text-gray-500">=</span>
                                                      <SuggestInput
                                                        id={paramFieldId(lId, bId, paramKey)}
                                                        type="text"
                                                        suggestions={[
                                                          // A choice is offered as a workflow stores it: an Enum member's name,
                                                          // a Literal option as written, with the value beside it when it differs.
                                                          ...(guard?.tray || guard?.allowed
                                                            ? guardSuggestions(guard, statusData?.safety)
                                                            : choiceSuggestions(pData)),
                                                          ...availableVars.map((v: string) => ({ value: `#${v}`, label: 'earlier step' })),
                                                        ]}
                                                        value={actualVal}
                                                        placeholder={pData.default === null ? 'None' : pData.default !== undefined ? String(fieldText(pData.default)) : containerKind(pData) ? containerExample(pData) : displayType}
                                                        onChange={(e) => {
                                                          handleParamChange(bId, paramKey, e.target.value, pData.type || '', lId);
                                                          clearHashWarning(lId, bId, paramKey);
                                                        }}
                                                        onBlur={(e) => {
                                                          if (e.target.value === '' && pData.default !== undefined && pData.default !== null) {
                                                            handleParamChange(bId, paramKey, String(pData.default), pData.type || '', lId);
                                                          }
                                                          handleHashBlur(lId, bId, paramKey, e.target.value);
                                                        }}
                                                        className={`${containerKind(pData) ? 'w-56' : 'w-28'} h-6 rounded-md border bg-white px-1.5 font-mono text-[12px] focus:outline-none focus:border-accent dark:bg-white/5 placeholder:text-gray-300 dark:placeholder:text-gray-600 ${typeof actualVal === 'string' && actualVal.startsWith('#') ? 'font-semibold text-gray-900 bg-gray-50 dark:text-white dark:bg-white/10' : 'text-gray-900 dark:text-gray-100'} ${hashInvalid || guardRefuses ? 'border-red-400 dark:border-red-500/70' : 'border-gray-200 dark:border-white/10'}`}
                                                      />
                                                      {/* The unit, after the value, as on the folded card. */}
                                                      {unit && <span className="shrink-0 text-gray-400 dark:text-gray-500" title={`Values are in ${unit}`}>{unit}</span>}
                                                      {/* None on purpose: writes the <None> marker (runConfig.ts), which the edge
                                                          sends as None whatever the type. Blank already means the default (or
                                                          None for an Optional), so this is only for a None over a default. */}
                                                      {!pData.wells && (
                                                        <button
                                                          type="button"
                                                          tabIndex={-1}
                                                          onMouseDown={(e) => e.preventDefault()}
                                                          onClick={(e) => {
                                                            e.stopPropagation();
                                                            handleParamChange(bId, paramKey, actualVal === NONE_VALUE ? '' : NONE_VALUE, pData.type || '', lId);
                                                            clearHashWarning(lId, bId, paramKey);
                                                          }}
                                                          title={actualVal === NONE_VALUE ? 'Sent as None. Click to type a value instead' : 'Send None for this argument'}
                                                          aria-label={actualVal === NONE_VALUE ? 'Type a value instead of None' : 'Send None'}
                                                          className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded font-sans text-[12px] leading-none ${actualVal === NONE_VALUE
                                                            ? 'bg-accent-soft text-accent-fg'
                                                            : 'text-gray-300 hover:bg-gray-100 hover:text-gray-600 dark:text-gray-600 dark:hover:bg-white/10 dark:hover:text-gray-300'}`}
                                                        >
                                                          ∅
                                                        </button>
                                                      )}
                                                      {pData.wells && (
                                                        <button
                                                          type="button"
                                                          disabled={!plates.length || (typeof actualVal === 'string' && actualVal.trim().startsWith('#'))}
                                                          title={plates.length ? 'Pick the plate and its wells' : 'Nothing on this worktable can be picked here'}
                                                          onClick={(e) => {
                                                            e.stopPropagation();
                                                            const { choice, positions } = referenceStart(actualVal, plates);
                                                            if (!choice) return;
                                                            setWellPick({ listId: lId, blockId: bId, paramKey, choices: plates, start: choice, title: `${block.method}: ${paramName}`, initial: positions });
                                                          }}
                                                          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-accent-tint bg-accent-soft px-1.5 font-sans text-[11px] font-semibold text-accent-fg hover:bg-accent hover:text-on-accent disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-transparent disabled:text-gray-300 dark:disabled:border-white/10 dark:disabled:text-gray-600"
                                                        >
                                                          <Grid3x3 className="h-3 w-3" />
                                                          {picked !== null ? `${picked} ${picked === 1 ? 'well' : 'wells'}` : 'Pick'}
                                                        </button>
                                                      )}
                                                      {guardText && (
                                                        <span title={`Safety guard: ${guardText}`} className="cursor-help shrink-0">
                                                          <ShieldCheck className={`w-3 h-3 ${guardRefuses ? 'text-red-500' : 'text-gray-400 dark:text-gray-500'}`} />
                                                        </span>
                                                      )}
                                                      {hashInvalid && (
                                                        <span title="Add a variable name after '#'" className="cursor-help shrink-0">
                                                          <AlertTriangle className="w-3 h-3 text-red-500" />
                                                        </span>
                                                      )}
                                                    </div>
                                                );
                                            };

                                            const pData = (effectiveSchema as any)?.[param] || {};
                                            return renderParam(pData, param, param, block.id, listId, block.params);
                                          })}
                                        </div>
                                        );
                                      })()}

                                      {acceptsKwargs && (
                                        <div className="p-2 border border-gray-200 dark:border-white/10 rounded-lg bg-white dark:bg-[#1a1a1a]">
                                          <ExtraArguments
                                            idPrefix={`extra-${listId}-${block.id}`}
                                            value={extraArgs}
                                            unknownSignature={!!block.schema?.signature_unavailable}
                                            // Names already used for this same method elsewhere in the
                                            // workflow: the second time an option is needed it is a pick
                                            // rather than a spelling the scientist has to remember.
                                            suggestions={kwargNamesUsedFor(block.instrument, block.method, schemaParamNames)}
                                            valueSuggestions={availableVars.map(v => ({ value: `#${v}`, label: 'variable from an earlier step' }))}
                                            onChange={(next) => updateBlock(listId, block.id, b => {
                                              const kept: Record<string, any> = {};
                                              for (const [k, v] of Object.entries(b.params || {})) {
                                                if (schemaParamNames.has(k) || k.startsWith('_')) kept[k] = v;
                                              }
                                              return { ...b, params: { ...kept, ...next } };
                                            })}
                                          />
                                        </div>
                                      )}

                                      {/* Outputs: one variable per field of a structured return.
                                          The whole point of naming fields individually is that a
                                          rich result object can't go into an optimizer as-is —
                                          only its numeric leaves can, and which ones matter is
                                          the user's call, not something we can guess. */}
                                      {usesOutputPanel && (
                                        <div className="p-2 border border-gray-200 dark:border-white/10 rounded-lg bg-white dark:bg-[#1a1a1a]">
                                          <div className="flex items-baseline gap-2 px-1 pb-1.5">
                                            <span className="text-[10px] text-gray-500 font-bold">Outputs</span>
                                            <span className="text-[10px] text-gray-400 dark:text-gray-500">
                                              returns <span className="font-mono">{block.schema?.return_type}</span> — name a field to keep it; leave the rest blank
                                            </span>
                                          </div>
                                          <div className="flex flex-wrap gap-x-2 gap-y-1.5">
                                            {returnLeaves.map(leaf => (
                                              <div
                                                key={leaf.path}
                                                className="flex items-center space-x-2 shrink-0 bg-white dark:bg-[#1a1a1a] border border-gray-200 dark:border-white/10 rounded-md px-2 py-1"
                                              >
                                                <label className="text-[10px] text-gray-500 dark:text-gray-400 font-mono flex items-center whitespace-nowrap">
                                                  <span>{leaf.path}</span>
                                                  {leaf.unit && <span className="ml-1 text-gray-400 dark:text-gray-500" title={`In ${leaf.unit}`}>{leaf.unit}</span>}
                                                  {leaf.numeric ? (
                                                    <span
                                                      title="A number — this one can be used as an optimization objective."
                                                      className="ml-1 px-1 rounded bg-gray-100 dark:bg-white/10 text-gray-900 dark:text-white dark:bg-white/10 dark:text-white text-[10px] font-semibold cursor-help"
                                                    >
                                                      {leaf.type}
                                                    </span>
                                                  ) : (
                                                    <span
                                                      title={`${leaf.type} — can be saved as a variable for later steps, but can't be an optimization objective.`}
                                                      className="ml-1 px-1 rounded bg-gray-100 text-gray-500 dark:bg-white/5 dark:text-gray-500 text-[10px] font-semibold cursor-help"
                                                    >
                                                      {leaf.type}
                                                    </span>
                                                  )}
                                                </label>
                                                <input
                                                  type="text"
                                                  value={shownVar(leaf, returnLeaves)}
                                                  placeholder={isLibraryBlock ? leaf.path : 'variable name'}
                                                  onClick={(e) => e.stopPropagation()}
                                                  onChange={(e) => changeSave(returnLeaves, leaf.path, e.target.value)}
                                                  className="w-28 bg-transparent border-l border-gray-200 dark:border-white/10 pl-2 text-gray-800 dark:text-gray-100 text-[11px] focus:outline-none placeholder:text-gray-300 dark:placeholder:text-gray-700"
                                                />
                                              </div>
                                            ))}
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  )}
                              </div>
                            )}
                          </Draggable>
                    </React.Fragment>
                  );
                })}</>)})()}
                  <div className="hidden">{provided.placeholder}</div>
                </div>
            )}
          </div>
        )}
      </Droppable>
    </div>
  );

  return (
    <DragDropContext
      onBeforeCapture={() => setAllPhasesMounted(true)}
      onDragStart={() => { setIsDragging(true); startTrackingPointer(); }}
      onDragEnd={onDragEnd}
    >
      {/* The header (the workflow's name and its actions) spans the editor, toolbox included, as
          on Cloud's Orchestrator: it is about the whole document, not the canvas column. */}
      <div className="flex-1 flex flex-col overflow-hidden min-w-0">
      {header}
      <div className="flex-1 flex overflow-hidden min-h-0">

        {/* Left Sidebar (Toolbox). The same palette as Cloud's Orchestrator (shared-ui Toolbox.tsx):
            Logic, this deck's saved workflows, then its instruments' methods, each entry one chip. */}
        <div className={`w-72 bg-white dark:bg-[#1a1a1a] flex-col border-r border-gray-200 dark:border-white/10 shrink-0 z-10 ${hideToolbox ? 'hidden' : 'flex'}`}>
          <div className="px-4 pt-4 pb-2 shrink-0 flex items-center gap-2">
             <div className="relative flex-1">
                <input
                  type="text"
                  placeholder="Search steps..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full h-8 bg-white dark:bg-white/5 border border-gray-200 dark:border-white/10 rounded-lg pl-8 pr-3 text-xs focus:outline-none focus:border-accent transition-colors"
                />
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
             </div>
             <AutoFillToggle on={autoFillVariables} onToggle={toggleAutoFillVariables} />
             {(() => {
               const names = Object.keys(instruments).filter(k => k !== LIBRARY_INSTRUMENT && !FLOW_CONTROL_INSTRUMENTS.includes(k));
               // Workflows starts folded when nothing is saved (see its header below).
               const workflowsFolded = foldedToolbox.workflows ?? Object.keys(instruments[LIBRARY_INSTRUMENT] || {}).length === 0;
               const allFolded = !!foldedToolbox.logic && workflowsFolded && names.every(n => !!foldedToolbox[`inst:${n}`]);
               return names.length > 1 ? <FoldAllToggle folded={allFolded} onToggle={() => foldAll(names, !allFolded)} what="group" /> : null;
             })()}
          </div>

          <div className="flex-1 overflow-y-auto p-4 pt-2">
            <Droppable droppableId="toolbox" isDropDisabled={true}>
              {(provided) => {
                // One running index for the whole palette: it is a single Droppable, and indexes
                // restarting per instrument made several entries claim the same position.
                let index = 0;
                const q = searchQuery.trim().toLowerCase();
                const hit = (...texts: string[]) => !q || texts.some(t => t.toLowerCase().includes(q));
                // While searching, every group is open: a match folded out of sight is no match.
                const isFolded = (key: string) => !q && !!foldedToolbox[key];
                const chip = (instrument: string, method: string, look: { icon: React.ComponentType<{ className?: string }>; accent: string; label: string }, title: string) => (
                  <Draggable key={`${instrument}::${method}`} draggableId={`${instrument}::${method}`} index={index++}>
                    {(p, snapshot) => (
                      <>
                        <ToolChip
                          ref={p.innerRef}
                          {...p.draggableProps}
                          {...p.dragHandleProps}
                          style={p.draggableProps.style}
                          icon={look.icon}
                          accent={look.accent}
                          label={look.label}
                          title={title}
                          dragging={snapshot.isDragging}
                        />
                        {/* Left in place while the chip is dragged out, so the list does not close up under the pointer. */}
                        {snapshot.isDragging && <ToolChip ghost icon={look.icon} accent={look.accent} label={look.label} />}
                      </>
                    )}
                  </Draggable>
                );

                const flowKey = FLOW_CONTROL_INSTRUMENTS.find(k => instruments[k]);
                const logicOrder = Object.keys(LOGIC_TOOLS);
                const logic = flowKey
                  ? Object.keys(instruments[flowKey])
                      .filter(m => hit(m, LOGIC_TOOLS[m]?.label || m, 'logic'))
                      .sort((a, b) => (logicOrder.indexOf(a) + 1 || 99) - (logicOrder.indexOf(b) + 1 || 99))
                  : [];

                const library: Record<string, any> = instruments[LIBRARY_INSTRUMENT] || {};
                // Never offer the open workflow to itself: `math` inside `math` is a cycle, which
                // save_workflow rejects, so listing it only leads somewhere invalid.
                const workflowNames = Object.keys(library)
                  .filter(name => !(currentWorkflowName && name === currentWorkflowName))
                  .filter(name => hit(name, 'workflow'));
                // A workflow the deck says no longer runs is folded away, as on Cloud: dragging it
                // only builds a step that will be refused, but it should be explainable, not gone.
                const runnable = workflowNames.filter(name => library[name]?.compatibility?.status !== 'broken');
                const broken = workflowNames.filter(name => library[name]?.compatibility?.status === 'broken');

                const instrumentNames = Object.keys(instruments)
                  .filter(k => k !== LIBRARY_INSTRUMENT && !FLOW_CONTROL_INSTRUMENTS.includes(k))
                  .sort((a, b) => a.localeCompare(b));
                const methodsOf = (inst: string) => Object.keys(instruments[inst] || {})
                  .filter(m => hit(inst, m, m.replace(/_/g, ' ')));
                const shownInstruments = instrumentNames.filter(inst => methodsOf(inst).length > 0);
                const methodTotal = instrumentNames.reduce((n, inst) => n + Object.keys(instruments[inst] || {}).length, 0);

                return (
                  <div ref={provided.innerRef} {...provided.droppableProps} className="space-y-4">
                    {logic.length > 0 && (
                      <div>
                        <ToolboxGroupHeader collapsed={isFolded('logic')} onToggle={() => toggleFold('logic')} title="Built-in steps: waits, prompts, branches and loops">
                          <ToolboxGroupTitle>Logic</ToolboxGroupTitle>
                        </ToolboxGroupHeader>
                        {!isFolded('logic') && (
                          <div className="space-y-1 mt-1">
                            {logic.map(m => chip(flowKey!, m,
                              LOGIC_TOOLS[m] || { icon: Settings2, accent: 'text-gray-400', label: m.replace(/_/g, ' ') },
                              instruments[flowKey!][m]?.description || m))}
                          </div>
                        )}
                      </div>
                    )}

                    {(LIBRARY_INSTRUMENT in instruments) && (!q || workflowNames.length > 0) && (() => {
                      // With nothing saved yet the group starts folded to one line: open, it is a
                      // copy/link switch and an empty note taking the room the instruments need.
                      const workflowsFolded = !q && (foldedToolbox.workflows ?? workflowNames.length === 0);
                      return (
                      <div>
                        <ToolboxGroupHeader collapsed={workflowsFolded} onToggle={() => setFoldedToolbox(prev => ({ ...prev, workflows: !workflowsFolded }))} title="Saved workflows, to reuse as one step">
                          <ToolboxGroupTitle>Workflows</ToolboxGroupTitle>
                          <span className="ml-auto text-[10px] text-gray-400 shrink-0">{runnable.length}</span>
                        </ToolboxGroupHeader>
                        {!workflowsFolded && (
                          <div className="space-y-1 mt-1">
                            {/* How a dragged workflow is brought in. Link is the default: reuse
                                should keep the saved workflow as one thing, so an edit to it
                                reaches everywhere. Copy is the deliberate choice to fork, with
                                the consequence spelled out rather than left implicit. */}
                            <div className="pb-1">
                              <div className="flex rounded-md border border-gray-200 dark:border-white/10 overflow-hidden">
                                {(['copy', 'link'] as ReuseMode[]).map(mode => (
                                  <button
                                    key={mode}
                                    type="button"
                                    onClick={() => { if (reuseMode !== mode) toggleReuseMode(); }}
                                    title={mode === 'copy'
                                      ? 'Copy: the workflow\'s steps are inlined here and become yours to edit. Later changes to the saved workflow do not affect this one.'
                                      : 'Link: one step that runs the saved workflow, at the version it has now until you update the link.'}
                                    className={`flex-1 flex items-center justify-center gap-1 px-2 py-1 text-[11px] font-semibold transition-colors ${
                                      reuseMode === mode
                                        ? (mode === 'copy'
                                            ? 'bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-200'
                                            : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300')
                                        : 'bg-transparent text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300'
                                    }`}
                                  >
                                    {mode === 'copy' ? <Copy className="w-3 h-3" /> : <Link2 className="w-3 h-3" />}
                                    {mode === 'copy' ? 'Copy' : 'Link'}
                                  </button>
                                ))}
                              </div>
                              {/* One short line; the full explanation is each button's tooltip. */}
                              <p className="text-[10px] leading-tight text-gray-400 dark:text-gray-500 mt-1 px-0.5">
                                {reuseMode === 'copy' ? 'A copy, yours to edit.' : 'Keeps its version until you update it.'}
                              </p>
                            </div>
                            {runnable.map(name => usersOfCurrent?.has(name) ? (
                              <div
                                key={`loop-${name}`}
                                title={`${name} uses ${currentWorkflowName}, so adding it here would make a loop`}
                                className="flex items-center gap-2 rounded-lg border border-dashed px-2.5 py-1.5 text-xs cursor-not-allowed border-gray-300 text-gray-400 dark:border-white/10 dark:text-gray-500"
                              >
                                <Repeat className="w-3.5 h-3.5 shrink-0" />
                                <span className="min-w-0 flex-1 truncate">{name}</span>
                                <span className="shrink-0 text-[10px]">uses this</span>
                              </div>
                            ) : chip(LIBRARY_INSTRUMENT, name,
                              { icon: WorkflowIcon, accent: 'text-gray-700 dark:text-gray-200', label: name },
                              library[name]?.description || name))}
                            {workflowNames.length === 0 && (
                              <p className="text-[11px] text-gray-400 dark:text-gray-500 italic px-1 py-1">No saved workflows yet</p>
                            )}
                            {broken.length > 0 && (
                              <div>
                                <button
                                  type="button"
                                  onClick={() => toggleToolbox('broken-workflows')}
                                  className="flex items-center gap-1.5 px-1 py-0.5 text-[11px] text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                                  title="Saved workflows that will not run against this deck's current instruments"
                                >
                                  <EyeOff className="w-3 h-3" />
                                  {broken.length} hidden · won&apos;t run on this deck
                                </button>
                                {expandedToolbox['broken-workflows'] && (
                                  <div className="mt-1 space-y-1">
                                    {broken.map(name => {
                                      const c = library[name]?.compatibility;
                                      return (
                                        <div
                                          key={`broken-${name}`}
                                          title={(c?.errors || []).map((er: any) => `${er.where ? `${er.where}: ` : ''}${er.message}`).join('\n') || 'Does not run on this deck'}
                                          className="flex items-center gap-2 rounded-lg border border-dashed px-2.5 py-1.5 text-xs cursor-not-allowed border-red-300 text-red-500 dark:border-red-500/40 dark:text-red-400"
                                        >
                                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                          <span className="min-w-0 flex-1 truncate">{name}</span>
                                          <span className="shrink-0 text-[10px]">{c?.error_count || ''} {c?.error_count === 1 ? 'problem' : 'problems'}</span>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      );
                    })()}

                    {shownInstruments.length > 0 && (
                      <div>
                        <ToolboxGroupHeader collapsed={isFolded('instruments')} onToggle={() => toggleFold('instruments')} title="Each instrument's methods, as single steps">
                          <ToolboxGroupTitle>Instruments</ToolboxGroupTitle>
                          <span className="ml-auto text-[10px] text-gray-400 shrink-0">{methodTotal}</span>
                        </ToolboxGroupHeader>
                        {!isFolded('instruments') && (
                          <div className="mt-1 space-y-2">
                            {shownInstruments.map(inst => {
                              const methods = methodsOf(inst);
                              const folded = isFolded(`inst:${inst}`);
                              return (
                                <div key={inst} className="space-y-1">
                                  <ToolboxInstrumentHeader name={inst} count={methods.length} collapsed={folded} onToggle={() => toggleFold(`inst:${inst}`)} />
                                  {!folded && methods.map(m => chip(inst, m,
                                    { icon: Wrench, accent: 'text-gray-400', label: m.replace(/_/g, ' ') },
                                    instruments[inst][m]?.description || `${inst}.${m}`))}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    {q && logic.length === 0 && workflowNames.length === 0 && shownInstruments.length === 0 && (
                      <p className="px-1 text-xs text-gray-400 dark:text-gray-500">Nothing matches &ldquo;{searchQuery}&rdquo;.</p>
                    )}
                    <div className="hidden">{provided.placeholder}</div>
                  </div>
                );
              }}
            </Droppable>
          </div>
          {toolboxFooter && (
            <div className="shrink-0 border-t border-gray-200 dark:border-white/10 p-3">
              {toolboxFooter}
            </div>
          )}
        </div>

        {/* The canvas: the phase strip over one list. Prep → Main → Cleanup in run order, each a
            tab with its count, the open one lit. While a drag is on, the other two tabs are drop
            targets (dashed, lit under the pointer): hold a step over one and the canvas switches
            to that phase so the step can be placed; let go on the tab and it goes to the end.
            Either way the canvas stays on the phase the step went to. The three lists look the
            same, because they are the same thing; the tab says when its list runs. */}
        <div className="flex-1 flex flex-col bg-gray-50 dark:bg-[#0a0a0a] relative min-w-0 overflow-hidden">
            <div className="shrink-0 px-4 md:px-8 pt-3">
              {/* A container query: on a narrow canvas the tabs keep their name and count and
                  drop the subtitle, rather than truncating it to "o…". */}
              <div ref={stripRef} className="@container max-w-5xl mx-auto w-full flex items-center gap-1.5 min-w-0">
                {PHASES.map((phase, i) => {
                  const on = phase.id === activePhase;
                  const over = isDragging && !on && hoverTab === phase.id;
                  const n = getSequenceList(phase.id).length;
                  return (
                    <React.Fragment key={phase.id}>
                      {i > 0 && <ArrowRight className="w-3.5 h-3.5 shrink-0 text-gray-300 dark:text-gray-600" />}
                      <button
                        type="button"
                        data-phase-tab={phase.id}
                        onClick={() => switchPhase(phase.id)}
                        aria-pressed={on}
                        title={`${phase.name} ${phase.when}${on ? '' : '. Hold a dragged step here to open this phase, or let go to put it at the end.'}`}
                        className={`inline-flex items-center gap-2 h-8 px-3 rounded-lg border text-[12px] transition-colors shrink-0 ${
                          over ? 'bg-accent-soft text-accent-fg border-accent ring-2 ring-accent/40'
                          : on ? 'bg-accent-soft text-accent-fg border-accent-tint'
                          : `bg-white dark:bg-[#1a1a1a] text-gray-600 dark:text-gray-300 ${isDragging ? 'border-dashed border-accent-tint' : 'border-gray-200 dark:border-white/10 hover:border-gray-300 dark:hover:border-white/20'}`
                        }`}
                      >
                        <span className="font-bold text-[12px]">{phase.name}</span>
                        <span className={`hidden @xl:inline text-[11px] whitespace-nowrap ${on ? 'opacity-70' : 'text-gray-400 dark:text-gray-500'}`}>{phase.short}</span>
                        <span className={`inline-grid place-items-center min-w-[1.25rem] h-5 px-1.5 rounded-full text-[11px] font-bold tabular-nums ${on ? 'bg-white dark:bg-white/10' : 'bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400'}`}>{n}</span>
                      </button>
                    </React.Fragment>
                  );
                })}
                <div className="flex-1" />
                {renderSelectToggle(activePhase)}
              </div>
            </div>
            <div ref={canvasScrollRef} className="flex-1 overflow-y-auto px-4 md:px-8 pt-3 pb-4 md:pb-8 relative">
              {/* One grid cell: during a drag every phase's list sits here, the inactive ones
                  invisible, so switching the visible one moves nothing (see allPhasesMounted). */}
              <div className="max-w-5xl mx-auto w-full relative min-h-[85vh] grid items-start">
                {PHASES.map(phase => {
                  const on = phase.id === activePhase;
                  if (!on && !allPhasesMounted) return null;
                  return (
                    <div key={phase.id} style={{ gridArea: '1 / 1' }} className={on ? 'min-w-0' : 'min-w-0 invisible pointer-events-none'} aria-hidden={!on}>
                      {renderSequenceList(phase.id, phase.name, getSequenceList(phase.id))}
                    </div>
                  );
                })}
              </div>
            </div>
        </div>
      </div>
      </div>

      <WorkflowDiff
        isOpen={!!diff}
        title={diff?.title ?? ''}
        fromLabel={diff?.fromLabel ?? ''}
        toLabel={diff?.toLabel ?? ''}
        rows={diff?.rows ?? []}
        warning={diff?.warning}
        paramChanges={diff?.paramChanges}
        applyLabel={diff?.applyLabel ?? 'Update'}
        onApply={() => diff?.apply()}
        onClose={() => setDiff(null)}
      />

      <WorkflowPeek
        // In a design a linked workflow is a step: its main steps only.
        mainOnly
        target={peek?.target ?? null}
        body={peekBody}
        isLoading={peekLoading}
        error={peekError}
        latestVersion={peek ? workflowVersions?.[peek.target.name] : undefined}
        // Stepping into a link inside the linked workflow, and back (issue 112).
        origin={currentWorkflowName || 'This workflow'}
        loadWorkflow={loadSavedWorkflow}
        loadLinks={loadLinks}
        revision={JSON.stringify(workflowVersions || {})}
        onEditOther={onEditWorkflow ? (name, version) => { closePeek(); onEditWorkflow(name, version); } : undefined}
        onClose={closePeek}
        onDetach={peek ? () => {
          const list = getSequenceList(peek.listId);
          const index = list.findIndex(b => b.id === peek.blockId);
          closePeek();
          if (index !== -1) detachBlock(index, peek.listId);
        } : undefined}
        onUpdate={peek ? () => {
          const { blockId, listId } = peek;
          closePeek();
          void relinkToLatest(blockId, listId);
        } : undefined}
        onEdit={peek && onEditWorkflow ? () => {
          const { name, version, mode } = peek.target;
          closePeek();
          // Edit the version this step is pinned to, not head — otherwise "edit what this runs"
          // would quietly open something else.
          onEditWorkflow(name, mode === 'latest' ? undefined : version);
        } : undefined}
      />
      {wellPick && (
        <TrayPicker
          tray={wellPick.start.tray}
          choices={wellPick.choices}
          title={wellPick.title}
          multiple
          initial={wellPick.initial}
          onPick={(positions, choice) => handleParamChange(
            wellPick.blockId, wellPick.paramKey, formatReference(choice ?? wellPick.start, positions), 'wells', wellPick.listId)}
          onClose={() => setWellPick(null)}
        />
      )}
    </DragDropContext>
  );
}
