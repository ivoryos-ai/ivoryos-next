"use client";
import { API_BASE, withBase } from '@/config';
import { unmodifiedSavedWorkflowName } from '@/savedWorkflow';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Play, Trash2, Settings2, Save, X, Zap, AlertTriangle, Menu, FilePlus2, Link2 } from 'lucide-react';
import Sidebar from '@/components/Sidebar';
import { useAssistantPage, type SavedBody } from '@/assistant';
import { useQueueBusy } from '@/queueBusy';
import { useWorkflowCatalog, putSavedWorkflow, libraryToolbox, catalogVersions } from '@/workflowCatalog';
import { useCanvasLinks, linksLoader, fetchSavedWorkflow } from '@/workflowLinks';
import {
  WorkflowEditor,
  SequenceBlock,
  PythonDrawer,
  WorkflowFileMenu,
  generatePythonCode,
  buildRunName,
  workflowSignature,
  WorkflowMap,
  buildSavedBody,
  scanLiveInputVars,
  toSequenceBlocks,
  toSavedBlocks,
  chooseDialog,
  confirmDialog,
  notify,
  promptDialog, useDocumentTheme, FLOW_CONTROL_PALETTE, runtimeVarNames, mainOnlyLink, activeBlocks,
  blankChoiceOf, isTextType, fromLegacyWorkflow, isLegacyWorkflow, LIBRARY_INSTRUMENT, returnText,
  type LegacyWorkflowBody } from '@ivoryos/shared-ui';
import { isNumericType, containerProblem, WorkflowPeek, LinkNotice, countLinked, loopPath, describeUsers, type LinkUser } from '@ivoryos/shared-ui';

