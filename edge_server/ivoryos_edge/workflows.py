"""Saved-workflow storage, versioning, link resolution and expansion.

This is the single source of truth for what a `Library Workflows` block means. Both the live
dispatch path (`create_run`) and the dry-run preview endpoint (`/api/workflows/expand`) call
`expand_workflow_blocks` here, deliberately — the preview exists to tell a user what hardware is
about to do, so it must be produced by the same code that actually produces the run. Mirroring
this logic client-side would let the two drift, and a drifted preview is worse than no preview.

Storage (Edge): the database is the store, the JSON files are its mirror.

    saved_workflows           one row per workflow: the head body, its version, tags
    saved_workflow_versions   immutable snapshots, append-only, never cascaded away

    workflows/{name}.json               the head, mirrored on every save — unchanged format
    workflows/.versions/{name}/{n}.json snapshots, mirrored on every save

Both halves earn their keep. The database is what makes the library cheap to query: listing it is
one statement instead of a file read per workflow plus one per version, tags stop living in a
side-car that can drift from the files beside it, and a save is a transaction rather than two
writes that can half-succeed. The files are how a workflow arrives from *outside* this process —
dropped in by hand, synced down from Cloud, restored from git — which is a capability this module
has always had and deliberately keeps.

So reconciliation runs on read, not once at startup: a file that has appeared is imported, one
that has changed becomes the new head (without appending a version — only `save_version` does
that), and one that has been removed takes its head row with it. The recorded mtime/size make the
common case a stat rather than a re-parse. An out-of-band edit to the head does not touch the
snapshots, exactly as hand-editing the head file never touched `.versions/` before.

The head body carries three metadata keys (`version`, `body_hash`, `updated_at`). They are
additive; a workflow saved before versioning existed is adopted as v1 the first time it is seen.
"""

import hashlib
import itertools
import json
import os
import re
import time
from contextlib import contextmanager

from sqlalchemy import select

from ivoryos_edge import expressions
from ivoryos_edge.models import SavedWorkflow, SavedWorkflowVersion, sync_session

# The synthetic instrument name a saved workflow is exposed under in the Designer toolbox. Kept in
# one place because frontend, dispatch and cycle detection all have to agree on the exact string.
LIBRARY_INSTRUMENT = "Library Workflows"

# How deep a chain of linked workflows may nest (A links B links C = depth 2). A cap rather than
# unlimited recursion because a deep chain is almost always a modelling mistake, and an unbounded
# expansion here turns into an unbounded step list on real hardware.
MAX_LINK_DEPTH = 3

VERSIONS_DIRNAME = ".versions"

# Tags live here rather than inside the workflow body, deliberately. The body is content-hashed to
# decide whether a save is a real edit, so folding tags in would make re-filing a workflow look like
# a protocol change and burn a version — and would mean a pinned reference to v3 carried v3's tags
# forever. Tags are how people *find* a protocol; they are not part of what it does.
META_FILENAME = ".meta.json"

MAX_TAGS = 24
MAX_TAG_LENGTH = 40

# Block keys that change on every save without changing meaning — `formatBlocks` in the Designer
# regenerates a random `uuid` each time it serialises. Hashing them would make every save look like
# a real edit and defeat the whole point of content-hashing.
_VOLATILE_BLOCK_KEYS = ("id", "uuid")


class WorkflowError(Exception):
    """Base for every rejection this module raises. Callers turn these into 4xx responses."""


class WorkflowNotFound(WorkflowError):
    pass


class WorkflowCycleError(WorkflowError):
    pass


class WorkflowDepthError(WorkflowError):
    pass


class InvalidWorkflowName(WorkflowError):
    pass


# --- naming -------------------------------------------------------------------------------------

# A workflow name becomes a path segment, and it arrives from a URL path parameter, so it has to be
# validated before it is ever joined onto WORKFLOWS_DIR. A leading dot is rejected too, so a
# workflow can never collide with (or be written inside) the .versions store.
_UNSAFE_NAME = re.compile(r"[/\\\x00]")


def validate_name(name):
    if not isinstance(name, str) or not name.strip():
        raise InvalidWorkflowName("Workflow name must be a non-empty string")
    if name in (".", "..") or name.startswith("."):
        raise InvalidWorkflowName(f"Invalid workflow name: {name!r}")
    if _UNSAFE_NAME.search(name):
        raise InvalidWorkflowName(
            f"Invalid workflow name {name!r}: cannot contain '/', '\\' or null bytes"
        )
    return name


def workflow_path(workflows_dir, name):
    return os.path.join(workflows_dir, f"{validate_name(name)}.json")


def _versions_dir(workflows_dir, name):
    return os.path.join(workflows_dir, VERSIONS_DIRNAME, validate_name(name))


def _version_path(workflows_dir, name, version):
    return os.path.join(_versions_dir(workflows_dir, name), f"{int(version)}.json")


# --- block helpers ------------------------------------------------------------------------------

def block_method(block):
    """The called thing, across both shapes. Saved JSON uses `action`; a live run payload uses
    `method`. Every reader here has to tolerate both."""
    return block.get("method") or block.get("action")


def block_instrument(block):
    return block.get("instrument") or block.get("module")


def is_library_block(block):
    return block_instrument(block) == LIBRARY_INSTRUMENT


def block_ref(block):
    """The resolved reference on a link block: {version, body_hash, mode}.

    Absent on blocks written before versioning shipped, and on copies (a copy has no reference at
    all — its blocks are inlined). An absent ref resolves against the head, preserving exactly the
    old late-binding behaviour for already-saved workflows.
    """
    ref = block.get("ref")
    return dict(ref) if isinstance(ref, dict) else {}


# --- disabled steps -----------------------------------------------------------------------------
#
# A step switched off in the Designer is saved with `disabled: true` (the key IvoryOS Classic
# uses; `isHidden` is the canvas's own name for it, accepted in case one is posted as it is). It
# stays in the body, and in its hash, so switching a step off or on is an edit and a version. It is
# not part of what the workflow does: it is never run, it asks for no value, and what it would
# have saved is, to the steps after it, a name nothing saves (issue 123).
#
# The pages leave disabled steps out before they build a run, but the edge is the last line: a
# link runs another workflow's saved steps, which no page sent. So `expand_workflow_blocks`, the
# one way steps reach the queue, drops them itself, and `workflow_io` and the validator read a
# body without them. shared-ui `activeBlocks` (workflowBody.ts) is the same rule; both are held to
# tests/fixtures/disabled_steps.json.

_CONSTRUCT_END = {"If": "End_If", "While": "End_While"}
_FLOW_CONTROL = ("Flow_Control", "Flow Control")


def _flow_method(block):
    if not isinstance(block, dict) or block_instrument(block) not in _FLOW_CONTROL:
        return ""
    return str(block_method(block) or "")


