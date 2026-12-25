import {
  type ActionPair,
  type ActionPairs,
  type ActionRecord,
  type Analysis,
  analyzeReachability,
  jsonPointer,
  keptContainerBranches,
  ownActionConfig,
  pairActions,
  type ReachabilityReport,
  scanActionUsage,
  scopePointer,
  siblingPointer,
  VARIABLE_WRITE_TYPES,
} from './analysis.js';
import { isRecord, structurallyEqual } from './definition.js';
import { expressionRanges, scanExpressionString } from './expression-references.js';

export type PatchReviewChange = {
  path: string;
  before: unknown;
  after: unknown;
  kind: 'added' | 'removed' | 'changed';
  connection: boolean;
};
export type GuardrailSetting =
  | 'secureData'
  | 'paginationPolicy'
  | 'concurrency'
  | 'retryPolicy'
  | 'timeout'
  | 'trackedProperties';
export type ReviewRename = {
  beforePath: string;
  afterPath: string;
  beforeName: string;
  afterName: string;
  before: unknown;
  after: unknown;
};
export type ReviewNote =
  | {
      kind: 'guardrail';
      path: string;
      name: string;
      setting: GuardrailSetting;
      change: 'removed' | 'changed';
    }
  | { kind: 'loopItem'; path: string; name: string; loop: string | null }
  | {
      kind: 'variableOverlap';
      path: string;
      variable: string;
      mode:
        | { kind: 'self'; name: string; repetitions: number }
        | { kind: 'branches'; loops: string[] };
    }
  | {
      kind: 'runAfter';
      path: string;
      name: string;
      prerequisite: string;
      added: string[];
      removed: string[];
    };
export type PatchReviewContext = {
  renames: ReviewRename[];
  notes: ReviewNote[];
  codepoints: ReadonlyMap<string, string>;
  reachability: ReachabilityReport | null;
};

function connectionFields(snapshot: Analysis) {
  const fields = new Map<string, unknown>();
  const hosts = new Set<string>();
  const actionParents = new Map<string, string | null>();
  const indexed = { fields, hosts, actionParents };
  for (const [path, span] of snapshot.source.values) {
    if (path.endsWith('/$connections') || path.endsWith('/$connection')) {
      fields.set(path, JSON.parse(snapshot.text.slice(span.start, span.end)));
    }
  }
  function addHost(path: string, step: unknown) {
    if (
      !isRecord(step) ||
      typeof step.type !== 'string' ||
      !/^(?:Open)?ApiConnection(?:Webhook|Notification)?$/.test(step.type) ||
      !isRecord(step.inputs) ||
      !isRecord(step.inputs.host)
    )
      return;
    const host = step.inputs.host;
    for (const key of ['connectionName', 'apiId']) {
      if (Object.hasOwn(host, key)) {
        fields.set(`${path}/inputs/host/${key}`, host[key]);
        hosts.add(path);
      }
    }
  }
  for (const [name, trigger] of Object.entries(snapshot.definition.triggers)) {
    addHost(jsonPointer(['triggers', name]), trigger);
  }
  for (const action of snapshot.actions) {
    actionParents.set(action.pointer, action.parent);
    addHost(action.pointer, action.value);
  }
  return indexed;
}

function* pathAndParents(path: string) {
  yield path;
  while (path) {
    path = path.slice(0, path.lastIndexOf('/'));
    yield path;
  }
}

function collect(
  changes: PatchReviewChange[],
  before: unknown,
  after: unknown,
  path: string,
  connection: boolean,
) {
  if (before === after) return;
  const previous = connection && before === undefined ? {} : before;
  const next = connection && after === undefined ? {} : after;
  if (isRecord(previous) && isRecord(next)) {
    const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
    for (const key of keys) {
      collect(
        changes,
        Object.hasOwn(previous, key) ? previous[key] : undefined,
        Object.hasOwn(next, key) ? next[key] : undefined,
        path + jsonPointer([key]),
        connection,
      );
    }
    if (keys.size) return;
  }
  if (structurallyEqual(before, after)) return;
  const kind = before === undefined ? 'added' : after === undefined ? 'removed' : 'changed';
  changes.push({ path, before, after, kind, connection });
}