export default function DesignerPage() {
  // The deck as /api/status describes it (or the copy cached for when the edge is offline).
  const [deckStatus, setDeckStatus] = useState<any>(null);
  // The saved workflows, kept for the page session and current while this page is open
  // (workflowCatalog.ts). It used to be read once, one body after another, as the page opened.
  const { catalog, ready: catalogReady } = useWorkflowCatalog();
  // What the editor's toolbox offers: the deck's instruments, the built-in steps (shared-ui
  // flowControl.ts, offered whether or not the deck has saved workflows yet) and the saved
  // workflows. Drawn once both have arrived, so the toolbox never says there are no saved
  // workflows while they are still on their way.
  const statusData = useMemo(() => {
    if (!deckStatus || !catalogReady) return null;
    const instruments: Record<string, any> = { ...(deckStatus.instruments || {}), 'Flow Control': { ...FLOW_CONTROL_PALETTE } };
    // Present even when empty, so the toolbox can say there are no saved workflows yet. Absent
    // when the list could not be read at all (offline, nothing in memory).
    if (catalog) instruments['Library Workflows'] = libraryToolbox(catalog, instruments);
    return { ...deckStatus, instruments };
  }, [deckStatus, catalog, catalogReady]);
  // Latest saved version per workflow name — drives the "vN available" badge on copies and links.
  // Tracked for every workflow, including the one being edited, which the toolbox hides.
  const workflowVersions = useMemo(() => catalogVersions(catalog), [catalog]);
  const [prepSequence, setPrepSequence] = useState<SequenceBlock[]>([]);
  const [sequence, setSequence] = useState<SequenceBlock[]>([]);
  const [cleanupSequence, setCleanupSequence] = useState<SequenceBlock[]>([]);
  const [currentWorkflowName, setCurrentWorkflowName] = useState<string>('');
  const [isUnsaved, setIsUnsaved] = useState(false);
  // Fingerprint of the workflow as it was last saved (or last loaded from the Library). "Unsaved"
  // means the canvas no longer matches it — not merely "an effect has run", which was true on
  // every page load and made the badge (and anything relying on it) meaningless.
  const savedSignature = useRef<string | null>(null);
  // True once the mount effect has read localStorage into state. The persistence effect below
  // must not run before this, or it writes the empty initial state over a workflow that was just
  // loaded. It is state rather than a ref so that it becomes true in the same render as the
  // sequences it guards.
  const [hasLoaded, setHasLoaded] = useState(false);
  const [currentWorkflowDescription, setCurrentWorkflowDescription] = useState<string>('');
  const [executionState, setExecutionState] = useState<{
    isRunning: boolean;
    currentIndex: number;
    results: Record<string, any>;
  }>({
    isRunning: false,
    currentIndex: -1,
    results: {}
  });

  const theme = useDocumentTheme();
  // The assistant panel is opt-in and remembered: a lab with no model configured should
  // never see it, and one that uses it every day should not reopen it every visit.
  // The Python drawer beside the canvas (View as Python in the ⋯ menu).
  const [isCodeOpen, setIsCodeOpen] = useState(false);
  // Something queued or under way: Run becomes "Add to queue" and asks first.
  const hasPendingRuns = useQueueBusy();
  const [instrumentMeta, setInstrumentMeta] = useState<Record<string, any>>({});
  // The workflow as the script it runs, for the Python drawer and its Download .py.
  const pythonCode = () => generatePythonCode(prepSequence, sequence, cleanupSequence, instrumentMeta, {
    // A linked step becomes a call to a function of the script's own, written from the saved body.
    workflows: Object.fromEntries(Object.entries(statusData?.instruments?.['Library Workflows'] || {}).map(([n, e]: [string, any]) => [n, e?.body])),
    instruments: statusData?.instruments,
  });
  const [isOffline, setIsOffline] = useState(false);
  const [isMapOpen, setIsMapOpen] = useState(false);

  // The chain of linked workflows around this canvas (issues 111, 112): what it uses all the way
  // down, what uses it, and which of the workflows it uses have changed. Kept current as the
  // canvas's links change and as any saved workflow does.
  const savedNames = useMemo(() => new Set(catalog?.keys() ?? []), [catalog]);
  const linksRevision = useMemo(() => JSON.stringify(workflowVersions), [workflowVersions]);
  const { map: linkMap, changes: linkChanges, dismiss: dismissLinkChanges, load: loadCanvasLinks } =
    useCanvasLinks(currentWorkflowName, [prepSequence, sequence, cleanupSequence], linksRevision, savedNames);
  const loadLinks = useMemo(() => linksLoader(loadCanvasLinks), [loadCanvasLinks]);
  const [isLinksOpen, setIsLinksOpen] = useState(false);
  // Workflows that use this one: bringing one in would make a loop, so the toolbox does not offer it.
  const usersOfCurrent = useMemo(() => new Set((linkMap?.users || []).map(user => user.name)), [linkMap]);
  const linkedTotal = linkMap ? countLinked(linkMap.uses) + linkMap.users.length : 0;

  const fileInputRef = useRef<HTMLInputElement>(null);

  /**
   * A workflow exported from IvoryOS Classic, on the canvas (shared-ui legacyWorkflow.ts converts
   * its steps; the Cloud sequence editor and the Library read old steps through the same code).
   * A step reusing another workflow becomes a link, pinned to the library's version of it. The
   * file carries a copy of each workflow it reuses: one this deck's library lacks is saved there
   * when the person agrees, each before any workflow linking it, since the edge refuses a link to
   * a workflow it does not have. What changed is said once, after.
   */
  const importClassic = async (json: any) => {
    const legacy = fromLegacyWorkflow(json);
    const notes = [...legacy.notes];
    const library = new Map<string, any>(catalog ?? []);
    const refs: Record<string, NonNullable<SequenceBlock['ref']>> = {};
    const deck: Record<string, any> = { ...(deckStatus?.instruments || {}), 'Flow Control': { ...FLOW_CONTROL_PALETTE } };
    const instruments = () => ({ ...deck, 'Library Workflows': libraryToolbox(library, deck) });
    const pinned = (steps: any[]) => steps.map(step =>
      step?.instrument === LIBRARY_INSTRUMENT && refs[step.action] ? { ...step, ref: refs[step.action] } : step);
    const blocks = (steps: any[]) => toSequenceBlocks(pinned(steps), instruments());
    // Read from the edge, not the catalogue in memory, which may not have arrived yet: saving
    // over a workflow of the same name would add a version to someone else's workflow.
    const inLibrary = async (name: string) => {
      const res = await fetch(`${API_BASE}/api/workflows/${encodeURIComponent(name)}`).catch(() => null);
      return res?.ok ? res.json().catch(() => null) : null;
    };
    const stepsOf = (body: any) => JSON.stringify(['prep', 'script', 'cleanup'].map(phase => (body?.[phase] || []).map((s: any) =>
      [String(s.instrument || '').replace(/^deck\./, ''), s.action ?? s.method, s.args ?? s.params ?? {}])));

    const missing = [];
    for (const workflow of legacy.workflows) {
      const body = await inLibrary(workflow.name);
      if (!body) { missing.push(workflow); continue; }
      library.set(workflow.name, { summary: { name: workflow.name, version: body.version, body_hash: body.body_hash }, body });
      refs[workflow.name] = { name: workflow.name, version: body.version, body_hash: body.body_hash, mode: 'pinned' };
      const differs = stepsOf(body) !== stepsOf(toSavedWorkflow(workflow));
      notes.push(`It links to ${workflow.name} in this deck's library (v${body.version})${differs ? ', whose steps differ from the copy in the file' : ''}.`);
    }
    if (missing.length) {
      const names = missing.map(w => w.name).join(', ');
      const one = missing.length === 1;
      const choice = await chooseDialog({
        title: one ? 'Save the workflow it reuses?' : 'Save the workflows it reuses?',
        message: `This workflow reuses ${names}, which this deck's library does not have. The file carries ${one ? 'a copy' : 'a copy of each'}: saved to the library, ${one ? 'it runs' : 'they run'} as a linked step.`,
        actions: [{ id: 'later', label: 'Not now', kind: 'cancel' }, { id: 'save', label: 'Save to library', kind: 'primary' }],
      });
      const saved: string[] = [];
      for (const workflow of choice === 'save' ? missing : []) {
        const body = toSavedWorkflow(workflow);
        const res = await fetch(`${API_BASE}/api/workflows/${encodeURIComponent(workflow.name)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, note: 'Imported from IvoryOS Classic' }),
        });
        const answer = await res.json().catch(() => ({}));
        if (!res.ok || !answer.body) {
          notes.push(`${workflow.name} could not be saved: ${answer.error || `the deck answered ${res.status}`}.`);
          continue;
        }
        putSavedWorkflow(workflow.name, answer.body);
        library.set(workflow.name, { summary: { name: workflow.name, version: answer.version, body_hash: answer.body_hash }, body: answer.body });
        refs[workflow.name] = { name: workflow.name, version: answer.version, body_hash: answer.body_hash, mode: 'pinned' };
        saved.push(workflow.name);
      }
      if (saved.length) notes.push(`Saved to this deck's library: ${saved.join(', ')}.`);
      const unsaved = missing.filter(w => !saved.includes(w.name)).map(w => w.name);
      if (unsaved.length) {
        notes.push(`${unsaved.join(', ')} ${unsaved.length === 1 ? 'is' : 'are'} not in this deck's library, so the steps that reuse ${unsaved.length === 1 ? 'it' : 'them'} cannot run until ${unsaved.length === 1 ? 'it is' : 'they are'} saved there.`);
      }
    }

    function toSavedWorkflow(workflow: LegacyWorkflowBody) {
      return buildSavedBody(workflow.name, workflow.description, blocks(workflow.prep), blocks(workflow.script), blocks(workflow.cleanup));
    }

    setPrepSequence(blocks(legacy.prep));
    setSequence(blocks(legacy.script));
    setCleanupSequence(blocks(legacy.cleanup));
    if (legacy.name) setCurrentWorkflowName(legacy.name);
    if (legacy.description) setCurrentWorkflowDescription(legacy.description);
    if (notes.length) await notify(notes.join('\n\n'), { title: 'Imported from IvoryOS Classic' });
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (event) => {
      try {
        const json = JSON.parse(event.target?.result as string);

        let newPrep, newSeq, newClean, name = '';

        if (isLegacyWorkflow(json)) {
          if (fileInputRef.current) fileInputRef.current.value = '';
          await importClassic(json);
          return;
        } else {
          // New format
          newPrep = json.prep || [];
          newSeq = json.sequence || json.script || [];
          newClean = json.cleanup || [];
          name = json.name || '';
        }

        setPrepSequence(newPrep);
        setSequence(newSeq);
        setCleanupSequence(newClean);
        if (name) setCurrentWorkflowName(name);
        if (json.description) setCurrentWorkflowDescription(json.description);

      } catch (error) {
        console.error("Failed to parse JSON file", error);
        notify("That file isn't a workflow this app can read.", { title: 'Import failed', tone: 'error' });
      }

      // Reset input
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    };
    reader.readAsText(file);
  };

  const exportJSON = () => {
    const payload = {
      name: currentWorkflowName,
      description: currentWorkflowDescription,
      prep: prepSequence,
      script: sequence,
      cleanup: cleanupSequence
    };
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(payload, null, 2));
    const dlAnchorElem = document.createElement('a');
    dlAnchorElem.setAttribute("href", dataStr);
    dlAnchorElem.setAttribute("download", "ivoryos_sequence.json");
    dlAnchorElem.click();
  };

  // Fetch status on mount
  useEffect(() => {
    // Load saved sequence if exists. What a step saves is text: a canvas imported before the
    // original IvoryOS's lists were converted holds one, which stopped this page drawing at all.
    const stored = (text: string): SequenceBlock[] => {
      const blocks = JSON.parse(text);
      return Array.isArray(blocks)
        ? blocks.map(b => (b && Array.isArray(b.returnVar) ? { ...b, returnVar: returnText(b.returnVar) } : b))
        : [];
    };
    const savedSeq = localStorage.getItem('ivoryos_sequence');
    if (savedSeq) {
      try {
        setSequence(stored(savedSeq));
      } catch (e) {
        console.error(e);
      }
    }
    const savedPrepSeq = localStorage.getItem('ivoryos_prep_sequence');
    if (savedPrepSeq) {
      try { setPrepSequence(stored(savedPrepSeq)); } catch (e) { console.error(e); }
    }
    const savedCleanupSeq = localStorage.getItem('ivoryos_cleanup_sequence');
    if (savedCleanupSeq) {
      try { setCleanupSequence(stored(savedCleanupSeq)); } catch (e) { console.error(e); }
    }
    const editingWf = localStorage.getItem('ivoryos_editing_workflow');
    if (editingWf) {
      setCurrentWorkflowName(editingWf);
    }
    const editingWfDesc = localStorage.getItem('ivoryos_editing_workflow_desc');
    if (editingWfDesc) {
      setCurrentWorkflowDescription(editingWfDesc);
    }
    // With no stored baseline (a fresh canvas, or one built by importing JSON), the baseline is
    // "empty" — so anything on the canvas correctly counts as not yet saved anywhere.
    savedSignature.current = localStorage.getItem('ivoryos_saved_signature') ?? workflowSignature([], [], [], '', '');
    const unsaved = localStorage.getItem('ivoryos_is_unsaved');
    if (unsaved === 'true') {
      setIsUnsaved(true);
    }
    // Batched with the setSequence calls above, so the persistence effect first sees hasLoaded
    // true in a render where the sequences are already populated.
    setHasLoaded(true);

    // The workflows come from the catalogue (above); this is the deck alone.
    fetch(`${API_BASE}/api/status`)
      .then(res => res.json())
      .then(data => {
        localStorage.setItem('ivoryos_cached_schema', JSON.stringify(data));
        setDeckStatus(data);
        if (data.instrument_meta) setInstrumentMeta(data.instrument_meta);
      })
      .catch(err => {
        console.error("Backend offline, loading cached schema...", err);
        setIsOffline(true);
        const cached = localStorage.getItem('ivoryos_cached_schema');
        let data: any = { instruments: {} };
        if (cached) {
          try {
            data = JSON.parse(cached);
          } catch (e) {
            console.error("Failed to parse cached schema", e);
          }
        }
        setDeckStatus(data);
        if (data.instrument_meta) setInstrumentMeta(data.instrument_meta);
      });
  }, []);

  // Save sequences on change.
  //
  // Gated on `hasLoaded` — a piece of *state*, not a ref — and on a content comparison. Both are
  // load-bearing, and a mount-counter ref was not enough:
  //
  //  - `hasLoaded` is set by the load effect below in the same batch as its setSequence calls, so
  //    this effect can never observe the empty initial state while localStorage already holds a
  //    workflow. A ref flipped on the first pass still let the second pass (React StrictMode
  //    re-runs mount effects in dev) write the stale empty arrays over what had just been loaded,
  //    which is how "Load to Designer" ended up on an empty canvas.
  //  - The content check keeps a re-run that produces fresh arrays with identical contents from
  //    counting as an edit, which was marking a freshly-opened workflow "Unsaved" untouched.
  useEffect(() => {
    if (!hasLoaded) return;

    const next = {
      ivoryos_sequence: JSON.stringify(sequence),
      ivoryos_prep_sequence: JSON.stringify(prepSequence),
      ivoryos_cleanup_sequence: JSON.stringify(cleanupSequence),
    };
    if (!Object.entries(next).every(([key, value]) => localStorage.getItem(key) === value)) {
      Object.entries(next).forEach(([key, value]) => localStorage.setItem(key, value));
    }

    const signature = workflowSignature(prepSequence, sequence, cleanupSequence, currentWorkflowName, currentWorkflowDescription);
    const dirty = savedSignature.current !== null && signature !== savedSignature.current;
    setIsUnsaved(dirty);
    // The Library reads this before replacing the canvas, so it has to stay in sync here.
    localStorage.setItem('ivoryos_is_unsaved', String(dirty));
  }, [hasLoaded, sequence, prepSequence, cleanupSequence, currentWorkflowName, currentWorkflowDescription]);

  // The assistant (components/AssistantPanel.tsx, opened from the nav) opens here in Workflow
  // mode and drafts onto this canvas, which is lent to it below.
  //
  // What the assistant sees of this page and may do to it. Read through a ref so the bridge
  // always sees the canvas as it is now, not as it was when the page was last registered.
  const canvasRef = useRef({ prepSequence, sequence, cleanupSequence, currentWorkflowName, currentWorkflowDescription, statusData });
  canvasRef.current = { prepSequence, sequence, cleanupSequence, currentWorkflowName, currentWorkflowDescription, statusData };
  const stepTotal = prepSequence.length + sequence.length + cleanupSequence.length;
  useAssistantPage({
    page: 'designer',
    defaultMode: 'workflow',
    describe: `The Designer, editing ${currentWorkflowName ? `the workflow "${currentWorkflowName}"` : 'an unnamed workflow'} (${stepTotal} step${stepTotal === 1 ? '' : 's'} on the canvas).`,
    designer: {
      hasSteps: () => {
        const c = canvasRef.current;
        return c.prepSequence.length + c.sequence.length + c.cleanupSequence.length > 0;
      },
      getBody: () => {
        const c = canvasRef.current;
        return {
          name: c.currentWorkflowName || 'Untitled protocol',
          description: c.currentWorkflowDescription || '',
          prep: toSavedBlocks(c.prepSequence),
          script: toSavedBlocks(c.sequence),
          cleanup: toSavedBlocks(c.cleanupSequence),
        };
      },
      // Replaces the canvas wholesale, which is why it is only reachable from an explicit accept
      // (with a diff offered first): a proposal is always a complete body.
      apply: (body: SavedBody) => {
        const c = canvasRef.current;
        const instruments = c.statusData?.instruments || {};
        setPrepSequence(toSequenceBlocks(body.prep, instruments));
        setSequence(toSequenceBlocks(body.script || (body as any).sequence, instruments));
        setCleanupSequence(toSequenceBlocks(body.cleanup, instruments));
        // The steps persist themselves on change, but the name and description are only written
        // when a workflow is saved or loaded; doing the same here keeps them through a reload.
        if (body.name && !c.currentWorkflowName) {
          setCurrentWorkflowName(body.name);
          localStorage.setItem('ivoryos_editing_workflow', body.name);
        }
        if (body.description && !c.currentWorkflowDescription) {
          setCurrentWorkflowDescription(body.description);
          localStorage.setItem('ivoryos_editing_workflow_desc', body.description);
        }
      },
    },
  }, [currentWorkflowName, stepTotal]);


  const startNewWorkflow = async () => {
    // Was "Clear" with a trash icon, which read as destroying something rather than starting
    // the next thing. The behaviour was already "empty canvas, no name" — this names it.
    const hasContent = prepSequence.length + sequence.length + cleanupSequence.length > 0;
    if (!hasContent || await confirmDialog(
      isUnsaved
        ? "The canvas has unsaved changes. Starting a new workflow discards them."
        : "This clears the canvas and starts an untitled workflow.",
      {
        title: 'Start a new workflow?',
        confirmLabel: 'New workflow',
        tone: isUnsaved ? 'danger' : 'default',
      })) {
      setSequence([]);
      setPrepSequence([]);
      setCleanupSequence([]);
      setCurrentWorkflowName("");
      setCurrentWorkflowDescription("");
      // Written as empty arrays rather than removed, so the persistence effect's content check
      // sees the cleared canvas as already-persisted and doesn't immediately flag it "Unsaved".
      localStorage.setItem('ivoryos_sequence', '[]');
      localStorage.setItem('ivoryos_prep_sequence', '[]');
      localStorage.setItem('ivoryos_cleanup_sequence', '[]');
      localStorage.removeItem('ivoryos_editing_workflow');
      localStorage.removeItem('ivoryos_editing_workflow_desc');
      localStorage.removeItem('ivoryos_is_unsaved');
      localStorage.removeItem('ivoryos_saved_signature');
      savedSignature.current = null;
      setIsUnsaved(false);
    }
  };

  /** Returns true only when the workflow is actually on disk afterwards. */
  const saveWorkflow = async (): Promise<boolean> => {
    let name = currentWorkflowName;
    if (!name) {
      const inputName = await promptDialog("Give this workflow a name so it can be saved to the library.", {
        title: 'Name this workflow',
        placeholder: 'e.g. wash_protocol',
        confirmLabel: 'Save',
      });
      if (!inputName) return false;
      name = inputName;
    }

    // Impact check *before* writing, not after. This is the moment the person still has the
    // context to decide: they came here to edit this protocol and may not know — or may have
    // forgotten — that other workflows link to it and will change with it. Warning them at run
    // time instead would be too late; by then they are committed and will click through.
    // Copies are deliberately absent from this list: an inlined copy holds no reference, so it
    // cannot be affected.
    try {
      const depRes = await fetch(`${API_BASE}/api/workflows/${encodeURIComponent(name)}/dependents`);
      if (depRes.ok) {
        const found = await depRes.json();
        // Everyone the save reaches, through other workflows too (issue 111): workflow 3 uses
        // workflow 2, which uses this one. An edge from before that walk lists direct users only.
        const users: LinkUser[] = found.users
          || (found.dependents || []).map((d: string) => ({ name: d, direct: true, via: [], follows: true, versions: [] }));
        if (users.length > 0) {
          // What the save does to each is not the same, so say which: a link that follows the
          // newest version runs this save next; a pinned one keeps its version until updated,
          // and is told there is a newer one.
          const { follows, pinned } = describeUsers(users);
          const list = (lines: string[]) => lines.map(l => `  • ${l}`).join('\n');
          // Three real options rather than a yes/no, because "save it somewhere else instead" is
          // the one most people actually want once they learn what else this would change.
          const choice = await chooseDialog({
            title: `${users.length} other workflow${users.length === 1 ? '' : 's'} use${users.length === 1 ? 's' : ''} "${name}"`,
            message: [
              follows.length ? `Will run this version next:\n${list(follows)}` : '',
              pinned.length ? `Keep their version, and are told a newer one is saved:\n${list(pinned)}` : '',
            ].filter(Boolean).join('\n\n'),
            tone: follows.length ? 'danger' : 'default',
            actions: [
              { id: 'cancel', label: 'Cancel', kind: 'cancel' },
              { id: 'fork', label: 'Save as new workflow' },
              { id: 'overwrite', label: 'Save anyway', kind: follows.length ? 'danger' : 'primary' },
            ],
          });
          if (choice === null || choice === 'cancel') return false;
          if (choice === 'fork') {
            const forkName = await promptDialog("Save as a new workflow named:", {
              title: 'Save a copy',
              defaultValue: `${name} copy`,
              confirmLabel: 'Save copy',
            });
            if (!forkName) return false;
            name = forkName;
          }
        }
      }
    } catch {
      // A dependents check that can't reach the server must not block saving — the server
      // validates the link graph itself on write regardless.
    }

    const legacyFormat = buildSavedBody(name, currentWorkflowDescription, prepSequence, sequence, cleanupSequence);

    try {
      const post = (force: boolean) => fetch(`${API_BASE}/api/workflows/${name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(force ? { ...legacyFormat, force: true } : legacyFormat)
      });

      let res = await post(false);
      let data = await res.json();

      // A link-graph rejection is worth stopping for, but not worth throwing the edit away over:
      // writing A before the B it calls exists is a normal order to work in. Say exactly what is
      // wrong, then let the author decide. The run path validates independently, so a workflow
      // saved this way still cannot dispatch anything broken — it just refuses later, by which
      // point the missing piece usually exists.
      if (data.forceable) {
        const isCycle = data.forceable === 'cycle';
        const choice = await chooseDialog({
          title: isCycle ? 'These links form a loop' : 'This links to something missing',
          message: data.error + (isCycle
            ? '\n\nSaving anyway keeps your edit, but this workflow will not be runnable until the loop is broken.'
            : '\n\nSaving anyway keeps your edit. It will not run until that workflow exists.'),
          tone: 'danger',
          actions: [
            { id: 'cancel', label: 'Keep editing', kind: 'cancel' },
            { id: 'force', label: 'Save anyway', kind: 'danger' },
          ],
        });
        if (choice !== 'force') return false;
        res = await post(true);
        data = await res.json();
      }

      if (data.status === 'success') {
        setCurrentWorkflowName(name);
        localStorage.setItem('ivoryos_editing_workflow', name);
        localStorage.setItem('ivoryos_editing_workflow_desc', currentWorkflowDescription);
        const signature = workflowSignature(prepSequence, sequence, cleanupSequence, name, currentWorkflowDescription);
        savedSignature.current = signature;
        localStorage.setItem('ivoryos_saved_signature', signature);
        localStorage.setItem('ivoryos_is_unsaved', 'false');
        setIsUnsaved(false);
        // Into the toolbox at once, as stored: missing from it until a reload before, and a workflow
        // saved again kept offering its old steps (and a Link pinned the old version).
        putSavedWorkflow(name, data.body ?? { ...legacyFormat, version: data.version, body_hash: data.body_hash });
        await notify(
          data.created_version
            ? `Saved as v${data.version}.`
            : `No changes to save — still v${data.version}.`,
          { title: name },
        );
        return true;
      } else {
        // Anything not offered as forceable: a bad name, or the write itself failing.
        await notify(data.error, { title: 'Could not save', tone: 'error' });
      }
    } catch (e: any) {
      await notify(e.message, { title: 'Could not reach the edge server', tone: 'error' });
    }
    return false;
  };

  /**
   * Open a saved workflow on this canvas — used by the linked-workflow drawer's "Edit in the
   * Designer". Whatever is currently here would be replaced, so unsaved work is dealt with first
   * rather than silently dropped.
   */
  const openWorkflowInDesigner = async (name: string, version?: number) => {
    if (isUnsaved) {
      const choice = await chooseDialog({
        title: 'You have unsaved changes',
        message: `Opening "${name}" replaces what is on this canvas.`,
        tone: 'danger',
        actions: [
          { id: 'cancel', label: 'Cancel', kind: 'cancel' },
          { id: 'discard', label: 'Discard and open', kind: 'danger' },
          { id: 'save', label: 'Save first', kind: 'primary' },
        ],
      });
      if (choice === null || choice === 'cancel') return;
      if (choice === 'save' && !(await saveWorkflow())) return;
    }

    try {
      const url = version
        ? `${API_BASE}/api/workflows/${encodeURIComponent(name)}?version=${version}`
        : `${API_BASE}/api/workflows/${encodeURIComponent(name)}`;
      const res = await fetch(url);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Workflow could not be read');

      const instruments = statusData?.instruments || {};
      const loaded = {
        prep: toSequenceBlocks(body.prep, instruments),
        script: toSequenceBlocks(body.script, instruments),
        cleanup: toSequenceBlocks(body.cleanup, instruments),
      };

      // Written to localStorage *before* the state updates, so the persistence effect's content
      // check sees the canvas as already-persisted and does not flag a freshly-opened workflow as
      // unsaved the moment it lands.
      localStorage.setItem('ivoryos_sequence', JSON.stringify(loaded.script));
      localStorage.setItem('ivoryos_prep_sequence', JSON.stringify(loaded.prep));
      localStorage.setItem('ivoryos_cleanup_sequence', JSON.stringify(loaded.cleanup));
      localStorage.setItem('ivoryos_editing_workflow', name);
      localStorage.setItem('ivoryos_editing_workflow_desc', body.description || '');

      // Opening an *older* version leaves the canvas deliberately dirty: it does not match what is
      // saved under this name, and saving from here is what would create the next version. Opening
      // the current one is clean.
      const isOlderVersion = !!version && version !== workflowVersions[name];
      localStorage.setItem('ivoryos_is_unsaved', isOlderVersion ? 'true' : 'false');

      setPrepSequence(loaded.prep);
      setSequence(loaded.script);
      setCleanupSequence(loaded.cleanup);
      setCurrentWorkflowName(name);
      setCurrentWorkflowDescription(body.description || '');
      setIsUnsaved(isOlderVersion);
    } catch (e: any) {
      await notify(e.message, { title: `Could not open ${name}`, tone: 'error' });
    }
  };

  // Flattens the current sequence through the *same* server-side expander that dispatch uses, so
  // the preview can never disagree with what actually gets queued.
  const fetchExpansion = useCallback(async () => {
    const body = buildSavedBody(currentWorkflowName, currentWorkflowDescription, prepSequence, sequence, cleanupSequence);
    const res = await fetch(`${API_BASE}/api/workflows/expand`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // As Run sends them: a linked workflow is its main steps only (shared-ui mainOnlyLink).
      body: JSON.stringify({ canvas: currentWorkflowName || undefined, prep: (body.prep || []).map(mainOnlyLink), sequence: (body.script || []).map(mainOnlyLink), cleanup: (body.cleanup || []).map(mainOnlyLink) })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not expand this sequence.');
    return data;
  }, [currentWorkflowName, currentWorkflowDescription, prepSequence, sequence, cleanupSequence]);


  // Variable names produced by a 'User_Input' step — these are resolved live on the edge server
  // while the workflow runs, so they shouldn't be treated as parameters the user must pre-fill.
  // Names the run fills in itself: a User input's answer, or what an earlier step saved
  // (shared-ui runtimeVarNames). `blocks` arrive in run order, prep through cleanup.
  const getLiveInputVars = (blocks: SequenceBlock[]): Set<string> => runtimeVarNames([], blocks, []);

  // What a run of this canvas is made of: its steps without the disabled ones (shared-ui
  // activeBlocks). Everything that decides about a run reads these, never the lists themselves:
  // what is checked, whether the header offers Run or Configure, and what Run sends. So a disabled
  // step's empty field holds nothing back, and a name a disabled step would have saved is, for the
  // steps that read it, a value to fill in on Configure.
  const runPrep = activeBlocks(prepSequence);
  const runMain = activeBlocks(sequence);
  const runCleanup = activeBlocks(cleanupSequence);

  // The `#names` this sequence still needs a value for before it can run, i.e. whether the
  // header offers Run or Configure. It has to agree with what the Configure page will then ask
  // for, or Run dispatches a sequence that fails on an unresolved '#name' mid-run, and Configure
  // opens on a page with nothing to fill in. Two things the old top-level-only check missed:
  //
  // - A `#name` nested inside a structured argument. Configure scans those; this did not.
  // - A linked workflow. Its block starts with empty `params`: its `#names` exist only as the
  //   link's declared parameters, so a link nobody had filled in looked fully resolved and got
  //   a Run button. On the device, an unfilled parameter leaves the body's '#name' in place.
  //
  // A name a `User_Input` step asks for at run time is still not one to configure, whether the
  // prompt is on this canvas or inside the linked workflow.
  const findUnresolvedVars = (blocks: SequenceBlock[]): Set<string> => {
    const live = getLiveInputVars(blocks);
    const found = new Set<string>();
    const scan = (obj: any) => {
      if (!obj || typeof obj !== 'object') return;
      Object.values(obj).forEach(v => {
        if (typeof v === 'string' && v.trim().startsWith('#')) {
          const name = v.trim().substring(1).trim();
          if (name && !live.has(name)) found.add(name);
        } else if (v && typeof v === 'object') {
          scan(v);
        }
      });
    };
    blocks.forEach(b => {
      scan(b.params);
      if (b.instrument !== 'Library Workflows') return;
      const linked = statusData?.instruments?.['Library Workflows']?.[b.method];
      const prompted = scanLiveInputVars(linked?.body);
      Object.keys(b.schema?.parameters || {}).forEach(name => {
        const supplied = b.params?.[name];
        const blank = supplied === undefined || supplied === null || String(supplied).trim() === '';
        if (blank && !prompted.has(name) && !live.has(name)) found.add(name);
      });
    });
    return found;
  };

  // Finds a '#' used as a dynamic parameter with no variable name after it (e.g. '#' instead of '#temperature'),
  // searching nested object parameters too.
  const findEmptyHashName = (blocks: SequenceBlock[]): string | null => {
    const scan = (obj: any): string | null => {
      if (!obj) return null;
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string' && v.trim() === '#') return k;
        if (typeof v === 'object' && v !== null) {
          const nested = scan(v);
          if (nested) return nested;
        }
      }
      return null;
    };
    for (const block of blocks) {
      const badKey = scan(block.params);
      if (badKey) return `${block.instrument}.${block.method} → ${badKey}`;
    }
    return null;
  };

  // Async because every rejection now surfaces as a modal the user has to acknowledge —
  // previously these were alert() calls, which this webview silently swallows.
  const validateSequence = async () => {
    // Said before Configure opens, not after its table is filled in; the edge refuses the run too.
    const loop = linkMap?.changes.find(change => change.kind === 'loop');
    if (loop) {
      await notify(`${loopPath(loop).join(' › ')}\n\nTake the ${loop.via[0] || loop.name} step out to run this workflow.`,
        { title: 'These links form a loop', tone: 'error' });
      return false;
    }

    const allBlocks = [...runPrep, ...runMain, ...runCleanup];

    const emptyHashLocation = findEmptyHashName(allBlocks);
    if (emptyHashLocation) {
      await notify(`'#' needs a variable name after it (e.g. '#temperature'). Found an empty one in ${emptyHashLocation}.`,
        { title: 'Unnamed variable', tone: 'error' });
      return false;
    }

    for (const block of allBlocks) {
      if (block.schema?.parameters) {
        for (const [key, param] of Object.entries(block.schema.parameters)) {
          const val = block.params[key];
          // Allow dynamic variables (strings starting with #) to pass through here, they are checked in execution/optimizer
          if (typeof val === 'string' && val.startsWith('#')) continue;

          // Only a required parameter has to be filled in. Anything else is the driver's own
          // default, and leaving it out is how you ask for it — cast_arguments passes only what
          // is present, so the signature supplies the rest. This used to demand a value for
          // every parameter in the schema, which blocked any step that simply relied on a
          // default: fine for a block dragged in, since the form pre-fills them, but not for
          // one from an imported workflow or from the assistant, which writes only what the
          // protocol states. (Introspection never marks a parameter both required and
          // defaulted — `required` is precisely "has no default".)
          if (!(param as any)?.required) continue;
          // `<None>` is a value (the driver gets None), whatever the type.
          if (blankChoiceOf(val)) continue;

          // A blank text field is the empty string (T9), never missing.
          if ((val === undefined || val === '') && !isTextType(param)) {
            await notify(`Missing parameter '${key}' in ${block.instrument}.${block.method}`,
              { title: 'Incomplete step', tone: 'error' });
            return false;
          }

          // A param typed int/float has to resolve to an actual number — anything else would
          // only fail once the run tries to cast it, so catch it here instead.
          const containerIssue = containerProblem(param, val);
          if (containerIssue) {
            await notify(`Parameter '${key}' in ${block.instrument}.${block.method} ${containerIssue}`,
              { title: 'Wrong parameter type', tone: 'error' });
            return false;
          }
          if (isNumericType(param) && isNaN(Number(val))) {
            await notify(`Parameter '${key}' in ${block.instrument}.${block.method} expects a number (or '#variable'), got '${val}'`,
              { title: 'Wrong parameter type', tone: 'error' });
            return false;
          }
        }
      }
    }
    return true;
  };

  const runSequence = async () => {
    if (!await validateSequence()) return;
    if (runPrep.length === 0 && runMain.length === 0 && runCleanup.length === 0) return;



    setExecutionState({ isRunning: false, currentIndex: -1, results: {} });

    try {
      // A linked workflow used as a step runs its main steps only (shared-ui mainOnlyLink).
      const blockToPayload = (s: SequenceBlock) => mainOnlyLink({
        instrument: s.instrument,
        method: s.method,
        params: s.params,
        // What the step saves. Left out, the edge bound nothing, so a later '#name' reading it
        // failed mid-run ("'#test' is not available yet") after the steps before it had run.
        // Configure and Optimize always sent these; only this Run did not.
        ...(s.returnVar ? { returnVar: s.returnVar } : {}),
        ...(s.returnBindings?.length ? { returnBindings: s.returnBindings } : {}),
        // A linked step's pinned version has to reach the server, or the run would silently
        // resolve against the newest saved body instead of the one this step was built with.
        ...(s.ref ? { ref: s.ref } : {})
      });

      // 1. Submit Sequence to Edge Queue
      const payload = {
        name: await buildRunName(`${currentWorkflowName || 'Designer'} Run`, '', API_BASE),
        // Whose steps these are, so a link leading back to it is refused as a loop.
        canvas: currentWorkflowName || undefined,
        // workflow_name lets the edge time runs of a saved workflow (runtime.py).
        parameters: { type: 'Sequence', ...(unmodifiedSavedWorkflowName() ? { workflow_name: unmodifiedSavedWorkflowName() } : {}) },
        prep: runPrep.map(blockToPayload),
        sequence: runMain.map(blockToPayload),
        cleanup: runCleanup.map(blockToPayload)
      };

      const res = await fetch(`${API_BASE}/api/queue/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();

      if (res.ok) {
        setExecutionState({ isRunning: false, currentIndex: -1, results: {} });
      } else {
        throw new Error(data.error || 'Failed to add to queue');
      }
    } catch (e: any) {
      setExecutionState({
        isRunning: false,
        currentIndex: -1,
        results: {}
      });
      await notify(e.message, { title: 'Could not start the run', tone: 'error' });
    }
  };

  // While the deck and the workflows load, the page keeps its frame: the navigation stays where it
  // is and the content area is empty. A bare "Loading designer..." took the navigation away and
  // drew it again. Same elements as below, so the Sidebar is not mounted twice.
  if (!statusData) return (
    <div className={`h-screen w-full overflow-hidden bg-gray-50 dark:bg-[#0a0a0a] text-gray-900 dark:text-white font-sans ${theme}`}>
      <div className="flex h-full">
        <Sidebar />
        <div className="flex flex-1 min-h-0 min-w-0" aria-busy="true" />
      </div>
    </div>
  );

  return (
    <div className={`h-screen w-full overflow-hidden bg-gray-50 dark:bg-[#0a0a0a] text-gray-900 dark:text-white font-sans ${theme}`}>
      {/* Framed like every other page: full width, nothing scrolls sideways at the page level.
        It used to be `w-screen` with a 1080px floor and a horizontal scrollbar, so with a plugin
        panel docked (which pads the page) or the window narrower than the floor, the whole page
        slid sideways, sidebar included. The toolbox and the assistant keep their widths and the
        canvas column takes what is left; a very narrow window makes the canvas narrow, not the
        page wider. */}
      <div className="flex h-full">
        {/* Sidebar */}
        <Sidebar />

        {/* One row for the assistant and the editor. With the navigation on top the frame above is a
            column (globals.css), and as direct children the two would stack: the assistant took
            the full height and the whole editor sat below the fold. */}
        <div className="flex flex-1 min-h-0 min-w-0">

        {/* Main Designer Area */}
        <div className="flex-1 flex flex-col overflow-hidden min-w-0">
          <PythonDrawer
            open={isCodeOpen}
            code={isCodeOpen ? pythonCode() : ''}
            theme={theme}
            fileName={currentWorkflowName || 'sequence'}
            onClose={() => setIsCodeOpen(false)}
          />
          <WorkflowEditor
            statusData={statusData}
            prepSequence={prepSequence}
            setPrepSequence={setPrepSequence}
            sequence={sequence}
            setSequence={setSequence}
            cleanupSequence={cleanupSequence}
            setCleanupSequence={setCleanupSequence}
            header={<>
              <header className="@container h-16 shrink-0 border-b border-gray-200 dark:border-white/10 flex items-center justify-between px-6 bg-white/80 dark:bg-black/20 backdrop-blur-md shadow-sm dark:shadow-none z-50 relative">
                <div className="flex flex-col justify-center flex-1 min-w-0 mr-4 space-y-1">
                  <div className="flex items-center space-x-3 min-w-0">
                    {/* As wide as the name, up to the whole line: a fixed-width box cut the name off
                        beside a description that ran the full width. `size` is the width where
                        field-sizing is not supported. */}
                    <input
                      type="text"
                      value={currentWorkflowName}
                      onChange={(e) => setCurrentWorkflowName(e.target.value)}
                      placeholder="Sequence Name"
                      size={Math.max(currentWorkflowName.length, 13)}
                      className="field-sizing-content min-w-0 max-w-full text-sm font-bold tracking-wider text-gray-600 dark:text-gray-300 bg-transparent border-none focus:outline-none focus:ring-0 p-0"
                    />
                    {isUnsaved && <span className="px-1.5 py-0.5 rounded-full bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-400 text-[10px] font-bold ">Unsaved</span>}
                    {isOffline && (
                      <span className="flex items-center space-x-1 px-1.5 py-0.5 rounded-full bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-400 text-[10px] font-bold border border-purple-200 dark:border-purple-500/30">
                        <AlertTriangle className="w-3 h-3" />
                        <span>Offline</span>
                      </span>
                    )}
                  </div>
                  <input
                    type="text"
                    value={currentWorkflowDescription}
                    onChange={(e) => setCurrentWorkflowDescription(e.target.value)}
                    placeholder="Add a short description..."
                    className="text-xs text-gray-400 dark:text-gray-500 bg-transparent border-none focus:outline-none focus:ring-0 p-0 w-full"
                  />
                </div>
                <div className="flex items-center space-x-2 shrink-0">
                  {/* Save and New belong with the other actions. They used to sit beside the name,
                    against a two-line block, so they were vertically offset from every other
                    control in the header no matter what padding they were given. */}
                  <button
                    onClick={startNewWorkflow}
                    title="Start a new, empty workflow"
                    className="flex items-center space-x-1 px-3 py-1.5 rounded text-sm font-medium transition-all bg-white border border-gray-200 text-gray-700 hover:bg-gray-50 dark:bg-white/5 dark:border-white/10 dark:text-gray-300 dark:hover:bg-white/10"
                  >
                    <FilePlus2 className="w-4 h-4 text-gray-400" />
                  </button>

                  <button
                    onClick={saveWorkflow}
                    disabled={sequence.length === 0}
                    title="Save this workflow to the library"
                    className="flex items-center space-x-1 px-3 py-1.5 rounded text-sm font-medium transition-all bg-accent-soft text-accent-fg border border-accent-tint/60 hover:bg-accent-tint/30 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Save className="w-4 h-4" />
                  </button>

                  {/* The chain this workflow is part of: shown once it links something or is linked. */}
                  {linkedTotal > 0 && (
                    <button
                      onClick={() => setIsLinksOpen(true)}
                      title="Linked workflows: what this uses, and what uses it"
                      className="relative flex items-center space-x-1 px-3 py-1.5 rounded text-sm font-medium transition-all bg-white border border-gray-200 text-gray-700 hover:bg-gray-50 dark:bg-white/5 dark:border-white/10 dark:text-gray-300 dark:hover:bg-white/10"
                    >
                      <Link2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                      <span className="text-xs tabular-nums">{linkedTotal}</span>
                      {!!linkMap?.changes.length && (
                        <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-500 border-2 border-white dark:border-[#111]" />
                      )}
                    </button>
                  )}

                  <input
                    type="file"
                    accept=".json"
                    className="hidden"
                    ref={fileInputRef}
                    onChange={handleFileUpload}
                  />
                  {/* Python and JSON, behind one menu. */}
                  <WorkflowFileMenu
            onViewPython={() => setIsCodeOpen(true)}
                    onExportJSON={exportJSON}
                    onImportJSON={() => fileInputRef.current?.click()}
                    hasSteps={sequence.length > 0}
                  />
                  {(() => {
                    const allBlocks = [...runPrep, ...runMain, ...runCleanup];
                    const hasDynamicParams = findUnresolvedVars(allBlocks).size > 0;
                    const hasNoSteps = allBlocks.length === 0;
                    return (
                      <>
                        <button
                          onClick={async () => {
                            if (!await validateSequence()) return;
                            if (runMain.length === 0 && (runPrep.length > 0 || runCleanup.length > 0)) {
                              if (!await confirmDialog("There are no steps in the Main Workflow — only Prep and Cleanup will run.", {
                                title: 'Run anyway?',
                                confirmLabel: 'Run',
                              })) {
                                return;
                              }
                            }
                            // Configure is not a dispatch — it hands off to the page where values
                            // get filled in, and the preview belongs in front of the real run
                            // that happens there, not in front of the handoff.
                            if (hasDynamicParams) { window.location.href = withBase('/execution'); return; }
                            // The preview is the last thing seen before hardware moves. It is no
                            // longer a button of its own, so this is where it earns its place:
                            // linked workflows expanded, exactly what will be queued.
                            setIsMapOpen(true);
                          }}
                          disabled={hasNoSteps}
                          title={hasDynamicParams ? 'Fill in the #variables on the Configure page' : (hasPendingRuns ? 'Add this workflow to the queue' : 'Run this workflow')}
                          className={`flex items-center space-x-2 px-4 py-1.5 rounded text-sm font-medium transition-all ${hasNoSteps
                            ? 'bg-gray-50 text-gray-400 border border-gray-200 dark:bg-gray-900/30 dark:border-gray-800 dark:text-gray-600 cursor-not-allowed'
                            : hasDynamicParams
                              ? 'bg-accent-soft text-accent-fg border border-accent-tint/60 hover:bg-accent-tint/30 shadow-sm'
                              : 'bg-green-50 text-green-700 border border-green-200 hover:bg-green-100 dark:bg-green-900/30 dark:border-green-500/30 dark:text-green-300 dark:hover:bg-green-900/50 shadow-sm'
                            }`}
                        >
                          {hasDynamicParams ? <Settings2 className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                          <span className="hidden @xl:inline">{hasDynamicParams ? 'Configure' : (hasPendingRuns ? 'Add to Queue' : 'Run')}</span>
                        </button>
                        {hasDynamicParams && runMain.some(s => s.returnVar) && (
                          <a
                            href={withBase('/optimize')}
                            title="Optimize this workflow's #variables"
                            className="flex items-center space-x-2 px-4 py-1.5 rounded text-sm font-medium transition-all bg-purple-50 text-purple-700 border border-purple-200 hover:bg-purple-100 dark:bg-purple-900/30 dark:border-purple-500/30 dark:text-purple-300 dark:hover:bg-purple-900/50"
                          >
                            <Zap className="w-4 h-4" />
                            <span className="hidden @xl:inline">Optimize</span>
                          </a>
                        )}
                      </>
                    );
                  })()}
                </div>
              </header>
              {/* A workflow this one uses has changed. Said here, changed nowhere: a pinned link
                  keeps its version until it is updated. */}
              <LinkNotice changes={linkChanges} onView={() => setIsLinksOpen(true)} onDismiss={dismissLinkChanges} />
            </>}
            loadLinks={loadLinks}
            linkNodes={linkMap?.uses}
            usersOfCurrent={usersOfCurrent}
            workflowVersions={workflowVersions}
            onEditWorkflow={openWorkflowInDesigner}
            currentWorkflowName={currentWorkflowName}
            fetchWorkflowVersion={async (name, version) => {
              const res = await fetch(`${API_BASE}/api/workflows/${encodeURIComponent(name)}?version=${version}`);
              const data = await res.json();
              if (!res.ok) throw new Error(data.error || `v${version} not found`);
              return data;
            }}
          />
          {/* The chain around this canvas. Every workflow on it opens here, steps and all. */}
          <WorkflowPeek
            target={isLinksOpen ? { name: currentWorkflowName || 'This workflow', canvas: true } : null}
            loadWorkflow={fetchSavedWorkflow}
            loadLinks={loadLinks}
            revision={linksRevision}
            onEditOther={(name, version) => { setIsLinksOpen(false); void openWorkflowInDesigner(name, version); }}
            onClose={() => setIsLinksOpen(false)}
          />
          <WorkflowMap
            confirmLabel={hasPendingRuns ? 'Add to queue' : 'Run'}
            onConfirm={async () => {
              setIsMapOpen(false);
              if (hasPendingRuns && !await confirmDialog(
                "A task is already running. Add this sequence to the execution queue?",
                { title: 'Queue this run?', confirmLabel: 'Add to queue' })) {
                return;
              }
              runSequence();
            }}
            isOpen={isMapOpen}
            onClose={() => setIsMapOpen(false)}
            fetchExpansion={fetchExpansion}
          />
        </div>

        </div>
      </div>
    </div>
  );
}
