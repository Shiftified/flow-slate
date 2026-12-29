import {
  type ActionPairs,
  type ActionRecord,
  type analyzeDefinition,
  jsonPointer,
  type SourceSpan,
  scopePointer,
  siblingPointer,
} from './analysis.js';
import { isRecord, structurallyEqual } from './definition.js';

export type AnalysisSnapshot = ReturnType<typeof analyzeDefinition>;
export type GraphNode = {
  id: string;
  name: string;
  kind: 'action' | 'container' | 'branch' | 'trigger';
  type: string;
  parent: string | null;
  raw: unknown;
  span: SourceSpan | null;
  branch: 'true' | 'false' | 'case' | 'default' | null;
  connector: string;
};
export type GraphEdge = {
  id: string;
  source: string;
  target: string;
  kind: 'execution' | 'entry';
  statuses: string[];
};
export type FlowGraph = { nodes: GraphNode[]; edges: GraphEdge[] };
export type ChangeKind = 'added' | 'removed' | 'modified' | 'renamed' | 'unchanged';
const containers = new Set(['Scope', 'Foreach', 'Until', 'If', 'Switch']);

const edgeId = ({ source, target, kind, statuses }: Omit<GraphEdge, 'id'>) =>
  `edge:${JSON.stringify([source, target, kind, statuses])}`;