export function reviewUploadConnections(
  original: Analysis,
  modified: Analysis,
): PatchReviewChange[] {
  const previous = connectionFields(original).fields;
  const next = connectionFields(modified).fields;
  const changes: PatchReviewChange[] = [];
  for (const path of new Set([...previous.keys(), ...next.keys()])) {
    if (/\/\$connections?\//.test(path)) continue;
    collect(changes, previous.get(path), next.get(path), path, true);
  }
  return changes;
}

export function reviewPatchChanges(before: Analysis, after: Analysis): PatchReviewChange[] {
  const changes: PatchReviewChange[] = [];
  collect(changes, before.definition, after.definition, '', false);
  if (!changes.length) return changes;

  const previous = connectionFields(before);
  const next = connectionFields(after);
  const changedFields = new Set<string>();
  const containingPaths = new Set<string>();
  for (const path of new Set([...previous.fields.keys(), ...next.fields.keys()])) {
    if (
      previous.fields.has(path) &&
      next.fields.has(path) &&
      structurallyEqual(previous.fields.get(path), next.fields.get(path))
    )
      continue;
    changedFields.add(path);
    for (const ancestor of pathAndParents(path)) containingPaths.add(ancestor);
  }
  const connectorTypePaths = new Set<string>();
  for (const [active, inactive] of [
    [previous, next],
    [next, previous],
  ] as const) {
    for (const host of active.hosts) {
      if (inactive.hosts.has(host)) continue;
      let step: string | null = host;
      while (step !== null) {
        connectorTypePaths.add(`${step}/type`);
        step = active.actionParents.get(step) ?? null;
      }
    }
  }
  for (const change of changes) {
    change.connection =
      connectorTypePaths.has(change.path) ||
      containingPaths.has(change.path) ||
      [...pathAndParents(change.path)].some((path) => changedFields.has(path));
  }
  return changes;
}

type Equivalent = ActionPairs['equivalent'];
type Step = Pick<ActionRecord, 'name' | 'type' | 'pointer' | 'value'>;
type StepPair = { before: Step; after: Step };

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

function pairedTriggers(before: Analysis, after: Analysis): StepPair[] {
  return Object.entries(before.definition.triggers).flatMap(([name, left]) => {
    const { triggers } = after.definition;
    const right = Object.hasOwn(triggers, name) ? triggers[name] : undefined;
    if (!isRecord(left) || !isRecord(right) || typeof left.type !== 'string') return [];
    if (left.type !== right.type) return [];
    const step = { name, type: left.type, pointer: jsonPointer(['triggers', name]) };
    return [{ before: { ...step, value: left }, after: { ...step, value: right } }];
  });
}

const guardrails: { setting: GuardrailSetting; slots: string[][] }[] = [
  { setting: 'secureData', slots: [['runtimeConfiguration', 'secureData']] },
  { setting: 'paginationPolicy', slots: [['runtimeConfiguration', 'paginationPolicy']] },
  { setting: 'concurrency', slots: [['runtimeConfiguration', 'concurrency']] },
  {
    setting: 'retryPolicy',
    slots: [
      ['inputs', 'retryPolicy'],
      ['runtimeConfiguration', 'retryPolicy'],
    ],
  },
  { setting: 'timeout', slots: [['limit', 'timeout'], ['timeout']] },
  { setting: 'trackedProperties', slots: [['trackedProperties']] },
];

function settingAt(step: Step, slot: string[]) {
  // Compose inputs are the author's data, not operation settings.
  if (step.type === 'Compose' && slot[0] === 'inputs') return undefined;
  let value: unknown = step.value;
  for (const key of slot)
    value = isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
  // secureData.properties is a set; its written order carries no meaning.
  if (slot.at(-1) === 'secureData' && isRecord(value) && isStringArray(value.properties))
    return { ...value, properties: [...new Set(value.properties)].sort() };
  return value;
}

function guardrailNotes({ before, after }: StepPair, equivalent: Equivalent) {
  const notes: ReviewNote[] = [];
  for (const { setting, slots } of guardrails) {
    const values = slots
      .map((slot) => ({ left: settingAt(before, slot), right: settingAt(after, slot) }))
      .filter(({ left }) => left !== undefined);
    if (
      values.every(({ left, right }) => structurallyEqual(left, right) || equivalent(left, right))
    )
      continue;
    const change = slots.every((slot) => settingAt(after, slot) === undefined)
      ? 'removed'
      : 'changed';
    notes.push({ kind: 'guardrail', path: after.pointer, name: after.name, setting, change });
  }
  return notes;
}

const isLoop = (action: ActionRecord) => action.type === 'Foreach' || action.type === 'Until';

function containmentOf({ actions }: Analysis) {
  const byPointer = new Map(actions.map((action) => [action.pointer, action]));
  const known = new Map<string, ActionRecord[]>();
  const ancestors = (action: ActionRecord): ActionRecord[] => {
    const cached = known.get(action.pointer);
    if (cached) return cached;
    const parent = action.parent === null ? undefined : byPointer.get(action.parent);
    const chain = parent ? [parent, ...ancestors(parent)] : [];
    known.set(action.pointer, chain);
    return chain;
  };
  return { byPointer, ancestors };
}
type Containment = ReturnType<typeof containmentOf>;

// Data operations bind item() to their own row inside these inputs.
const ownItemInputs = new Map([
  ['Select', 'select'],
  ['Query', 'where'],
  ['Table', 'columns'],
]);
function loopBoundFields({ type, value }: ActionRecord) {
  const { inputs, expression, foreach, conditions, cases } = value;
  const ownInput = ownItemInputs.get(type);
  return {
    inputs:
      isRecord(inputs) && ownInput
        ? Object.fromEntries(Object.entries(inputs).filter(([key]) => key !== ownInput))
        : inputs,
    expression,
    foreach,
    conditions,
    cases: isRecord(cases)
      ? Object.fromEntries(
          Object.entries(cases).map(([key, branch]) => [
            key,
            isRecord(branch) ? branch.case : undefined,
          ]),
        )
      : undefined,
  };
}
function keepsItemCall(before: unknown, after: unknown, equivalent: Equivalent): boolean {
  if (typeof before === 'string' && typeof after === 'string')
    return (
      scanExpressionString(before).hasItemCall &&
      scanExpressionString(after).hasItemCall &&
      equivalent(before, after)
    );
  if (Array.isArray(before) && Array.isArray(after))
    return before.some((value, index) => keepsItemCall(value, after[index], equivalent));
  if (!isRecord(before) || !isRecord(after)) return false;
  const afterKeys = Object.keys(after);
  return Object.keys(before).some((key) => {
    const counterpart = Object.hasOwn(after, key)
      ? key
      : afterKeys.find((other) => !Object.hasOwn(before, other) && equivalent(key, other));
    return (
      counterpart !== undefined &&
      (keepsItemCall(key, counterpart, equivalent) ||
        keepsItemCall(before[key], after[counterpart], equivalent))
    );
  });
}

function reboundActionNames(before: Analysis, after: Analysis, pairs: ActionPairs) {
  const beforeNames = new Set(before.actions.map(({ name }) => name.toLowerCase()));
  const rebound = new Set(
    after.actions
      .map(({ name }) => name.toLowerCase())
      .filter((afterName) => !beforeNames.has(afterName)),
  );
  for (const pair of pairs.byBefore.values()) {
    const beforeName = pair.before.name.toLowerCase();
    if (beforeName !== pair.after.name.toLowerCase()) rebound.add(beforeName);
  }
  return rebound;
}

function iteratesSameList(
  before: ActionRecord,
  after: ActionRecord,
  pairs: ActionPairs,
  reboundNames: ReadonlySet<string>,
) {
  const list = before.value.foreach;
  if (pairs.equivalent(list, after.value.foreach)) return true;
  return (
    pairs.byBefore.get(before.pointer)?.after.pointer === after.pointer &&
    structurallyEqual(list, after.value.foreach) &&
    (typeof list !== 'string' ||
      scanExpressionString(list).references.every(
        ({ name }) => !reboundNames.has(name.toLowerCase()),
      ))
  );
}

function loopItemNote(
  { before, after }: ActionPair,
  pairs: ActionPairs,
  previous: Containment,
  next: Containment,
  reboundNames: ReadonlySet<string>,
): ReviewNote | null {
  const nearestLoop = (ancestors: ActionRecord[]) =>
    ancestors.find((action) => action.type === 'Foreach');
  const beforeLoop = nearestLoop(previous.ancestors(before));
  if (
    !beforeLoop ||
    !keepsItemCall(loopBoundFields(before), loopBoundFields(after), pairs.equivalent)
  )
    return null;
  const afterLoop = nearestLoop(next.ancestors(after));
  const encloses = (outer: ActionRecord | undefined, inner: ActionRecord, side: Containment) =>
    side.ancestors(inner).some((action) => action.pointer === outer?.pointer);
  if (
    afterLoop &&
    iteratesSameList(beforeLoop, afterLoop, pairs, reboundNames) &&
    !encloses(pairs.byBefore.get(beforeLoop.pointer)?.after, afterLoop, next) &&
    !encloses(pairs.byAfter.get(afterLoop.pointer)?.before, beforeLoop, previous)
  )
    return null;
  return {
    kind: 'loopItem',
    path: after.pointer,
    name: after.name,
    loop: afterLoop?.name ?? null,
  };
}

type VariableWrites = { display: string; loops: ActionRecord[] };
function loopVariableWrites({ actions }: Analysis, { ancestors }: Containment) {
  const writes = new Map<string, VariableWrites>();
  for (const action of actions) {
    const { inputs } = action.value;
    if (!VARIABLE_WRITE_TYPES.has(action.type) || !isRecord(inputs)) continue;
    const { name } = inputs;
    if (typeof name !== 'string' || !name || name.startsWith('@')) continue;
    const entry = writes.get(name.toLowerCase()) ?? { display: name, loops: [] };
    for (const loop of ancestors(action).filter(isLoop).reverse())
      if (!entry.loops.includes(loop)) entry.loops.push(loop);
    writes.set(name.toLowerCase(), entry);
  }
  return writes;
}

function parallelRepetitions({ type, value }: ActionRecord) {
  if (type !== 'Foreach' || /\bSequential\b/i.test(String(value.operationOptions ?? '')))
    return null;
  const { runtimeConfiguration } = value;
  const concurrency = isRecord(runtimeConfiguration) ? runtimeConfiguration.concurrency : null;
  const repetitions = isRecord(concurrency) ? concurrency.repetitions : null;
  return typeof repetitions === 'number' && Number.isFinite(repetitions) && repetitions > 1
    ? repetitions
    : null;
}

// Power Automate always runs nested Foreach loops sequentially.
function selfParallelLoops(loops: ActionRecord[], { ancestors }: Containment) {
  return loops.flatMap((loop) => {
    const repetitions = parallelRepetitions(loop);
    return repetitions === null || ancestors(loop).some(({ type }) => type === 'Foreach')
      ? []
      : [{ loop, repetitions }];
  });
}

const WDL_STATUSES = ['succeeded', 'failed', 'timedout', 'skipped'];
const ALL_WDL_STATUSES: ReadonlySet<string> = new Set(WDL_STATUSES);
const EXECUTED_STATUSES = ['succeeded', 'failed', 'timedout'];
type Prerequisite = { action: ActionRecord; statuses: Set<string> };
type StatusDomains = Map<string, Set<string>>;
function narrow(domains: StatusDomains, pointer: string, allowed: Iterable<string>) {
  const known = domains.get(pointer);
  const permitted = new Set(allowed);
  const next = known ? new Set([...known].filter((status) => permitted.has(status))) : permitted;
  domains.set(pointer, next);
  return { conflict: next.size === 0, changed: next.size !== known?.size };
}

function overlappingLoopPairs(
  loops: ActionRecord[],
  { byPointer, ancestors }: Containment,
): [ActionRecord, ActionRecord][] {
  if (loops.length < 2) return [];
  const prerequisites = new Map<string, { rawCount: number; list: Prerequisite[] }>();
  const stepPrerequisites = (step: ActionRecord) => {
    const cached = prerequisites.get(step.pointer);
    if (cached) return cached;
    const entries = Object.entries(isRecord(step.value.runAfter) ? step.value.runAfter : {});
    const list = entries.flatMap(([name, statuses]) => {
      const action = byPointer.get(siblingPointer(step, name));
      return action && isStringArray(statuses)
        ? [{ action, statuses: new Set(statuses.map((status) => status.toLowerCase())) }]
        : [];
    });
    const result = { rawCount: entries.length, list };
    prerequisites.set(step.pointer, result);
    return result;
  };
  const reachable = new Map<string, Set<string>>();
  const reachableOf = (step: ActionRecord) => {
    const cached = reachable.get(step.pointer);
    if (cached) return cached;
    const pointers = new Set<string>();
    const pending = [step];
    for (let current = pending.pop(); current; current = pending.pop())
      for (const { action } of stepPrerequisites(current).list)
        if (!pointers.has(action.pointer)) {
          pointers.add(action.pointer);
          pending.push(action);
        }
    reachable.set(step.pointer, pointers);
    return pointers;
  };
  const propagateDomains = (domains: StatusDomains): boolean => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const [pointer, statuses] of domains) {
        if (statuses.size === 0) return true;
        const step = byPointer.get(pointer);
        if (!step) continue;
        const { rawCount, list } = stepPrerequisites(step);
        if (!statuses.has('skipped')) {
          for (const { action, statuses: allowed } of list) {
            const result = narrow(domains, action.pointer, allowed);
            if (result.conflict) return true;
            changed ||= result.changed;
          }
        } else if (statuses.size === 1 && rawCount > 0 && rawCount === list.length) {
          // With several prerequisites, any one of them may have caused the skip.
          const unsatisfied = list.filter(({ action, statuses: allowed }) =>
            [...(domains.get(action.pointer) ?? ALL_WDL_STATUSES)].some(
              (status) => !allowed.has(status),
            ),
          );
          const [sole] = unsatisfied;
          if (!sole) return true;
          if (unsatisfied.length > 1) continue;
          const complement = WDL_STATUSES.filter((status) => !sole.statuses.has(status));
          const result = narrow(domains, sole.action.pointer, complement);
          if (result.conflict) return true;
          changed ||= result.changed;
        }
      }
    }
    return false;
  };
  const runDomains = new Map<string, StatusDomains | null>();
  const runDomainOf = (step: ActionRecord) => {
    const cached = runDomains.get(step.pointer);
    if (cached !== undefined) return cached;
    const domains: StatusDomains = new Map([[step.pointer, new Set(EXECUTED_STATUSES)]]);
    const result = propagateDomains(domains) ? null : domains;
    runDomains.set(step.pointer, result);
    return result;
  };
  const exclusive = (first: ActionRecord, second: ActionRecord) => {
    const firstDomains = runDomainOf(first);
    const secondDomains = runDomainOf(second);
    if (!firstDomains || !secondDomains) return true;
    const joint: StatusDomains = new Map(firstDomains);
    for (const [pointer, statuses] of secondDomains)
      if (narrow(joint, pointer, statuses).conflict) return true;
    const skips = [...joint.values()].some(
      (statuses) => statuses.size === 1 && statuses.has('skipped'),
    );
    return skips && propagateDomains(joint);
  };
  const hasEnclosingLoopAfterFork = (chain: ActionRecord[], fork: number) =>
    chain.slice(fork, -1).some(isLoop);
  const chains = loops.map((loop) => ({
    loop,
    chain: [...ancestors(loop)].reverse().concat(loop),
  }));
  const overlapping = (leftChain: ActionRecord[], rightChain: ActionRecord[]) => {
    const fork = leftChain.findIndex((action, index) => action !== rightChain[index]);
    const first = leftChain[fork];
    const second = rightChain[fork];
    return (
      first !== undefined &&
      second !== undefined &&
      scopePointer(first) === scopePointer(second) &&
      !hasEnclosingLoopAfterFork(leftChain, fork) &&
      !hasEnclosingLoopAfterFork(rightChain, fork) &&
      !reachableOf(first).has(second.pointer) &&
      !reachableOf(second).has(first.pointer) &&
      !exclusive(first, second)
    );
  };
  return chains.flatMap((left, index) =>
    chains
      .slice(index + 1)
      .filter((right) => overlapping(left.chain, right.chain))
      .map((right): [ActionRecord, ActionRecord] => [left.loop, right.loop]),
  );
}