def disabled_indexes(blocks):
    """The positions in one list of steps that are switched off.

    A disabled If or While takes its whole block with it, through the matching End: the steps
    inside cannot run without the test that guards them, and an End left behind matches nothing.
    An Else or an End is not switched off by itself, so the flag on one is ignored. An If or While
    that nothing closes is only itself.
    """
    blocks = list(blocks or [])
    off = set()
    index = 0
    while index < len(blocks):
        block = blocks[index]
        method = _flow_method(block)
        flagged = isinstance(block, dict) and bool(block.get("disabled") or block.get("isHidden"))
        if not flagged or method in ("Else", "End_If", "End_While"):
            index += 1
            continue
        last = index
        closer = _CONSTRUCT_END.get(method)
        if closer:
            depth = 0
            for later in range(index + 1, len(blocks)):
                other = _flow_method(blocks[later])
                if other == method:
                    depth += 1
                elif other == closer:
                    if depth == 0:
                        last = later
                        break
                    depth -= 1
        off.update(range(index, last + 1))
        index = last + 1
    return off


def active_blocks(blocks):
    """The steps of one list that are switched on, in order: what runs."""
    blocks = list(blocks or [])
    off = disabled_indexes(blocks)
    return [block for index, block in enumerate(blocks) if index not in off] if off else blocks


def iter_blocks(body):
    """Every block in a saved body, in execution order, regardless of phase. Disabled steps
    included: a link someone switched off is still a link when it is switched back on, so the
    link graph (loops, what uses what, delete checks) counts it."""
    for phase_key in ("prep", "script", "cleanup"):
        blocks = body.get(phase_key)
        if phase_key == "script" and not blocks:
            blocks = body.get("sequence")
        for block in (blocks or []):
            yield block


def link_targets(body):
    """Names of workflows this body links to, deduplicated, in first-seen order."""
    seen = []
    for block in iter_blocks(body):
        if is_library_block(block):
            name = block_method(block)
            if name and name not in seen:
                seen.append(name)
    return seen


# --- hashing ------------------------------------------------------------------------------------

def canonical_body(body):
    """The semantic content of a workflow — what two saves have to differ in to count as an edit."""
    def clean(blocks):
        return [
            {k: v for k, v in (block or {}).items() if k not in _VOLATILE_BLOCK_KEYS}
            for block in (blocks or [])
        ]

    return {
        "description": body.get("description", "") or "",
        "prep": clean(body.get("prep")),
        "script": clean(body.get("script") or body.get("sequence")),
        "cleanup": clean(body.get("cleanup")),
    }


