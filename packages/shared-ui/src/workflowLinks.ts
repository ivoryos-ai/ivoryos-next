/**
 * The chain of linked workflows, as the edge describes it (`workflows.link_map`, served at
 * `GET /api/workflows/{name}/links` and `POST /api/workflow-links`).
 *
 * The edge does the walk: it follows a pinned link at the version it is pinned to, which a page
 * holding only the newest bodies cannot. What is here is the shape of its answer and the few
 * words the pages say about it, so the Designer's notice, the Library's tag and the map agree.
 */

/**
 * What a workflow asks for and what it saves, its links included (workflows.py `workflow_io`).
 * Read at the version that runs, which a page holding only the newest bodies cannot do.
 */
export type WorkflowIO = {
  /** Values a step linking it fills in. `main` is false when only its prep or cleanup reads it. */
  inputs?: { name: string; type?: string; main?: boolean }[];
  /** Names a workflow further down reads and nothing on the way gives: the run asks for them. */
  open?: { name: string; via: string[] }[];
  /** What later steps can read: a step's `return_paths`, with the links each comes up through. */
  outputs?: { path: string; type: string; numeric: boolean; via?: string[] }[];
};

/** A workflow something links, with the workflows it links in turn. */
export type LinkNode = {
  name: string;
  mode: 'pinned' | 'latest';
  /** The version that runs: the pinned one, or the newest for a link that follows it. */
  version?: number | null;
  /** The newest saved version; null when the workflow no longer exists. */
  head_version?: number | null;
  /** Pinned to a version older than the newest. */
  behind?: boolean;
  /** How many steps of the linking workflow are this link. */
  count?: number;
  /** The workflow, or the version pinned, cannot be read. */
  missing?: boolean;
  /** Leads back to a workflow already on the way down. */
  cycle?: boolean;
  steps?: number;
  updated_at?: number;
  /** False when it no longer runs on this deck (the Library's compatibility verdict). */
  runs?: boolean;
  uses?: LinkNode[];
} & WorkflowIO;

/** A workflow that links the one below it on the map, with the workflows linking it in turn. */
export type UserNode = {
  name: string;
  version?: number | null;
  head_version?: number | null;
  /** How it links the workflow below it. */
  link: { mode: 'pinned' | 'latest'; version?: number | null; behind?: boolean };
  used_by: UserNode[];
};

/** One workflow a change reaches, however many links away. */
export type LinkUser = {
  name: string;
  version?: number;
  direct: boolean;
  /** The workflows between it and the one changed, nearest it first. */
  via: string[];
  /** A link on the way follows the newest version: a save is what it runs next. */
  follows: boolean;
  /** The versions it is pinned to otherwise. */
  versions: number[];
};

/** Something that happened to a workflow this one uses. */
export type LinkChange = {
  /** `loop`: it leads back to a workflow already on the way, so nothing using it will run. */
  kind: 'behind' | 'followed' | 'missing' | 'loop';
  name: string;
  via: string[];
  mode?: 'pinned' | 'latest';
  version?: number | null;
  head_version?: number | null;
};

export type LinkMapData = {
  name: string;
  saved: boolean;
  version?: number | null;
  head_version?: number | null;
  steps?: number;
  uses: LinkNode[];
  used_by: UserNode[];
  users: LinkUser[];
  changes: LinkChange[];
} & WorkflowIO;

/** Names one change, so a notice a person closed stays closed until something else happens. */
export const linkChangeKey = (change: LinkChange) =>
  `${change.kind}:${change.name}@${change.head_version ?? ''}:${change.version ?? ''}`;

/** The loop a change of kind `loop` is, start to start: L1, L2, L1. */
export function loopPath({ name, via }: Pick<LinkChange, 'name' | 'via'>): string[] {
  const from = via.indexOf(name);
  // Not passed on the way down: it leads back to the workflow the links were read from.
  return from < 0 ? [name, ...via, name] : [...via.slice(from), name];
}

/** The loop a linked step is part of, read from the links below it, or null. */
export function loopBelow(node: LinkNode | undefined, via: string[] = []): string[] | null {
  if (!node) return null;
  if (node.cycle) return loopPath({ name: node.name, via });
  for (const next of node.uses || []) {
    const found = loopBelow(next, [...via, node.name]);
    if (found) return found;
  }
  return null;
}

/** What happened, in a few words: "v2 saved, this runs v1". The workflow's name is drawn beside it. */
export function linkChangeText(change: LinkChange): string {
  if (change.kind === 'loop') return `makes a loop (${loopPath(change).join(' › ')}), so this will not run`;
  if (change.kind === 'missing') {
    return change.head_version ? `v${change.version} no longer exists` : 'no longer exists';
  }
  if (change.kind === 'followed') return `changed, this now runs v${change.head_version}`;
  return `v${change.head_version} saved, this still runs v${change.version}`;
}

/** "through wf2 › wf1", or nothing for a workflow linked directly. */
export const viaText = (via: string[] | undefined) => (via?.length ? `through ${via.join(' › ')}` : '');

/** The node a link is drawn as on a `uses` tree: same workflow, same version or the newest. */
export const linkNodeOf = (nodes: LinkNode[] | undefined, name: string, ref?: { mode?: string; version?: number | null }) => {
  const follows = !ref || ref.mode === 'latest' || !ref.version;
  return (nodes || []).find(n => n.name === name && (follows ? n.mode === 'latest' : n.mode !== 'latest' && n.version === ref!.version));
};

/** How many workflows are on a `uses` tree, each counted once. */
export function countLinked(uses: LinkNode[] | undefined): number {
  const names = new Set<string>();
  const walk = (nodes: LinkNode[] | undefined) => (nodes || []).forEach(n => { names.add(n.name); walk(n.uses); });
  walk(uses);
  return names.size;
}

/**
 * The lines of the "others use this" warning shown before a save: who runs the new version at
 * once, and who keeps the version they are pinned to until their link is updated.
 */
export function describeUsers(users: LinkUser[]): { follows: string[]; pinned: string[] } {
  const line = (u: LinkUser) => {
    const tail = [viaText(u.via), !u.follows && u.versions.length ? `on v${u.versions.join(', v')}` : '']
      .filter(Boolean).join(', ');
    return tail ? `${u.name} (${tail})` : u.name;
  };
  return {
    follows: users.filter(u => u.follows).map(line),
    pinned: users.filter(u => !u.follows).map(line),
  };
}