const MAX_ASSIGNMENT_STEPS = 512;
function injectiveAssignments(from: string[], into: string[]): Map<string, string>[] | null {
  if (from.length > into.length) return null;
  const complete: Map<string, string>[] = [];
  const assigned = new Map<string, string>();
  const used = new Set<string>();
  let steps = 0;
  const assignFrom = (index: number): boolean => {
    const source = from[index];
    if (source === undefined) {
      complete.push(new Map(assigned));
      return true;
    }
    for (const target of into) {
      if (used.has(target)) continue;
      if (++steps > MAX_ASSIGNMENT_STEPS) return false;
      assigned.set(source, target);
      used.add(target);
      const withinCap = assignFrom(index + 1);
      used.delete(target);
      if (!withinCap) return false;
    }
    return true;
  };
  return assignFrom(0) ? complete : null;
}

const MAX_EXACT_COVER_STEPS = 4096;
const pairKey = (left: string, right: string) => `${left}\0${right}`;
function newlyParallelLoops(
  loops: ActionRecord[],
  previousLoops: ActionRecord[],
  pairs: ActionPairs,
  previous: Containment,
  next: Containment,
) {
  const afterPairs = overlappingLoopPairs(loops, next);
  if (!afterPairs.length) return [];
  const beforePairs = overlappingLoopPairs(previousLoops, previous);
  const beforePairKeys = new Set(
    beforePairs.flatMap(([left, right]) => [
      pairKey(left.pointer, right.pointer),
      pairKey(right.pointer, left.pointer),
    ]),
  );
  const unpairedIn = (
    overlaps: [ActionRecord, ActionRecord][],
    paired: ReadonlyMap<string, ActionPair>,
  ) =>
    [...new Set(overlaps.flat().map((loop) => loop.pointer))].filter(
      (pointer) => !paired.has(pointer),
    );
  const unpairedAfter = unpairedIn(afterPairs, pairs.byAfter);
  const unpairedBefore = unpairedIn(beforePairs, pairs.byBefore);
  const explainedBy = (indices: number[], assigned?: ReadonlyMap<string, string>) => {
    const origin = ({ pointer }: ActionRecord) =>
      pairs.byAfter.get(pointer)?.before.pointer ?? assigned?.get(pointer);
    return indices.filter((index) => {
      const [left, right] = (afterPairs[index] as [ActionRecord, ActionRecord]).map(origin);
      return left !== undefined && right !== undefined && beforePairKeys.has(pairKey(left, right));
    });
  };
  const indices = [...afterPairs.keys()];
  const alwaysExplained = new Set(explainedBy(indices));
  const undecided = indices.filter((index) =>
    afterPairs[index]?.some((loop) => !pairs.byAfter.has(loop.pointer)),
  );
  const undecidedNeighbors = new Map<string, string[]>();
  const addNeighbor = (source: string, other: string) => {
    const neighbors = undecidedNeighbors.get(source);
    if (neighbors) neighbors.push(other);
    else undecidedNeighbors.set(source, [other]);
  };
  for (const index of undecided) {
    const [left, right] = afterPairs[index] as [ActionRecord, ActionRecord];
    addNeighbor(left.pointer, right.pointer);
    addNeighbor(right.pointer, left.pointer);
  }
  const coversAllUndecided = () => {
    if (!undecided.length || unpairedAfter.length > unpairedBefore.length) return false;
    const assigned = new Map<string, string>();
    const used = new Set<string>();
    let steps = 0;
    const assign = (index: number): boolean => {
      const source = unpairedAfter[index];
      if (source === undefined) return true;
      for (const target of unpairedBefore) {
        if (used.has(target)) continue;
        if (++steps > MAX_EXACT_COVER_STEPS) return false;
        const fits = (undecidedNeighbors.get(source) ?? []).every((other) => {
          const origin = pairs.byAfter.get(other)?.before.pointer ?? assigned.get(other);
          return origin === undefined || beforePairKeys.has(pairKey(target, origin));
        });
        if (!fits) continue;
        assigned.set(source, target);
        used.add(target);
        if (assign(index + 1)) return true;
        assigned.delete(source);
        used.delete(target);
      }
      return false;
    };
    return assign(0);
  };
  let bestCount = 0;
  let bestExplained: number[] = [];
  if (coversAllUndecided()) bestExplained = undecided;
  else
    for (const assigned of injectiveAssignments(unpairedAfter, unpairedBefore) ?? []) {
      const explained = new Set(explainedBy(undecided, assigned));
      if (explained.size > bestCount) {
        bestCount = explained.size;
        bestExplained = [...explained];
      } else if (explained.size === bestCount)
        bestExplained = bestExplained.filter((index) => explained.has(index));
    }
  for (const index of bestExplained) alwaysExplained.add(index);
  const involved = new Set(
    afterPairs
      .filter((_, index) => !alwaysExplained.has(index))
      .flat()
      .map((loop) => loop.pointer),
  );
  return loops.filter((loop) => involved.has(loop.pointer));
}