def body_hash(body):
    payload = json.dumps(canonical_body(body), sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


# --- version store ------------------------------------------------------------------------------

# --- storage ------------------------------------------------------------------------------------
#
# The database is the source of truth; the JSON files are kept in step on every write.
#
# Both, rather than either alone, because they do different jobs. The files are how a workflow
# gets in from *outside* -- dropped in by hand, synced down from Cloud, committed to git -- and
# `ensure_versioned` has always existed to adopt one. The DB is what makes everything else sane:
# listing the library stops being one file read per workflow plus one per version, tags stop
# living in a side-car that can drift from the files beside it, and a save becomes one transaction
# instead of two writes that can half-succeed.
#
# The rule is one-directional and worth keeping that way: a write lands in the DB first and then
# mirrors to disk; a read comes from the DB, importing from disk first if the DB has never seen
# that name. Disk never overwrites a name the DB already knows -- otherwise a stale file left by
# an older build could silently roll a workflow back.


@contextmanager
def _db():
    session = sync_session()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def _head_row(session, name):
    return session.get(SavedWorkflow, validate_name(name))


def _version_row(session, name, version):
    return session.execute(
        select(SavedWorkflowVersion).where(
            SavedWorkflowVersion.name == name,
            SavedWorkflowVersion.version == int(version),
        )
    ).scalar_one_or_none()


def _db_versions(session, name):
    rows = session.execute(
        select(SavedWorkflowVersion.version).where(SavedWorkflowVersion.name == name)
    ).scalars()
    return sorted(int(v) for v in rows)


def _disk_names(workflows_dir):
    try:
        return sorted(
            f[:-5] for f in os.listdir(workflows_dir)
            if f.endswith(".json") and not f.startswith(".")
        )
    except OSError:
        return []


def _disk_versions(workflows_dir, name):
    try:
        entries = os.listdir(_versions_dir(workflows_dir, name))
    except OSError:
        return []
    versions = []
    for entry in entries:
        if entry.endswith(".json"):
            try:
                versions.append(int(entry[:-5]))
            except ValueError:
                continue
    return sorted(versions)


def _read_json(path):
    with open(path, "r") as fp:
        return json.load(fp)


def _file_stat(path):
    try:
        st = os.stat(path)
        return float(st.st_mtime), int(st.st_size)
    except OSError:
        return None


def _sync_from_disk(session, workflows_dir, name):
    """Reconcile one workflow's DB row with its mirror file. Returns the head row, or None.

    The DB is the query surface, but the file stays authoritative for existence and content,
    because things outside this process write it: a workflow dropped in by hand, synced down from
    Cloud, restored from git, or hand-edited. That is a documented capability (the expander
    defends itself against a file that has gone cyclic behind the API's back), so "the DB already
    knows this name" is not a reason to stop looking at the file.

    Cheap in the common case: the recorded mtime/size are compared first, and only a file that
    actually moved is re-read and re-hashed.
    """
    row = _head_row(session, name)
    path = workflow_path(workflows_dir, name)
    stat = _file_stat(path)

    if stat is None:
        # Deleted behind the API's back. The head goes with it; snapshots stay, as ever.
        if row is not None:
            session.delete(row)
            session.flush()
        return None

    if row is not None and (row.file_mtime, row.file_size) == stat:
        return row

    try:
        file_body = _read_json(path)
    except (OSError, ValueError) as e:
        raise WorkflowError(f"Workflow '{name}' could not be read: {e}")
    if not isinstance(file_body, dict):
        raise WorkflowError(f"Workflow '{name}' is not a JSON object")

    file_hash = body_hash(file_body)

    if row is not None:
        if row.body_hash != file_hash:
            # Same reconciliation the old code got for free by reading the file every time.
            row.body = file_body
            row.body_hash = file_hash
            row.updated_at = float(file_body.get("updated_at") or time.time())
            try:
                row.version = int(file_body.get("version") or row.version)
            except (TypeError, ValueError):
                pass
        row.file_mtime, row.file_size = stat
        session.flush()
        return row

    # First sight of this name: bring its snapshots across too, and adopt a pre-versioning
    # workflow as v1.
    body = dict(file_body)
    body.setdefault("version", 1)
    body.setdefault("body_hash", file_hash)
    body.setdefault("updated_at", time.time())

    snapshots = {}
    for version in _disk_versions(workflows_dir, name):
        try:
            snapshots[version] = _read_json(_version_path(workflows_dir, name, version))
        except (OSError, ValueError):
            continue
    if not snapshots:
        snapshots = {int(body["version"]): body}

    for version, snap in sorted(snapshots.items()):
        if _version_row(session, name, version) is not None:
            continue
        session.add(SavedWorkflowVersion(
            name=name,
            version=int(version),
            body=snap,
            body_hash=str(snap.get("body_hash") or body_hash(snap)),
            updated_at=float(snap.get("updated_at") or time.time()),
            note=snap.get("note"),
            author=snap.get("author"),
        ))

    row = SavedWorkflow(
        name=name,
        version=int(body.get("version") or max(snapshots)),
        body=body,
        body_hash=str(body.get("body_hash") or file_hash),
        updated_at=float(body.get("updated_at") or time.time()),
        tags=normalise_tags((read_meta(workflows_dir).get(name) or {}).get("tags")),
        file_mtime=stat[0],
        file_size=stat[1],
    )
    session.add(row)
    session.flush()
    return row


def list_workflow_names(workflows_dir):
    with _db() as session:
        known = set(session.execute(select(SavedWorkflow.name)).scalars().all())
        # The union, not just what is on disk: a file deleted behind the API's back has no name
        # left to iterate, so reconciling only disk names would leave its row (and its tags) in
        # the library forever.
        for name in sorted(known | set(_disk_names(workflows_dir))):
            try:
                _sync_from_disk(session, workflows_dir, name)
            except WorkflowError:
                continue  # one unreadable file shouldn't take the whole library down
        names = session.execute(select(SavedWorkflow.name)).scalars().all()
    return sorted(names)


def read_head(workflows_dir, name):
    with _db() as session:
        row = _sync_from_disk(session, workflows_dir, name)
        if row is None:
            raise WorkflowNotFound(f"Workflow '{name}' not found")
        return dict(row.body)


def list_versions(workflows_dir, name):
    with _db() as session:
        _sync_from_disk(session, workflows_dir, name)
        return _db_versions(session, name)


def ensure_versioned(workflows_dir, name):
    """Adopt a pre-versioning workflow as v1, idempotently.

    Still the name every reader calls, even though adoption now happens inside the import: the
    contract ("give me the head, whatever state it was left in") has not changed, and a caller
    that only wants the body should not have to know whether it came from disk or the DB.
    """
    return read_head(workflows_dir, name)


def head_version(workflows_dir, name):
    with _db() as session:
        row = _sync_from_disk(session, workflows_dir, name)
        if row is None:
            raise WorkflowNotFound(f"Workflow '{name}' not found")
        return int(row.version or 1)


def read_version(workflows_dir, name, version=None):
    """Load an exact version, or the head when `version` is None.

    A pinned reference to a version that no longer exists is an error, never a silent fallback to
    head -- the whole point of pinning is that the run is reproducible, so quietly substituting
    different steps would be the one unacceptable outcome.
    """
    if version is None:
        return read_head(workflows_dir, name)

    with _db() as session:
        _sync_from_disk(session, workflows_dir, name)
        row = _version_row(session, name, version)
        if row is None:
            available = _db_versions(session, name)
            raise WorkflowNotFound(
                f"Workflow '{name}' has no version {version} "
                f"(available: {', '.join(str(v) for v in available) or 'none'})"
            )
        return dict(row.body)


# --- change notices -----------------------------------------------------------------------------
# Who to tell when a saved workflow is added, changed, re-tagged or deleted. The server registers
# the page socket's `workflows` topic here (live.py), so an open Designer's toolbox follows changes
# made anywhere: a save from either app, a push from Cloud, an accepted proposal, a delete. Told
# from the store itself rather than from each route, so a new way of writing a workflow cannot
# forget to. A file changed by hand on disk is noticed on the next read and announced by nothing.
_change_listeners = []


def on_change(listener):
    """Call `listener()` after every write that changes what the workflows are."""
    _change_listeners.append(listener)


def _changed():
    for listener in list(_change_listeners):
        try:
            listener()
        except Exception as e:
            print(f"Could not announce a workflow change: {e}")


def _write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as fp:
        json.dump(data, fp, indent=4)


def _mirror_to_disk(workflows_dir, name, body, version):
    """Keep the on-disk copy in step. Never fatal: the DB write has already committed, so a failed
    mirror is a degraded export, not a lost workflow."""
    try:
        _write_json(_version_path(workflows_dir, name, version), body)
        _write_json(workflow_path(workflows_dir, name), body)
    except OSError as e:
        print(f"Workflow '{name}' saved, but its on-disk mirror failed: {e}")


def save_version(workflows_dir, name, body, note=None, author=None):
    """Append-only save. Returns (body, version, created).

    `created` is False when the incoming body is semantically identical to the head -- people hit
    save reflexively, and a no-op save must not burn a version number or invent a fake edit in the
    history.
    """
    validate_name(name)
    body = dict(body)
    incoming_hash = body_hash(body)

    with _db() as session:
        row = _sync_from_disk(session, workflows_dir, name)

        if row is not None and row.body_hash == incoming_hash:
            return dict(row.body), int(row.version), False

        existing = _db_versions(session, name)
        version = (max(existing) + 1) if existing else 1
        body["version"] = version
        body["body_hash"] = incoming_hash
        body["updated_at"] = time.time()
        if note:
            body["note"] = note
        if author:
            body["author"] = author
        # The deck this version was written against, beside note/author: metadata, not content,
        # so `body_hash` ignores it and re-saving on a newer deck is not a new version.
        from . import deck
        if deck.current_version() is not None:
            body["deck_version"] = deck.current_version()

        session.add(SavedWorkflowVersion(
            name=name,
            version=version,
            body=body,
            body_hash=incoming_hash,
            updated_at=body["updated_at"],
            note=note,
            author=author,
        ))
        if row is None:
            row = SavedWorkflow(name=name, tags=[])
            session.add(row)
        row.version = version
        row.body = body
        row.body_hash = incoming_hash
        row.updated_at = body["updated_at"]

        # Mirror inside the transaction so the stat we record is the stat of the file we just
        # wrote. Recording it afterwards would leave the row looking stale and make the very next
        # read re-parse the file it had itself produced.
        _mirror_to_disk(workflows_dir, name, body, version)
        stat = _file_stat(workflow_path(workflows_dir, name))
        if stat is not None:
            row.file_mtime, row.file_size = stat

    # After the commit, so whoever is told and reads it back finds the new version. A save that
    # changed nothing returned above and is not announced.
    _changed()
    return body, version, True


def delete_workflow(workflows_dir, name):
    """Remove the head. Version snapshots are deliberately kept -- a finished run may still
    reference one, and that provenance is the reason the store exists."""
    with _db() as session:
        row = _sync_from_disk(session, workflows_dir, name)
        if row is None:
            raise WorkflowNotFound(f"Workflow '{name}' not found")
        session.delete(row)

    try:
        os.remove(workflow_path(workflows_dir, name))
    except OSError:
        pass
    _write_meta_mirror(workflows_dir)
    _changed()


# --- tags ---------------------------------------------------------------------------------------

def read_meta(workflows_dir):
    """The on-disk tag side-car. Only read during import now -- the DB holds tags once a workflow
    is known -- but still written, so the files remain a complete export."""
    try:
        with open(os.path.join(workflows_dir, META_FILENAME), "r") as fp:
            data = json.load(fp)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_meta_mirror(workflows_dir):
    with _db() as session:
        rows = session.execute(select(SavedWorkflow)).scalars().all()
        meta = {r.name: {"tags": list(r.tags or [])} for r in rows if r.tags}
    try:
        _write_json(os.path.join(workflows_dir, META_FILENAME), meta)
    except OSError as e:
        print(f"Tag mirror could not be written: {e}")


def normalise_tags(tags):
    """Trim, drop blanks, dedupe case-insensitively (keeping the first spelling), and cap.

    Case-insensitive deduping matters because "Screening" and "screening" filing a workflow into
    two different buckets is exactly the kind of quiet mess that makes tagging useless.
    """
    out = []
    seen = set()
    for tag in (tags or []):
        if not isinstance(tag, str):
            continue
        cleaned = " ".join(tag.split())[:MAX_TAG_LENGTH].strip()
        if not cleaned:
            continue
        key = cleaned.casefold()
        if key in seen:
            continue
        seen.add(key)
        out.append(cleaned)
        if len(out) >= MAX_TAGS:
            break
    return out


def get_tags(workflows_dir, name):
    with _db() as session:
        row = _sync_from_disk(session, workflows_dir, name)
        return normalise_tags(row.tags if row is not None else [])


def set_tags(workflows_dir, name, tags):
    """Replace a workflow's tags. Returns the normalised list actually stored."""
    cleaned = normalise_tags(tags)
    with _db() as session:
        row = _sync_from_disk(session, workflows_dir, name)
        if row is None:
            raise WorkflowNotFound(f"Workflow '{name}' not found")
        row.tags = cleaned
    _write_meta_mirror(workflows_dir)
    _changed()
    return cleaned


def all_tags(workflows_dir):
    """Every tag in use, deduped case-insensitively, alphabetical -- the Library's filter bar."""
    list_workflow_names(workflows_dir)  # pick up anything newly dropped on disk
    with _db() as session:
        rows = session.execute(select(SavedWorkflow.tags)).scalars().all()
    collected = []
    for tags in rows:
        collected.extend(tags or [])
    return sorted(normalise_tags(collected), key=str.casefold)


# --- dependency graph ---------------------------------------------------------------------------

def dependents(workflows_dir, name, bodies=None):
    """Names of saved workflows that *link* to `name` and would therefore change if it is edited.

    Copies are invisible here by design: an inlined copy has no reference to follow, which is
    precisely why copy is the safe default.
    """
    out = []
    for candidate in list_workflow_names(workflows_dir):
        if candidate == name:
            continue
        try:
            body = (bodies or {}).get(candidate) or read_head(workflows_dir, candidate)
        except WorkflowError:
            continue
        if name in link_targets(body):
            out.append(candidate)
    return out


# --- link map -----------------------------------------------------------------------------------
# What a workflow uses, all the way down, and what uses it, all the way up (issues 111 and 112).
#
# `dependents` above reads one hop, from the newest saved bodies. That is enough to refuse a
# delete, and wrong for everything else: workflow 3 links workflow 2, which links workflow 1, and
# an edit to workflow 1 is news for workflow 3. So the save warning, the Library's "used by" tag,
# the chain a person browses and the "a workflow you use has changed" notice all read the one walk
# here, and cannot disagree.
#
# The walk follows links the way a run resolves them (`expand_workflow_blocks`): a pinned link is
# read at the version it is pinned to, so what it finds below is what that version links, not
# what the newest one does. It describes; it expands nothing and decides nothing about a run.


class _Bodies:
    """Saved bodies read at most once each, for one question about the links."""

    def __init__(self, workflows_dir, heads=None):
        self.dir = workflows_dir
        self._heads = dict(heads or {})
        self._versions = {}

    def read(self, name, version):
        return self.head(name) if version is None else self.at(name, version)

    def head(self, name):
        if name not in self._heads:
            try:
                self._heads[name] = read_head(self.dir, name)
            except WorkflowError:
                self._heads[name] = None
        return self._heads[name] or None

    def at(self, name, version):
        head = self.head(name)
        if head is not None and _as_version(head.get("version")) == version:
            return head
        key = (name, version)
        if key not in self._versions:
            try:
                self._versions[key] = read_version(self.dir, name, version)
            except WorkflowError:
                self._versions[key] = None
        return self._versions[key]


def _as_version(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _step_count(body):
    return sum(1 for _ in iter_blocks(body or {}))


def link_refs(body):
    """The links a body holds itself, one entry per workflow and version it names, in the order
    first met: `{name, mode, version, count}`. `version` is None for a link that follows the
    newest saved version (mode "latest", or a link written before versions existed)."""
    found = {}
    for block in iter_blocks(body or {}):
        if not is_library_block(block):
            continue
        name = block_method(block)
        if not name:
            continue
        ref = block_ref(block)
        version = None if ref.get("mode") == "latest" else _as_version(ref.get("version"))
        entry = found.setdefault((name, version), {
            "name": name,
            "mode": "latest" if version is None else "pinned",
            "version": version,
            "count": 0,
        })
        entry["count"] += 1
    return list(found.values())


def _uses(store, body, stack, describe=None):
    """The workflows `body` links, each with the ones it links in turn.

    A node says which version runs (`version`), the newest saved one (`head_version`) and whether
    the first is older (`behind`). `missing` marks a link nothing can be read for, `cycle` one that
    leads back to a workflow already on the way down; neither is followed further.
    """
    nodes = []
    for ref in link_refs(body):
        name = ref["name"]
        head = store.head(name)
        head_version = (_as_version(head.get("version")) or 1) if head is not None else None
        node = {
            "name": name,
            "mode": ref["mode"],
            "version": ref["version"] if ref["version"] is not None else head_version,
            "head_version": head_version,
            "count": ref["count"],
        }
        if name in stack:
            node["cycle"] = True
            nodes.append(node)
            continue
        resolved = head if ref["version"] is None else store.at(name, ref["version"])
        if resolved is None:
            node["missing"] = True
            nodes.append(node)
            continue
        node["behind"] = bool(
            ref["version"] is not None and head_version is not None and ref["version"] < head_version
        )
        node["steps"] = _step_count(resolved)
        node["updated_at"] = float(resolved.get("updated_at") or 0) * 1000
        if describe is not None:
            node.update(describe(name, resolved) or {})
        node["uses"] = _uses(store, resolved, tuple(stack) + (name,), describe)
        nodes.append(node)
    return nodes


def link_changes(uses, since=None):
    """What has happened to the workflows in a `uses` tree that its owner should be told about.

    One entry per workflow, nearest first, each with the path it is reached by (`via`):

    - `behind`: it has a newer saved version than the one that runs. Nothing changed for the owner,
      which is the point of a pin; it is told so it can decide to update.
    - `followed`: the link follows the newest version, and that was saved after the owner was
      (`since`, seconds). The owner runs the new steps without having been edited.
    - `missing`: the workflow, or the version pinned, no longer exists.
    - `loop`: it leads back to a workflow already on the way down, so this one will not run. First
      of all, however deep: the others are news, this one stops the work.
    """
    out = []
    seen = set()

    def walk(nodes, via):
        deeper = []
        for node in nodes:
            kind = None
            if node.get("cycle"):
                kind = "loop"
            elif node.get("missing"):
                kind = "missing"
            elif node.get("behind"):
                kind = "behind"
            elif node.get("mode") == "latest" and since and (node.get("updated_at") or 0) > since * 1000:
                kind = "followed"
            key = (kind, node["name"], node.get("version"), node.get("head_version"))
            if kind and key not in seen:
                seen.add(key)
                out.append({
                    "kind": kind,
                    "name": node["name"],
                    "via": list(via),
                    "mode": node.get("mode"),
                    "version": node.get("version"),
                    "head_version": node.get("head_version"),
                })
            deeper.append((node.get("uses") or [], via + (node["name"],)))
        # Level by level, so a workflow reached two ways is reported by its shorter path.
        for children, path in deeper:
            walk(children, path)

    walk(uses or [], ())
    out.sort(key=lambda change: change["kind"] != "loop")
    return out


def _paths_to(nodes, name, trail=()):
    """Every way down a `uses` tree to `name`: (the nodes passed on the way, the node itself)."""
    for node in nodes or []:
        if node["name"] == name:
            yield trail, node
        yield from _paths_to(node.get("uses"), name, trail + (node,))


def _users_of(name, trees, store):
    """Who is affected by `name`, from every workflow's own `uses` tree.

    Returns (flat list, tree). The list has one entry per user, direct ones first:
    `{name, version, direct, via, follows, versions}`, where `via` is the workflows between it and
    `name`, `follows` says a link on the way follows the newest version (so a save of `name` is
    what it runs next) and `versions` the versions it is pinned to otherwise. The tree is the same
    read upward for the map: the workflows linking `name`, each with the ones linking it.
    """
    flat = []
    roots = []

    def child(siblings, key, make):
        for node in siblings:
            if (node["name"], node.get("version")) == key:
                return node
        node = make()
        siblings.append(node)
        return node

    for user, tree in trees.items():
        if user == name:
            continue
        paths = list(_paths_to(tree, name))
        if not paths:
            continue
        user_head = store.head(user) or {}
        user_version = _as_version(user_head.get("version")) or 1
        shortest = min(paths, key=lambda p: len(p[0]))
        flat.append({
            "name": user,
            "version": user_version,
            "direct": any(not trail for trail, _ in paths),
            "via": [n["name"] for n in shortest[0]],
            "follows": any(target.get("mode") == "latest" for _, target in paths),
            "versions": sorted({
                target["version"] for _, target in paths
                if target.get("mode") != "latest" and target.get("version") is not None
            }),
        })

        for trail, target in paths:
            # From `name` upward: whoever holds the link to it, then whoever links that, up to the
            # user itself. Each node records how it links the one below it.
            chain = [{"name": user, "version": user_version, "head_version": user_version}] + [
                {"name": n["name"], "version": n.get("version"), "head_version": n.get("head_version")}
                for n in trail
            ]
            links = list(trail) + [target]
            siblings = roots
            for holder, held in zip(reversed(chain), reversed(links)):
                node = child(siblings, (holder["name"], holder["version"]), lambda: {
                    **holder,
                    "link": {"mode": held.get("mode"), "version": held.get("version"),
                             "behind": bool(held.get("behind"))},
                    "used_by": [],
                })
                siblings = node["used_by"]

    flat.sort(key=lambda u: (not u["direct"], len(u["via"]), u["name"].casefold()))
    return flat, roots


def link_overview(workflows_dir, bodies=None, leaves_of=None):
    """For every saved workflow at once: `{name: {uses, users, changes, io}}`.

    The Library's listing reads this, so each row can count everyone a change to it reaches and
    say when something it uses has changed, without a request per row. `io` is `workflow_io`: what
    the Designer's toolbox gives a step that links it.
    """
    names = list_workflow_names(workflows_dir)
    store = _Bodies(workflows_dir, bodies)
    trees = {}
    for name in names:
        head = store.head(name)
        trees[name] = _uses(store, head, (name,)) if head is not None else []
    out = {}
    for name in names:
        head = store.head(name) or {}
        users, _ = _users_of(name, trees, store)
        out[name] = {
            "uses": trees[name],
            "users": users,
            "changes": link_changes(trees[name], since=float(head.get("updated_at") or 0) or None),
            "io": workflow_io(head, store.read, leaves_of, (name,)),
        }
    return out


def users(workflows_dir, name, bodies=None):
    """Every saved workflow a change to `name` reaches, direct or through others (see `_users_of`)."""
    validate_name(name)
    store = _Bodies(workflows_dir, bodies)
    trees = {}
    for other in list_workflow_names(workflows_dir):
        if other == name:
            continue
        head = store.head(other)
        if head is not None:
            trees[other] = _uses(store, head, (other,))
    return _users_of(name, trees, store)[0]


def link_map(workflows_dir, name=None, body=None, version=None, describe=None, leaves_of=None):
    """One workflow's place among the others: what it uses (down) and what uses it (up), and for it
    and each workflow it uses, what it asks for and what it saves (`workflow_io`).

    `body` is the workflow as it is being edited, saved or not; without it the saved one is read,
    at `version` or the newest. `describe(name, body) -> dict` adds to each node (the server adds
    whether it still runs on this deck). Raises WorkflowNotFound when there is neither a body nor
    a saved workflow of that name.
    """
    store = _Bodies(workflows_dir)
    saved = None
    if name:
        validate_name(name)
        saved = store.head(name)
    if body is None:
        if not name:
            raise WorkflowError("A workflow name or a body is needed")
        body = read_version(workflows_dir, name, version)

    head_version = (_as_version(saved.get("version")) or 1) if saved is not None else None
    stack = (name,) if name else ()

    def described(node_name, node_body):
        return {**workflow_io(node_body, store.read, leaves_of, (node_name,)),
                **((describe(node_name, node_body) if describe else None) or {})}

    uses = _uses(store, body, stack, described)

    users_flat, used_by = [], []
    if saved is not None:
        trees = {}
        for other in list_workflow_names(workflows_dir):
            if other == name:
                continue
            other_head = store.head(other)
            if other_head is not None:
                trees[other] = _uses(store, other_head, (other,))
        users_flat, used_by = _users_of(name, trees, store)

    return {
        "name": name or "",
        "saved": saved is not None,
        "version": _as_version(body.get("version")) if body.get("version") else None,
        "head_version": head_version,
        "steps": _step_count(body),
        **workflow_io(body, store.read, leaves_of, stack),
        "uses": uses,
        "used_by": used_by,
        "users": users_flat,
        # Against when the saved workflow was last saved: a link that follows the newest version
        # has changed what this runs if its target was saved after that.
        "changes": link_changes(uses, since=float((saved or {}).get("updated_at") or 0) or None),
    }


def find_cycle(workflows_dir, name, body):
    """Detect a link cycle reachable from `name`, using `body` as the (possibly unsaved) content of
    `name` itself. Returns the offending path, e.g. ['wash', 'rinse', 'wash'], or None.

    Graph-wide rather than self-reference-only: hiding the current workflow from the toolbox stops
    A->A but does nothing about A->B->C->A, which the old expander accepted at save time and then
    broke at runtime.
    """
    validate_name(name)

    def visit(current, current_body, path, visiting):
        for target in link_targets(current_body):
            if target in visiting:
                return path + [target]
            try:
                target_body = read_head(workflows_dir, target)
            except WorkflowError:
                # A dangling link is a real problem, but it is not a cycle; save_workflow reports
                # it separately so the two failures don't get conflated in the error message.
                continue
            found = visit(target, target_body, path + [target], visiting | {target})
            if found:
                return found
        return None

    return visit(name, body, [name], {name})


def missing_links(workflows_dir, body):
    """Link targets in `body` that don't exist on disk."""
    return [
        target for target in link_targets(body)
        if not os.path.exists(workflow_path(workflows_dir, target))
    ]


# --- inputs and outputs -------------------------------------------------------------------------
# What a workflow asks for and what it saves, its links included: what a step linking it can be
# given, and which names later steps can read. Read off the saved steps the way a run binds them
# (queue.py): a name read before anything saves it is an input, a link's outputs are its own steps'
# under the names the link gives them, and a name saved twice is one output.

FLOW_CONTROL = ("Flow_Control", "Flow Control")


def _references(value):
    """The `#name`s `value` reads, at any depth."""
    if isinstance(value, str):
        name = value.strip()[1:].strip() if value.strip().startswith("#") else ""
        return [name] if name else []
    if isinstance(value, dict):
        return [n for k, v in value.items() if not str(k).startswith("_") for n in _references(v)]
    if isinstance(value, list):
        return [n for v in value for n in _references(v)]
    return []


def _saved_fields(block):
    """What a step saves: `[(name, path)]`, `path` a field of its result, or None with `index` for
    a name given by position. For a link, `path` is the linked workflow's own name for it."""
    bindings = block.get("return_bindings") or block.get("returnBindings")
    if isinstance(bindings, list) and bindings:
        return [(str(b.get("var") or "").strip(), b.get("path") or "") for b in bindings if isinstance(b, dict)]
    names = [n.strip() for n in str(block.get("return") or block.get("returnVar") or "").split(",")]
    return [(n, i) for i, n in enumerate(n for n in names if n)]


def link_renames(block):
    """The outputs a link saves under another name: `{name in the workflow: name here}`."""
    return {
        path: name for name, path in _saved_fields(block)
        if isinstance(path, str) and path and name and name != path
    }


def workflow_io(body, read, leaves_of=None, _stack=()):
    """`{inputs, open, outputs}` of one saved body.

    - `inputs`: the values a step linking it fills in, `{name, type, main}`. `main` is False for one
      only its prep or cleanup reads, which a workflow used as a step does not run.
    - `open`: names a workflow it links reads and nothing here supplies, `{name, via}`. They cannot
      be given on the step; the run asks for them.
    - `outputs`: the names its main steps save, `{path, type, numeric, via}`, in the order first
      saved. `via` is the chain of links a name comes up through, empty for its own steps. The same
      shape as a method's `return_paths`, which is what a linked step is given.

    `read(name, version)` returns a linked workflow's body, or None; `leaves_of(instrument, method)`
    a method's `return_paths`, for the types.
    """
    def phase(key):
        # Without its disabled steps: one asks for nothing, and what it would have saved is an
        # input of the steps after it that read it.
        return active_blocks((body.get(key) or body.get("sequence") if key == "script" else body.get(key)) or [])

    def walk(phases):
        inputs, opened, outputs, saved = {}, {}, {}, set()
        for block in (b for key in phases for b in phase(key)):
            args = block.get("args") or block.get("params") or {}
            types = block.get("arg_types") or {}
            for key, value in args.items():
                if str(key).startswith("_"):
                    continue
                for name in _references(value):
                    if name not in saved:
                        inputs.setdefault(name, {
                            # One inside a dict or an object is not of the whole argument's type.
                            "name": name, "type": (types.get(key) if isinstance(value, str) else None) or "str"})
            method = block_method(block)
            if is_library_block(block) and method and method not in _stack:
                ref = block_ref(block)
                linked = read(method, None if ref.get("mode") == "latest" else _as_version(ref.get("version")))
                if not linked:
                    continue
                inner = workflow_io(linked, read, leaves_of, tuple(_stack) + (method,))
                for wanted in [i for i in inner["inputs"] if i["main"]] + inner["open"]:
                    if wanted["name"] not in args and wanted["name"] not in saved:
                        opened.setdefault(wanted["name"], {
                            "name": wanted["name"], "via": [method] + list(wanted.get("via") or [])})
                renames = link_renames(block)
                found = [{**o, "path": renames.get(o["path"], o["path"]), "via": [method] + o["via"]}
                         for o in inner["outputs"]]
            else:
                leaves = (leaves_of(block_instrument(block), method) if leaves_of else None) or []
                found = []
                for name, at in _saved_fields(block):
                    leaf = (leaves[at] if at < len(leaves) else None) if isinstance(at, int) \
                        else next((leaf for leaf in leaves if leaf.get("path") == at), None)
                    if name:
                        found.append({
                            "path": name, "type": (leaf or {}).get("type") or "Any",
                            # Unknown is taken for a number, as Optimize takes an imported step's.
                            "numeric": bool(leaf.get("numeric")) if leaf else True, "via": []})
                if block_instrument(block) in FLOW_CONTROL and method in ("User_Input", "Set_Variable"):
                    saved.add(str(args.get("variable_name") or "").strip())
            for output in found:
                saved.add(output["path"])
                outputs[output["path"]] = output
        return inputs, opened, outputs

    main_inputs, main_open, main_outputs = walk(("script",))
    all_inputs, _, _ = walk(("prep", "script", "cleanup"))
    return {
        "inputs": [{**i, "main": True} for i in main_inputs.values()]
                  + [{**i, "main": False} for n, i in all_inputs.items() if n not in main_inputs],
        "open": [o for n, o in main_open.items() if n not in main_inputs],
        "outputs": list(main_outputs.values()),
    }


def linked_outputs(block, resolve):
    """The names a link step saves here, `resolve(name)` giving the newest body of a workflow."""
    renames = link_renames(block)

    def read(name, _version):
        try:
            return resolve(name)
        except Exception:
            return None

    name = block_method(block)
    target = read(name, None) if name else None
    if not target:
        return []
    return [renames.get(o["path"], o["path"]) for o in workflow_io(target, read, _stack=(name,))["outputs"]]


# --- expansion ----------------------------------------------------------------------------------

# Marks a `#name` the caller passed in as the caller's own while this level's renames are applied.
_CALLERS = "#\x00"


def _mark_callers(value, marked):
    """`value` with each of its `#name`s marked as the caller's (or the mark taken off again)."""
    if isinstance(value, str):
        if marked:
            return _CALLERS + value.strip()[1:] if value.strip().startswith("#") else value
        return "#" + value[len(_CALLERS):] if value.startswith(_CALLERS) else value
    if isinstance(value, dict):
        return {k: _mark_callers(v, marked) for k, v in value.items()}
    if isinstance(value, list):
        return [_mark_callers(v, marked) for v in value]
    return value


def _rename_saved(steps, renames):
    """Give the steps of a linked workflow the names its link saves their outputs under.

    A rename is the name, not a second one beside it: `rinsed` saved as `rinsed_2` leaves an
    earlier `rinsed` as it was, in the run and in its table, which is why someone renames it. So
    the steps that save it are renamed, and with them every later step of the same workflow that
    reads it (an argument, a condition, an expression, a prompt). A read before the first save is
    an input of that name, not this output, and is left alone, as is a `#name` the caller passed in.
    """
    saved = set()

    def reads(value, live):
        if isinstance(value, str) and value.strip().startswith("#"):
            name = value.strip()[1:].strip()
            return "#" + live[name] if name in live else value
        if isinstance(value, dict):
            return {k: v if str(k).startswith("_") else reads(v, live) for k, v in value.items()}
        if isinstance(value, list):
            return [reads(v, live) for v in value]
        return value

    for step in steps:
        params = step.get("params") or {}
        live = {old: new for old, new in renames.items() if old in saved}
        flow = step.get("instrument") in FLOW_CONTROL
        if live:
            params = reads(params, live)
            if flow:
                for key, value in params.items():
                    if not isinstance(value, str) or str(key).startswith("_") or key == "variable_name" \
                            or expressions.REFERENCE.fullmatch(value):  # a lone '#name' is done above
                        continue
                    text = str(params.get("type") or "auto").strip().lower() == "str"
                    if key == "condition" or (key == "value" and step.get("method") == "Set_Variable" and not text
                                              and "value" not in (params.get("_vars") or {})):
                        params[key] = expressions.rename_names(value, live)
                    else:
                        params[key] = re.sub(r"#(\w+)", lambda m: "#" + live.get(m.group(1), m.group(1)), value)

        names = [n.strip() for n in str(params.get("_return_var") or "").split(",")]
        if any(n in renames for n in names):
            params = {**params, "_return_var": ", ".join(renames.get(n, n) for n in names)}
        bindings = params.get("_return_bindings")
        if isinstance(bindings, list):
            names += [b.get("var") for b in bindings if isinstance(b, dict)]
            params = {**params, "_return_bindings": [
                {**b, "var": renames.get(b.get("var"), b.get("var"))} if isinstance(b, dict) else b
                for b in bindings]}
        if flow and step.get("method") in ("User_Input", "Set_Variable"):
            name = str(params.get("variable_name") or "").strip()
            names.append(name)
            if name in renames:
                params = {**params, "variable_name": renames[name]}
        saved.update(n for n in names if n)
        step["params"] = params
    return steps


def fill_references(value, supplied):
    """`value` with each `#name` that `supplied` has a value for replaced by it, at any depth: a
    dict's value or an object's field reads a `#name` the same way an argument does."""
    if isinstance(value, str) and value.strip().startswith("#"):
        return supplied.get(value.strip()[1:].strip(), value)
    if isinstance(value, dict):
        return {k: fill_references(v, supplied) for k, v in value.items()}
    if isinstance(value, list):
        return [fill_references(v, supplied) for v in value]
    return value


def _substitute(params, caller_params, set_variable=False):
    """Replace `#var` placeholders with the values the caller supplied for them.

    Whole-value only, matching `substitute_workflow_vars` in queue.py — an unmatched placeholder is
    left intact so it can still be resolved later from the live run context.

    A Set_Variable step's `value` that the caller supplied is marked in `_vars`, as the Configure
    page marks one it filled from the table: it is a value, and the edge must not read the
    caller's `abc` as an expression naming a variable called abc (queue.set_variable_value).
    """
    out = {key: fill_references(value, caller_params) for key, value in (params or {}).items()}
    supplied = (params or {}).get("value")
    if set_variable and isinstance(supplied, str) and supplied.startswith("#") and supplied[1:] in caller_params:
        out["_vars"] = {**(out.get("_vars") or {}), "value": supplied[1:]}
    return out


def _normalise(block):
    """Saved-JSON shape -> run-payload shape."""
    nb = dict(block)
    nb["instrument"] = block_instrument(nb)
    nb["method"] = block_method(nb)
    if "args" in nb:
        nb["params"] = nb.pop("args")
    return nb


def expand_workflow_blocks(
    sequence_list,
    workflows_dir,
    default_phase="main",
    resolved=None,
    _depth=0,
    _stack=(),
    _counter=None,
    canvas=None,
):
    """Flatten `Library Workflows` blocks into the real steps they stand for.

    Raises rather than degrading: a missing, cyclic or too-deeply-nested reference aborts the whole
    expansion. The previous implementation appended the unexpanded block on failure, which meant a
    renamed or deleted workflow dispatched a step calling an instrument literally named
    "Library Workflows" — a silent corruption discovered only once hardware was already moving.

    Pass a list as `resolved` to collect one `{name, version, body_hash, depth}` record per link
    actually followed. `create_run` persists that onto the run, so a finished run can say exactly
    which body of each subworkflow it executed.

    `canvas` names the workflow these steps are, when they are one: a link leading back to it is a
    loop. Without it L1's own steps ran although they use L2, which uses L1, as long as L2 was
    pinned to the L1 from before; the old L1 ran inside the new one. Not given for a step that
    links a workflow in order to run it (Cloud), which is no loop.
    """
    # Every expansion of a link gets its own id. Two links to the *same* workflow produce two runs
    # of steps carrying the same `_parent_workflow`, and readers that group by name alone merged
    # them into one block -- the preview showed "Suzuki coupling screen, 32 steps" where there
    # were two sixteen-step uses. A counter rather than a uuid so the same input expands to the
    # same output: the preview endpoint and the dispatch path both call this and must agree.
    if _counter is None:
        _counter = itertools.count(1)

    expanded = []

    # Nothing runs a disabled step, whoever sent it: a page that forgot to leave it out, Cloud, or
    # (below) a linked workflow's own saved steps.
    for block in active_blocks(sequence_list):
        if not is_library_block(block):
            # Normalised even though a live run payload already arrives as method/params: the
            # dry-run preview endpoint posts the *saved* shape (action/args), and without this the
            # non-library branch passed it through untouched — so every plain step in a preview
            # came back with no method and no arguments at all. A preview that quietly drops the
            # arguments is worse than no preview, since those are pump rates and volumes.
            nb = _normalise(block)
            params = dict(nb.get("params") or {})
            params.setdefault("_phase", default_phase)
            ret = block.get("returnVar") or block.get("return")
            if ret:
                params["_return_var"] = ret
            # Explicit per-field pointers into a structured return value — see
            # extract_return_values in queue.py. Carried alongside _return_var, which stays as
            # the flat positional fallback for sequences saved before pointers existed. Every
            # step reaches this branch, including ones inside a linked workflow, since the
            # library branch recurses back through here.
            ret_bindings = block.get("returnBindings") or block.get("return_bindings")
            if ret_bindings:
                params["_return_bindings"] = ret_bindings
            nb["params"] = params
            expanded.append(nb)
            continue

        name = block_method(block)
        if not name:
            raise WorkflowError("A linked workflow block is missing its workflow name")

        if name in _stack or (canvas and name == canvas):
            path = ([canvas] if canvas and name not in _stack else []) + list(_stack) + [name]
            raise WorkflowCycleError(
                "Linked workflows form a loop: " + " -> ".join(path)
                + ". A workflow cannot use itself, directly or through another."
            )
        if _depth >= MAX_LINK_DEPTH:
            raise WorkflowDepthError(
                f"Linked workflows nest more than {MAX_LINK_DEPTH} deep "
                f"({' -> '.join(list(_stack) + [name])}); inline one of them instead"
            )

        ref = block_ref(block)
        version = None if ref.get("mode") == "latest" else ref.get("version")
        body = read_version(workflows_dir, name, version)

        expected_hash = ref.get("body_hash")
        if expected_hash and body.get("body_hash") and expected_hash != body.get("body_hash"):
            raise WorkflowError(
                f"Workflow '{name}' v{body.get('version')} no longer matches what this step "
                f"was built against. Re-link or detach the step to continue."
            )

        if resolved is not None:
            resolved.append({
                "name": name,
                "version": body.get("version"),
                "body_hash": body.get("body_hash"),
                "mode": ref.get("mode") or ("latest" if version is None else "pinned"),
                "depth": _depth,
            })

        caller_params = block.get("params") or block.get("args") or {}

        # What the caller saves this workflow's outputs as: its `returnBindings`, with `path` the
        # name inside the workflow and `var` the name here. An output left under its own name needs
        # nothing, since the inner step binds it, over any earlier one of that name.
        renames = link_renames(block)
        if renames:
            # Its own `#rinsed`, passed in as an argument, is not this workflow's `rinsed`.
            caller_params = _mark_callers(caller_params, True)

        # A link normally stands for the whole saved workflow, prep through cleanup. `phases`
        # narrows that to a subset, which is what lets a caller run the setup once, the body once
        # per sample, and the teardown once.
        #
        # Needed because a spreadsheet dispatched from Cloud sends one link per row: without this
        # the workflow's *prep and cleanup ran once per row too* -- a two-row screen tared the
        # balance twice and cooled the reactor down twice, which is wrong both as chemistry and
        # as a record. The bench Configure page never had the problem, because there prep and
        # cleanup are separate lists it submits once.
        #
        # A link found *inside* a linked workflow is that workflow calling another as a step, and
        # a step is its main steps only: prep and cleanup mean "once per run", and a call from the
        # middle of someone else's body is not a run. Left whole it repeated the inner workflow's
        # setup and teardown every time the outer body ran, once per row in a spreadsheet. The
        # bench says the same for its own top-level links by sending `phases: ["script"]`
        # (shared-ui mainOnlyLink); a top-level link that says nothing is still the whole workflow,
        # which is what Cloud's "run this workflow" node and a stage mean by one.
        wanted_phases = block.get("phases") or block.get("_phases")
        if not wanted_phases and _depth >= 1:
            wanted_phases = ("script",)
        phase_keys = (
            tuple(p for p in ("prep", "script", "cleanup") if p in wanted_phases)
            if wanted_phases else ("prep", "script", "cleanup")
        )

        inner = []
        for phase_key in phase_keys:
            blocks = body.get(phase_key)
            if phase_key == "script" and not blocks:
                blocks = body.get("sequence")
            # Phase by phase, before the lists are joined: an If never spans two phases.
            for inner_block in active_blocks(blocks):
                nb = _normalise(inner_block)
                nb["params"] = _substitute(
                    nb.get("params"), caller_params,
                    set_variable=nb["instrument"] in ("Flow_Control", "Flow Control") and nb["method"] == "Set_Variable",
                )
                inner.append(nb)

        # Recurse so a link inside a linked workflow resolves too. The old expander copied inner
        # blocks verbatim, so a nested link shipped straight through to the executor as a bogus
        # step; it was accepted at save time and only failed once running.
        expansion_id = next(_counter)
        steps = expand_workflow_blocks(
            inner,
            workflows_dir,
            default_phase,
            resolved=resolved,
            _depth=_depth + 1,
            _stack=tuple(_stack) + (name,),
            _counter=_counter,
            canvas=canvas,
        )

        for step in steps:
            params = step.setdefault("params", {})
            # The innermost owner wins, so the Queue page keeps grouping steps under the workflow
            # they literally came from. `_parent_path` carries the full chain for the preview, and
            # `_expansion_id` tells two uses of that same workflow apart.
            params.setdefault("_parent_workflow", name)
            params.setdefault("_parent_path", list(_stack) + [name])
            params.setdefault("_expansion_id", expansion_id)
            # A spreadsheet row's identity has to survive expansion. Cloud dispatches one linked
            # block per row, so without this the fifteen steps a workflow expands into carry no
            # record of which sample they belong to, and Data History has nothing to group them
            # by -- which is exactly how a two-row run came back showing one step per row.
            for key in ("_row", "_block"):
                if key in caller_params:
                    params.setdefault(key, caller_params[key])

        if renames:
            # After anything a nested link renamed, so a rename of a rename resolves in order.
            for step in _rename_saved(steps, renames):
                step["params"] = _mark_callers(step["params"], False)

        expanded.extend(steps)

    return expanded