function connector(value: Record<string, unknown>) {
  const inputs = isRecord(value.inputs) ? value.inputs : null;
  const host = inputs && isRecord(inputs.host) ? inputs.host : null;
  return host && typeof host.apiId === 'string' ? (host.apiId.split('/').at(-1) ?? '') : '';
}
// Project the already-owned executable records. Do not recursively discover
// actions here: payload objects named actions remain data, not graph structure.
export function graphFromAnalysis(snapshot: AnalysisSnapshot): FlowGraph | null {
  if (!snapshot.ok || snapshot.graphIssue) return null;
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const scopes = new Map<string, string | null>([['/actions', null]]);
  const branches = new Map<string, GraphNode[]>();
  const addBranch = (
    action: ActionRecord,
    path: string[],
    scope: string[],
    branch: NonNullable<GraphNode['branch']>,
    name: string,
    raw: unknown,
  ) => {
    const id = jsonPointer(path);
    scopes.set(jsonPointer(scope), id);
    const list = branches.get(action.pointer) ?? [];
    list.push({
      id,
      name,
      kind: 'branch',
      type: '',
      parent: action.pointer,
      raw,
      span: null,
      branch,
      connector: '',
    });
    branches.set(action.pointer, list);
  };
  for (const action of snapshot.actions) {
    if (['Scope', 'Foreach', 'Until'].includes(action.type))
      scopes.set(jsonPointer([...action.path, 'actions']), action.pointer);
    if (action.type === 'If') {
      addBranch(action, [...action.path, 'actions'], [...action.path, 'actions'], 'true', '', {
        actions: action.value.actions ?? {},
      });
      const otherwise = isRecord(action.value.else) ? action.value.else : {};
      addBranch(
        action,
        [...action.path, 'else'],
        [...action.path, 'else', 'actions'],
        'false',
        '',
        otherwise,
      );
    }
    if (action.type === 'Switch') {
      if (isRecord(action.value.cases))
        for (const [name, branch] of Object.entries(action.value.cases)) {
          if (!isRecord(branch)) continue;
          const path = [...action.path, 'cases', name];
          addBranch(action, path, [...path, 'actions'], 'case', name, branch);
        }
      if (isRecord(action.value.default)) {
        const path = [...action.path, 'default'];
        addBranch(action, path, [...path, 'actions'], 'default', '', action.value.default);
      }
    }
  }
  const triggerIds: string[] = [];
  for (const [name, value] of Object.entries(snapshot.definition.triggers)) {
    if (!isRecord(value)) continue;
    const id = jsonPointer(['triggers', name]);
    triggerIds.push(id);
    nodes.push({
      id,
      name,
      kind: 'trigger',
      type: typeof value.type === 'string' ? value.type : '',
      parent: null,
      raw: value,
      span: snapshot.source.keys.get(id) ?? null,
      branch: null,
      connector: connector(value),
    });
  }
  for (const action of snapshot.actions) {
    nodes.push({
      id: action.pointer,
      name: action.name,
      kind: containers.has(action.type) ? 'container' : 'action',
      type: action.type,
      parent: scopes.get(scopePointer(action)) ?? action.parent,
      raw: action.value,
      span: action.span,
      branch: null,
      connector: connector(action.value),
    });
    nodes.push(...(branches.get(action.pointer) ?? []));
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const addEdge = (
    source: string,
    target: string,
    kind: GraphEdge['kind'],
    statuses: string[] = [],
  ) => {
    if (!byId.has(source) || !byId.has(target) || source === target) return;
    const edge = { source, target, kind, statuses };
    edges.push({ id: edgeId(edge), ...edge });
  };
  for (const action of snapshot.actions) {
    const node = byId.get(action.pointer) as GraphNode;
    const dependencies = isRecord(action.value.runAfter) ? action.value.runAfter : {};
    const names = Object.keys(dependencies).sort();
    for (const name of names) {
      const statuses = dependencies[name];
      addEdge(
        siblingPointer(action, name),
        action.pointer,
        'execution',
        Array.isArray(statuses)
          ? statuses.filter((status): status is string => typeof status === 'string').sort()
          : [],
      );
    }
    if (!names.length) {
      if (node.parent) addEdge(node.parent, node.id, 'entry');
      else for (const triggerId of triggerIds) addEdge(triggerId, node.id, 'execution');
    }
    for (const branch of branches.get(node.id) ?? []) addEdge(node.id, branch.id, 'entry');
  }
  return { nodes, edges };
}

function renamedCounterparts(before: FlowGraph, after: FlowGraph, pairs: ActionPairs) {
  const beforeIds = new Set(before.nodes.map((node) => node.id));
  const afterIds = new Set(after.nodes.map((node) => node.id));
  const idOnBothSides = (id: string) => beforeIds.has(id) && afterIds.has(id);
  const counterparts = new Map<string, string>();
  for (const node of before.nodes) {
    const owner = node.kind === 'branch' ? node.parent : node.id;
    const pair = owner === null ? undefined : pairs.byBefore.get(owner);
    if (!pair?.pureRename) continue;
    const id = pair.after.pointer + node.id.slice(pair.before.pointer.length);
    if (!afterIds.has(id) || idOnBothSides(node.id) || idOnBothSides(id)) continue;
    counterparts.set(node.id, id);
    counterparts.set(id, node.id);
  }
  return counterparts;
}

function statuses<T extends { id: string }>(
  before: T[],
  after: T[],
  same: (left: T, right: T) => boolean,
) {
  const previous = new Map(before.map((item) => [item.id, item]));
  const current = new Map(after.map((item) => [item.id, item]));
  const result = new Map<string, ChangeKind>();
  for (const id of new Set([...previous.keys(), ...current.keys()])) {
    const left = previous.get(id);
    const right = current.get(id);
    result.set(
      id,
      !left ? 'added' : !right ? 'removed' : same(left, right) ? 'unchanged' : 'modified',
    );
  }
  return result;
}
export function compareGraphs(before: FlowGraph, after: FlowGraph, pairs?: ActionPairs) {
  const counterparts = pairs
    ? renamedCounterparts(before, after, pairs)
    : new Map<string, string>();
  const nodeChanges = statuses(
    before.nodes,
    after.nodes,
    (left, right) =>
      left.kind === right.kind &&
      left.parent === right.parent &&
      structurallyEqual(left.raw, right.raw),
  );
  const edgeChanges = statuses(before.edges, after.edges, structurallyEqual);
  for (const id of counterparts.keys()) nodeChanges.set(id, 'renamed');
  for (const edge of before.edges) {
    const source = counterparts.get(edge.source) ?? edge.source;
    const target = counterparts.get(edge.target) ?? edge.target;
    const id = edgeId({ ...edge, source, target });
    if (id === edge.id || edgeChanges.get(id) !== 'added') continue;
    edgeChanges.set(edge.id, 'renamed');
    edgeChanges.set(id, 'renamed');
  }
  const nodes = new Map(before.nodes.map((node) => [node.id, node]));
  const edges = new Map(before.edges.map((edge) => [edge.id, edge]));
  for (const node of after.nodes) {
    const previous = nodes.get(node.id);
    let merged = node;
    // The union may still contain removed descendants. Retain a container
    // frame for aligned comparison, without changing either source graph.
    if (previous?.kind === 'container' && node.kind !== 'container')
      merged = { ...node, kind: 'container' };
    // An If branch nests inside the direct parent used by Scope, Foreach and Until.
    // Keeping the deeper parent satisfies both sides of the comparison.
    if (previous?.parent && previous.parent !== node.parent) {
      const branch = nodes.get(previous.parent);
      if (branch?.kind === 'branch' && branch.parent === node.parent)
        merged = { ...merged, parent: branch.id };
    }
    nodes.set(node.id, merged);
  }
  for (const edge of after.edges) edges.set(edge.id, edge);
  const changes = [...nodeChanges.values(), ...edgeChanges.values()];
  return {
    union: { nodes: [...nodes.values()], edges: [...edges.values()] } satisfies FlowGraph,
    nodeChanges,
    edgeChanges,
    counterparts,
    mode: changes.every((change) => change === 'unchanged')
      ? ('identical' as const)
      : changes.includes('modified')
        ? ('content' as const)
        : ('structure' as const),
  };
}
function collapsibleNodes(graph: FlowGraph) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const eligible = new Set<string>();
  for (const node of graph.nodes) {
    if (node.kind === 'branch') continue;
    let parent = node.parent;
    while (parent) {
      const ancestor = byId.get(parent);
      if (!ancestor) break;
      if (ancestor.kind === 'container') eligible.add(parent);
      parent = ancestor.parent;
    }
  }
  return eligible;
}
export function projectGraph(graph: FlowGraph, collapsed: ReadonlySet<string>) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const eligible = collapsibleNodes(graph);
  const hidden = new Set<string>();
  for (const node of graph.nodes) {
    let parent = node.parent;
    while (parent) {
      if (collapsed.has(parent) && eligible.has(parent)) {
        hidden.add(node.id);
        break;
      }
      parent = byId.get(parent)?.parent ?? null;
    }
  }
  return {
    hidden,
    eligible,
    graph: {
      nodes: graph.nodes.filter((node) => !hidden.has(node.id)),
      edges: graph.edges.filter((edge) => !hidden.has(edge.source) && !hidden.has(edge.target)),
    } satisfies FlowGraph,
  };
}
// Collapsing a selected descendant moves selection to the nearest visible real
// action. Expanding never resurrects a hidden former selection.
export function visibleSelection(
  graph: FlowGraph,
  hidden: ReadonlySet<string>,
  selected: string | null,
) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  let node = selected ? byId.get(selected) : undefined;
  while (node && (hidden.has(node.id) || node.kind === 'branch'))
    node = node.parent ? byId.get(node.parent) : undefined;
  return node?.id ?? null;
}