function variableOverlapNotes(
  before: Analysis,
  after: Analysis,
  pairs: ActionPairs,
  previous: Containment,
  next: Containment,
) {
  const notes: ReviewNote[] = [];
  const previousWrites = loopVariableWrites(before, previous);
  for (const [variable, { display, loops }] of loopVariableWrites(after, next)) {
    const previousLoops = previousWrites.get(variable)?.loops ?? [];
    const knownSelf = new Set(
      selfParallelLoops(previousLoops, previous).map(({ loop }) => loop.pointer),
    );
    for (const { loop, repetitions } of selfParallelLoops(loops, next)) {
      const origin = pairs.byAfter.get(loop.pointer)?.before.pointer;
      const known = origin
        ? knownSelf.has(origin)
        : [...knownSelf].some((pointer) => !pairs.byBefore.has(pointer));
      if (known) continue;
      notes.push({
        kind: 'variableOverlap',
        path: loop.pointer,
        variable: display,
        mode: { kind: 'self', name: loop.name, repetitions },
      });
    }
    const parallel = newlyParallelLoops(loops, previousLoops, pairs, previous, next);
    const [first] = parallel;
    if (first)
      notes.push({
        kind: 'variableOverlap',
        path: first.pointer,
        variable: display,
        mode: { kind: 'branches', loops: parallel.map((loop) => loop.name) },
      });
  }
  return notes;
}

