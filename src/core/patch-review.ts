import {
  type ActionPair,
  type ActionPairs,
  type ActionRecord,
  type Analysis,
  jsonPointer,
  pairActions,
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
  const ancestors = (action: ActionRecord): ActionRecord[] => {
    const parent = action.parent === null ? undefined : byPointer.get(action.parent);
    return parent ? [parent, ...ancestors(parent)] : [];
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
  return (
    isRecord(before) &&
    isRecord(after) &&
    Object.keys(before).some(
      (key) => Object.hasOwn(after, key) && keepsItemCall(before[key], after[key], equivalent),
    )
  );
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

type StatusRequirements = Map<string, Set<string>>;
function branchParallelLoops(loops: ActionRecord[], { byPointer, ancestors }: Containment) {
  const prerequisites = (step: ActionRecord) =>
    Object.entries(isRecord(step.value.runAfter) ? step.value.runAfter : {}).flatMap(
      ([name, statuses]) => {
        const action = byPointer.get(siblingPointer(step, name));
        return action && isStringArray(statuses)
          ? [{ action, statuses: new Set(statuses.map((status) => status.toLowerCase())) }]
          : [];
      },
    );
  const reachable = new Map<string, Set<string>>();
  const reachableOf = (step: ActionRecord) => {
    const cached = reachable.get(step.pointer);
    if (cached) return cached;
    const pointers = new Set<string>();
    const pending = [step];
    for (let current = pending.pop(); current; current = pending.pop())
      for (const { action } of prerequisites(current))
        if (!pointers.has(action.pointer)) {
          pointers.add(action.pointer);
          pending.push(action);
        }
    reachable.set(step.pointer, pointers);
    return pointers;
  };
  const cache = new Map<string, StatusRequirements>();
  const requiredSiblingStatuses = (step: ActionRecord): StatusRequirements => {
    const cached = cache.get(step.pointer);
    if (cached) return cached;
    const requirements: StatusRequirements = new Map();
    cache.set(step.pointer, requirements);
    const require = (pointer: string, statuses: Set<string>) => {
      const known = requirements.get(pointer);
      requirements.set(
        pointer,
        known ? new Set([...known].filter((status) => statuses.has(status))) : statuses,
      );
    };
    for (const { action, statuses } of prerequisites(step)) {
      require(action.pointer, statuses);
      if (statuses.size > 0 && !statuses.has('skipped'))
        for (const [pointer, inherited] of requiredSiblingStatuses(action))
          require(pointer, inherited);
    }
    return requirements;
  };
  const exclusive = (first: ActionRecord, second: ActionRecord) => {
    const other = requiredSiblingStatuses(second);
    return [...requiredSiblingStatuses(first)].some(([pointer, statuses]) => {
      const required = other.get(pointer);
      return required !== undefined && ![...statuses].some((status) => required.has(status));
    });
  };
  const hasEnclosingLoopAfterFork = (chain: ActionRecord[], fork: number) =>
    chain.slice(fork, -1).some(isLoop);
  const overlapping = (left: ActionRecord, right: ActionRecord) => {
    const leftChain = [...ancestors(left).reverse(), left];
    const rightChain = [...ancestors(right).reverse(), right];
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
  return loops.filter((loop) => loops.some((other) => other !== loop && overlapping(loop, other)));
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
    const knownSelf = selfParallelLoops(previousLoops, previous).map(({ loop }) => loop.pointer);
    for (const { loop, repetitions } of selfParallelLoops(loops, next)) {
      const origin = pairs.byAfter.get(loop.pointer)?.before.pointer;
      const known = origin
        ? knownSelf.includes(origin)
        : knownSelf.some((pointer) => !pairs.byBefore.has(pointer));
      if (known) continue;
      notes.push({
        kind: 'variableOverlap',
        path: loop.pointer,
        variable: display,
        mode: { kind: 'self', name: loop.name, repetitions },
      });
    }
    const parallel = branchParallelLoops(loops, next);
    const [first] = parallel;
    if (first && !branchParallelLoops(previousLoops, previous).length)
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

function confusableSubstitutions(before: string, after: string): string[] | null {
  if (
    before === after ||
    before.length > CONFUSABLE_TEXT_LIMIT ||
    after.length > CONFUSABLE_TEXT_LIMIT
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
    for (const key of removed) {
      const [match, ambiguous] = added.filter((other) => confusableSubstitutions(key, other));
      if (
        match === undefined ||
        ambiguous !== undefined ||
        removed.some((other) => other !== key && confusableSubstitutions(other, match)) ||
        !equivalent(left[key], right[match])
      )
        continue;
      const labels = confusableSubstitutions(key, match);
      record(leftPath + jsonPointer([key]), labels);
      record(rightPath + jsonPointer([match]), labels);
    }
  }
  compareKeys(before.definition, after.definition, '', '');
  for (const { before: left, after: right } of actions)
    compareKeys(left.value, right.value, left.pointer, right.pointer);

  return new Map([...found].map(([path, labels]) => [path, [...labels].join(', ')]));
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
  };
  return { changes, context };
}

export function reviewPatchContext(before: Analysis, after: Analysis): PatchReviewContext {
  return reviewPatch(before, after).context;
}