function runAfterNotes({ before, after }: ActionPair, pairs: ActionPairs) {
  const notes: ReviewNote[] = [];
  const { runAfter } = after.value;
  if (!isRecord(before.value.runAfter) || !isRecord(runAfter)) return notes;
  for (const [name, beforeStatuses] of Object.entries(before.value.runAfter)) {
    const prerequisite = pairs.byBefore.get(siblingPointer(before, name))?.after;
    if (
      !prerequisite ||
      scopePointer(prerequisite) !== scopePointer(after) ||
      !Object.hasOwn(runAfter, prerequisite.name)
    )
      continue;
    const afterStatuses = runAfter[prerequisite.name];
    if (!isStringArray(beforeStatuses) || !isStringArray(afterStatuses)) continue;
    const missingFrom = (statuses: string[], others: string[]) => {
      const known = new Set(others.map((status) => status.toLowerCase()));
      return [...new Set(statuses)].filter((status) => !known.has(status.toLowerCase()));
    };
    const added = missingFrom(afterStatuses, beforeStatuses);
    const removed = missingFrom(beforeStatuses, afterStatuses);
    if (added.length || removed.length)
      notes.push({
        kind: 'runAfter',
        path: jsonPointer([...after.path, 'runAfter', prerequisite.name]),
        name: after.name,
        prerequisite: prerequisite.name,
        added,
        removed,
      });
  }
  return notes;
}

const confusablePairs: [string, string][] = [
  ['\u3000', ' '],
  ['\uFF5E', '~'],
  ['\u301C', '~'],
  ['\u30FC', '-'],
  ['\u0E33', '\u0E4D\u0E32'],
  ['\u200B', ''],
  ['\u200B', ' '],
  ['\u200B', '\u3000'],
];
const codepointLabel = (text: string) =>
  [...text]
    .map(
      (char) => `U+${(char.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, '0')}`,
    )
    .join(' ');
function substitutionLabel(from: string, to: string) {
  if (!to) return `−${codepointLabel(from)}`;
  if (!from) return `+${codepointLabel(to)}`;
  return `${codepointLabel(from)} → ${codepointLabel(to)}`;
}
const confusables = confusablePairs
  .flatMap(([left, right]): [string, string][] => [
    [left, right],
    [right, left],
  ])
  .map(([from, to]) => ({ from, to, label: substitutionLabel(from, to) }));
const CONFUSABLE_TEXT_LIMIT = 512;
const CONFUSABLE_STATE_LIMIT = 4096;
const HAS_CONFUSABLE = new RegExp(
  `[${[...new Set(confusablePairs.flat().flatMap((text) => [...text]))].filter((char) => char > '\u007f').join('')}]`,
);
const confusableInvariantKey = (text: string) =>
  text
    .replaceAll(/[\u200B\u3000 ]/g, '')
    .replaceAll(/[\uFF5E\u301C]/g, '~')
    .replaceAll('\u30FC', '-')
    .replaceAll('\u0E4D\u0E32', '\u0E33');

function groupByInvariantKey(keys: string[]) {
  const groups = new Map<string, string[]>();
  for (const key of keys) {
    const invariantKey = confusableInvariantKey(key);
    const group = groups.get(invariantKey);
    if (group) group.push(key);
    else groups.set(invariantKey, [key]);
  }
  return groups;
}

function confusableSubstitutions(before: string, after: string): string[] | null {
  if (
    before === after ||
    before.length > CONFUSABLE_TEXT_LIMIT ||
    after.length > CONFUSABLE_TEXT_LIMIT ||
    (!HAS_CONFUSABLE.test(before) && !HAS_CONFUSABLE.test(after)) ||
    confusableInvariantKey(before) !== confusableInvariantKey(after)
  )
    return null;
  type State = { left: number; right: number; label: string | null; previous: State | null };
  const visited = new Set<number>();
  const pending: State[] = [{ left: 0, right: 0, label: null, previous: null }];
  for (let state = pending.pop(); state; state = pending.pop()) {
    const { left, right } = state;
    if (left === before.length && right === after.length) {
      const labels: string[] = [];
      for (let step: State | null = state; step; step = step.previous)
        if (step.label) labels.push(step.label);
      return [...new Set(labels.reverse())];
    }
    const key = left * (after.length + 1) + right;
    if (visited.has(key)) continue;
    visited.add(key);
    if (visited.size > CONFUSABLE_STATE_LIMIT) return null;
    for (const { from, to, label } of confusables)
      if (before.startsWith(from, left) && after.startsWith(to, right))
        pending.push({
          left: left + from.length,
          right: right + to.length,
          label,
          previous: state,
        });
    if (left < before.length && before[left] === after[right])
      pending.push({ left: left + 1, right: right + 1, label: null, previous: state });
  }
  return null;
}

function literalCodepointDiff(before: string, after: string, equivalent: Equivalent) {
  const isLiteral = (value: string) => {
    const { ranges, uncertain } = expressionRanges(value);
    return !ranges.length && !uncertain;
  };
  if (isLiteral(before) && isLiteral(after)) return confusableSubstitutions(before, after);
  const left = scanExpressionString(before);
  const right = scanExpressionString(after);
  if (left.comparisonLiterals.length !== right.comparisonLiterals.length) return null;
  const labels: string[] = [];
  let aligned = '';
  let cursor = 0;
  for (const [index, literal] of left.comparisonLiterals.entries()) {
    const other = right.comparisonLiterals[index];
    if (!other) return null;
    if (literal.value !== other.value) {
      const diff = confusableSubstitutions(literal.value, other.value);
      if (!diff) return null;
      labels.push(...diff);
    }
    aligned += before.slice(cursor, literal.rawStart) + after.slice(other.rawStart, other.rawEnd);
    cursor = literal.rawEnd;
  }
  return labels.length && equivalent(aligned + before.slice(cursor), after) ? labels : null;
}

function reviewCodepoints(
  before: Analysis,
  after: Analysis,
  actions: ActionPair[],
  triggers: StepPair[],
  rawPaths: ReadonlySet<string>,
  equivalent: Equivalent,
): ReadonlyMap<string, string> {
  const found = new Map<string, Set<string>>();
  const record = (path: string, labels: string[] | null) => {
    if (!labels) return;
    const row = [...pathAndParents(path)].find((candidate) => rawPaths.has(candidate));
    if (row === undefined) return;
    found.set(row, new Set([...(found.get(row) ?? []), ...labels]));
  };

  function compareConditions(left: unknown, right: unknown, path: string) {
    if (typeof left === 'string' && typeof right === 'string')
      record(path, literalCodepointDiff(left, right, equivalent));
    else if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length === right.length)
        left.forEach((value, index) => {
          compareConditions(value, right[index], path + jsonPointer([index]));
        });
    } else if (isRecord(left) && isRecord(right))
      for (const key of Object.keys(left))
        if (Object.hasOwn(right, key))
          compareConditions(left[key], right[key], path + jsonPointer([key]));
  }
  for (const { before: left, after: right } of actions) {
    if (left.type === 'If' || left.type === 'Until')
      compareConditions(
        left.value.expression,
        right.value.expression,
        `${right.pointer}/expression`,
      );
    const { cases } = right.value;
    if (left.type !== 'Switch' || !isRecord(left.value.cases) || !isRecord(cases)) continue;
    for (const [key, branch] of Object.entries(left.value.cases)) {
      const other = Object.hasOwn(cases, key) ? cases[key] : undefined;
      if (
        isRecord(branch) &&
        isRecord(other) &&
        typeof branch.case === 'string' &&
        typeof other.case === 'string'
      )
        record(
          right.pointer + jsonPointer(['cases', key, 'case']),
          confusableSubstitutions(branch.case, other.case),
        );
    }
  }
  for (const { before: left, after: right } of triggers)
    compareConditions(left.value.conditions, right.value.conditions, `${right.pointer}/conditions`);

  const actionKeyedPaths = new Set(['/triggers', '/actions']);
  for (const action of [...before.actions, ...after.actions])
    actionKeyedPaths.add(scopePointer(action)).add(`${action.pointer}/runAfter`);
  function compareKeys(left: unknown, right: unknown, leftPath: string, rightPath: string) {
    if (actionKeyedPaths.has(leftPath) || actionKeyedPaths.has(rightPath)) return;
    if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length === right.length)
        left.forEach((value, index) => {
          const suffix = jsonPointer([index]);
          compareKeys(value, right[index], leftPath + suffix, rightPath + suffix);
        });
      return;
    }
    if (!isRecord(left) || !isRecord(right)) return;
    for (const key of Object.keys(left))
      if (Object.hasOwn(right, key)) {
        const suffix = jsonPointer([key]);
        compareKeys(left[key], right[key], leftPath + suffix, rightPath + suffix);
      }
    const removed = Object.keys(left).filter((key) => !Object.hasOwn(right, key));
    const added = Object.keys(right).filter((key) => !Object.hasOwn(left, key));
    const removedByInvariantKey = groupByInvariantKey(removed);
    const addedByInvariantKey = groupByInvariantKey(added);
    for (const key of removed) {
      const invariantKey = confusableInvariantKey(key);
      const [match, ambiguous] = (addedByInvariantKey.get(invariantKey) ?? []).filter((other) =>
        confusableSubstitutions(key, other),
      );
      if (
        match === undefined ||
        ambiguous !== undefined ||
        removedByInvariantKey
          .get(invariantKey)
          ?.some((other) => other !== key && confusableSubstitutions(other, match)) ||
        !equivalent(left[key], right[match])
      )
        continue;
      const labels = confusableSubstitutions(key, match);
      record(leftPath + jsonPointer([key]), labels);
      record(rightPath + jsonPointer([match]), labels);
    }
  }
  compareKeys(before.definition, after.definition, '', '');
  for (const { before: left, after: right } of [...triggers, ...actions])
    compareKeys(left.value, right.value, left.pointer, right.pointer);

  return new Map([...found].map(([path, labels]) => [path, [...labels].join(', ')]));
}

function normalizedRunAfter({ value: { runAfter = {} } }: ActionRecord) {
  if (!isRecord(runAfter)) return null;
  const entries = new Map<string, string>();
  for (const [name, statuses] of Object.entries(runAfter)) {
    if (!isStringArray(statuses)) return null;
    entries.set(
      name,
      JSON.stringify([...new Set(statuses.map((status) => status.toLowerCase()))].sort()),
    );
  }
  return entries;
}

function sameRunAfter(pair: ActionPair, pairs: ActionPairs): boolean {
  const left = normalizedRunAfter(pair.before);
  const right = normalizedRunAfter(pair.after);
  if (!left || !right || left.size !== right.size) return false;
  return [...left].every(([name, statuses]) => {
    const target = pairs.byBefore.get(siblingPointer(pair.before, name))?.after;
    if (target)
      return (
        scopePointer(target) === scopePointer(pair.after) && right.get(target.name) === statuses
      );
    return right.get(name) === statuses;
  });
}

function pairModified(
  pair: ActionPair,
  pairs: ActionPairs,
  keptBranches: ReadonlySet<ActionPair | undefined>,
): boolean {
  if (pair.pureRename) return false;
  if (!keptBranches.has(pair) || !sameRunAfter(pair, pairs)) return true;
  const left = ownActionConfig(pair.before);
  const right = ownActionConfig(pair.after);
  return !structurallyEqual(left, right) && !pairs.equivalent(left, right);
}

const isTerminateAction = (action: ActionRecord) => /^Terminate$/i.test(action.type.trim());

function detectTerminateChange(
  before: Analysis,
  after: Analysis,
  pairs: ActionPairs,
  keptBranches: ReadonlySet<ActionPair | undefined>,
): boolean {
  for (const action of before.actions) {
    if (!pairs.byBefore.has(action.pointer) && isTerminateAction(action)) return true;
  }
  for (const action of after.actions) {
    const pair = pairs.byAfter.get(action.pointer);
    if (!pair) {
      if (isTerminateAction(action)) return true;
      continue;
    }
    if (
      (isTerminateAction(pair.before) || isTerminateAction(pair.after)) &&
      pairModified(pair, pairs, keptBranches)
    )
      return true;
  }
  return false;
}

export function hasTerminateChange(before: Analysis, after: Analysis): boolean {
  const pairs = pairActions(before, after);
  return detectTerminateChange(before, after, pairs, keptContainerBranches(before, pairs));
}

function buildReviewReachability(
  before: Analysis,
  after: Analysis,
  pairs: ActionPairs,
): ReachabilityReport | null {
  const keptBranches = keptContainerBranches(before, pairs);
  const terminateChanged = detectTerminateChange(before, after, pairs, keptBranches);

  const beforeTriggers = before.definition.triggers;
  const afterTriggers = after.definition.triggers;
  const triggerNames = new Set([...Object.keys(beforeTriggers), ...Object.keys(afterTriggers)]);
  const changedTriggers: string[] = [];
  for (const name of triggerNames) {
    const left = Object.hasOwn(beforeTriggers, name) ? beforeTriggers[name] : undefined;
    const right = Object.hasOwn(afterTriggers, name) ? afterTriggers[name] : undefined;
    if (!structurallyEqual(left, right) && !pairs.equivalent(left, right))
      changedTriggers.push(jsonPointer(['triggers', name]));
  }

  const changedActions: string[] = [];
  for (const action of after.actions) {
    const pair = pairs.byAfter.get(action.pointer);
    if (!pair || pairModified(pair, pairs, keptBranches)) changedActions.push(action.pointer);
  }

  const removedWrittenVariables = new Set<string>();
  for (const action of before.actions) {
    const pair = pairs.byBefore.get(action.pointer);
    const stillWritten = new Set(
      pair && keptBranches.has(pair)
        ? scanActionUsage(pair.after).writtenVariables.map((name) => name.toLowerCase())
        : [],
    );
    for (const variable of scanActionUsage(action).writtenVariables)
      if (!stillWritten.has(variable.toLowerCase()))
        removedWrittenVariables.add(variable.toLowerCase());
  }

  if (
    !changedActions.length &&
    !changedTriggers.length &&
    !removedWrittenVariables.size &&
    !terminateChanged
  )
    return null;

  const report = analyzeReachability(after, [...changedTriggers, ...changedActions], {
    expandContainers: false,
    seedVariables: removedWrittenVariables,
    terminateChanged,
  });
  if (
    !report.data.length &&
    !report.controlOnly.length &&
    !report.unreachable.length &&
    !report.terminateChanged
  )
    return null;
  return report;
}

export function reviewPatch(
  before: Analysis,
  after: Analysis,
): { changes: PatchReviewChange[]; context: PatchReviewContext } {
  const changes = reviewPatchChanges(before, after);
  const pairs = pairActions(before, after);
  const reboundNames = reboundActionNames(before, after, pairs);
  const actions = after.actions.flatMap((action) => pairs.byAfter.get(action.pointer) ?? []);
  const triggers = pairedTriggers(before, after);
  const previous = containmentOf(before);
  const next = containmentOf(after);
  const pathsOf = (kind: PatchReviewChange['kind']) =>
    new Set(changes.filter((change) => change.kind === kind).map((change) => change.path));
  const removedPaths = pathsOf('removed');
  const addedPaths = pathsOf('added');
  const context: PatchReviewContext = {
    renames: actions
      .filter(
        (pair) =>
          pair.pureRename &&
          removedPaths.has(pair.before.pointer) &&
          addedPaths.has(pair.after.pointer),
      )
      .map((pair) => ({
        beforePath: pair.before.pointer,
        afterPath: pair.after.pointer,
        beforeName: pair.before.name,
        afterName: pair.after.name,
        before: pair.before.value,
        after: pair.after.value,
      })),
    notes: [
      ...[...triggers, ...actions].flatMap((pair) => guardrailNotes(pair, pairs.equivalent)),
      ...actions.flatMap((pair) => loopItemNote(pair, pairs, previous, next, reboundNames) ?? []),
      ...variableOverlapNotes(before, after, pairs, previous, next),
      ...actions.flatMap((pair) => runAfterNotes(pair, pairs)),
    ],
    codepoints: reviewCodepoints(
      before,
      after,
      actions,
      triggers,
      new Set(changes.map((change) => change.path)),
      pairs.equivalent,
    ),
    reachability: buildReviewReachability(before, after, pairs),
  };
  return { changes, context };
}

export function reviewPatchContext(before: Analysis, after: Analysis): PatchReviewContext {
  return reviewPatch(before, after).context;
}
