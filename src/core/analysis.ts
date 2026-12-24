import { isRecord, readDefinition } from './definition.js';
import {
  type ActionNameResolution,
  expressionReferences,
  mapExpressionActionReferences,
  scanExpressionString,
} from './expression-references.js';

export type SourceSpan = { start: number; end: number };
export type ActionRecord = {
  name: string;
  type: string;
  path: string[];
  pointer: string;
  parent: string | null;
  depth: number;
  value: Record<string, unknown>;
  span: SourceSpan;
};
export type AdvisoryCode =
  | 'RUN_AFTER_TARGET_MISSING'
  | 'RUN_AFTER_SELF_REFERENCE'
  | 'RUN_AFTER_CYCLE'
  | 'ACTION_REFERENCE_MISSING'
  | 'VARIABLE_NOT_INITIALIZED'
  | 'VARIABLE_DUPLICATE_INITIALIZATION'
  | 'VARIABLE_UNUSED';
export type Advisory = {
  code: AdvisoryCode;
  subject: string;
  action: ActionRecord;
  span: SourceSpan;
};
const escapePointer = (part: string | number) =>
  String(part).replaceAll('~', '~0').replaceAll('/', '~1');
export const jsonPointer = (path: (string | number)[]) =>
  path.length ? `/${path.map(escapePointer).join('/')}` : '';
export const scopePointer = (action: ActionRecord) =>
  action.pointer.slice(0, action.pointer.lastIndexOf('/'));
export const siblingPointer = (action: ActionRecord, name: string) =>
  `${scopePointer(action)}/${escapePointer(name)}`;
const EXECUTABLE_CONTAINERS = new Set(['Scope', 'Foreach', 'Until', 'If']);
export const VARIABLE_WRITE_TYPES = new Set([
  'SetVariable',
  'IncrementVariable',
  'DecrementVariable',
  'AppendToStringVariable',
  'AppendToArrayVariable',
]);

type SourceProperty = { name: string; key: SourceSpan; value: SourceSpan };
// Offset indexing only: readDefinition owns validation. The ordered property
// spans also let recurrence edits preserve unrelated bytes and duplicate keys.
function sourceIndex(text: string) {
  const keys = new Map<string, SourceSpan>();
  const values = new Map<string, SourceSpan>();
  const properties = new Map<string, SourceProperty[]>();
  let offset = 0;
  const space = () => {
    while (/\s/.test(text[offset] ?? '') && offset < text.length) offset++;
  };
  const string = () => {
    const start = offset++;
    while (offset < text.length) {
      const char = text[offset++];
      if (char === '\\') offset++;
      else if (char === '"') break;
    }
    return { start, end: offset };
  };
  function value(path: (string | number)[]): SourceSpan {
    space();
    const start = offset;
    const pointer = jsonPointer(path);
    if (text[offset] === '{') {
      const members: SourceProperty[] = [];
      properties.set(pointer, members);
      offset++;
      space();
      while (text[offset] !== '}') {
        const key = string();
        const name = JSON.parse(text.slice(key.start, key.end)) as string;
        const child = [...path, name];
        const childPointer = jsonPointer(child);
        if (keys.has(childPointer)) {
          // JSON.parse keeps the last property. Do not analyze shadowed strings
          // left under an earlier duplicate object or array.
          for (const map of [keys, values])
            for (const entry of map.keys())
              if (entry.startsWith(`${childPointer}/`)) map.delete(entry);
          for (const entry of properties.keys())
            if (entry === childPointer || entry.startsWith(`${childPointer}/`))
              properties.delete(entry);
        }
        keys.set(childPointer, key);
        space();
        offset++;
        members.push({ name, key, value: value(child) });
        space();
        if (text[offset] !== ',') break;
        offset++;
        space();
      }
      offset++;
    } else if (text[offset] === '[') {
      offset++;
      space();
      for (let index = 0; text[offset] !== ']'; index++) {
        value([...path, index]);
        space();
        if (text[offset] !== ',') break;
        offset++;
      }
      offset++;
    } else if (text[offset] === '"') string();
    else while (offset < text.length && !/[\s,}\]]/.test(text[offset] as string)) offset++;
    const span = { start, end: offset };
    values.set(pointer, span);
    return span;
  }
  value([]);
  return { keys, values, properties };
}

export function analyzeDefinition(text: string) {
  const parsed = readDefinition(text);
  if (!parsed.ok) return { ok: false as const, issue: parsed.issue, actions: [], issues: [] };
  const source = sourceIndex(text);
  const actions: ActionRecord[] = [];
  let graphIssue: string | null = null;
  function checkGraphContainer(value: unknown, path: string[]): value is Record<string, unknown> {
    if (isRecord(value)) return true;
    if (value !== undefined) graphIssue ??= jsonPointer(path);
    return false;
  }
  function visit(container: unknown, path: string[], parent: ActionRecord | null) {
    if (!checkGraphContainer(container, path)) return;
    for (const [name, value] of Object.entries(container)) {
      const actionPath = [...path, name];
      if (!checkGraphContainer(value, actionPath)) continue;
      const pointer = jsonPointer(actionPath);
      const action: ActionRecord = {
        name,
        type: typeof value.type === 'string' ? value.type : '',
        path: actionPath,
        pointer,
        parent: parent?.pointer ?? null,
        depth: parent ? parent.depth + 1 : 0,
        value,
        span: source.keys.get(pointer) as SourceSpan,
      };
      actions.push(action);
      if (EXECUTABLE_CONTAINERS.has(action.type))
        visit(value.actions, [...actionPath, 'actions'], action);
      if (action.type === 'If' && checkGraphContainer(value.else, [...actionPath, 'else']))
        visit(value.else.actions, [...actionPath, 'else', 'actions'], action);
      if (action.type === 'Switch') {
        if (checkGraphContainer(value.cases, [...actionPath, 'cases']))
          for (const [name, branch] of Object.entries(value.cases))
            if (checkGraphContainer(branch, [...actionPath, 'cases', name]))
              visit(branch.actions, [...actionPath, 'cases', name, 'actions'], action);
        if (checkGraphContainer(value.default, [...actionPath, 'default']))
          visit(value.default.actions, [...actionPath, 'default', 'actions'], action);
      }
    }
  }
  visit(parsed.definition.actions, ['actions'], null);
  const issues: Advisory[] = [];
  const scopes = new Map<string, Map<string, ActionRecord>>();
  for (const action of actions) {
    const key = scopePointer(action);
    if (!scopes.has(key)) scopes.set(key, new Map());
    scopes.get(key)?.set(action.name, action);
  }
  for (const scope of scopes.values()) {
    const dependencies = new Map<string, string[]>();
    for (const action of scope.values()) {
      const { runAfter } = action.value;
      const dependenciesByName = checkGraphContainer(runAfter, [...action.path, 'runAfter'])
        ? runAfter
        : {};
      const targets = Object.keys(dependenciesByName);
      dependencies.set(
        action.name,
        targets.filter((target) => target !== action.name && scope.has(target)),
      );
      for (const target of targets) {
        const statuses = dependenciesByName[target];
        if (
          !Array.isArray(statuses) ||
          !statuses.length ||
          statuses.some((status) => typeof status !== 'string' || !status.trim())
        )
          graphIssue ??= jsonPointer([...action.path, 'runAfter', target]);
        const code =
          target === action.name
            ? 'RUN_AFTER_SELF_REFERENCE'
            : !scope.has(target)
              ? 'RUN_AFTER_TARGET_MISSING'
              : null;
        if (code)
          issues.push({
            code,
            subject: `${action.name} → ${target}`,
            action,
            span: source.keys.get(jsonPointer([...action.path, 'runAfter', target])) ?? action.span,
          });
      }
    }
    const visited = new Set<string>();
    const stack: string[] = [];
    function cycle(name: string) {
      if (stack.includes(name)) {
        const members = stack.slice(stack.indexOf(name));
        const action = scope.get(name) as ActionRecord;
        issues.push({
          code: 'RUN_AFTER_CYCLE',
          subject: members.join(' → '),
          action,
          span: action.span,
        });
        return;
      }
      if (visited.has(name)) return;
      visited.add(name);
      stack.push(name);
      for (const target of dependencies.get(name) ?? []) cycle(target);
      stack.pop();
    }
    for (const name of scope.keys()) cycle(name);
  }
  type Variable = { name: string; action: ActionRecord; span: SourceSpan };
  const declarations = new Map<string, Variable>();
  const usages: Variable[] = [];
  let uncertainVariables = false;
  for (const action of actions) {
    const inputs = action.value.inputs;
    if (!isRecord(inputs)) continue;
    if (action.type === 'InitializeVariable' && Array.isArray(inputs.variables)) {
      inputs.variables.forEach((entry, index) => {
        if (!isRecord(entry) || typeof entry.name !== 'string') return;
        const key = entry.name.toLowerCase();
        const declaration = {
          name: entry.name,
          action,
          span:
            source.values.get(
              jsonPointer([...action.path, 'inputs', 'variables', index, 'name']),
            ) ?? action.span,
        };
        if (entry.name.startsWith('@')) uncertainVariables = true;
        if (declarations.has(key))
          issues.push({
            code: 'VARIABLE_DUPLICATE_INITIALIZATION',
            subject: entry.name,
            action,
            span: declaration.span,
          });
        else declarations.set(key, declaration);
      });
    }
    if (VARIABLE_WRITE_TYPES.has(action.type) && typeof inputs.name === 'string' && inputs.name) {
      if (inputs.name.startsWith('@')) uncertainVariables = true;
      else
        usages.push({
          name: inputs.name,
          action,
          span: source.values.get(jsonPointer([...action.path, 'inputs', 'name'])) ?? action.span,
        });
    }
  }
  const owners = new Map(actions.map((action) => [action.pointer, action]));
  for (const [name, value] of Object.entries(parsed.definition.triggers)) {
    const path = ['triggers', name];
    if (!checkGraphContainer(value, path)) continue;
    const pointer = jsonPointer(path);
    owners.set(pointer, {
      name,
      value,
      path,
      pointer,
      parent: null,
      depth: 0,
      type: typeof value.type === 'string' ? value.type : '',
      span: source.keys.get(pointer) as SourceSpan,
    });
  }
  const names = new Set(actions.map((action) => action.name.toLowerCase()));
  for (const [pointer, span] of source.values) {
    if (text[span.start] !== '"') continue;
    let parent = pointer;
    let field = '';
    let owner: ActionRecord | undefined;
    while (parent.includes('/')) {
      const separator = parent.lastIndexOf('/');
      field = parent.slice(separator + 1);
      parent = parent.slice(0, separator);
      owner = owners.get(parent);
      if (owner) break;
    }
    const scanned = expressionReferences(text, span);
    if (scanned.uncertainVariables) uncertainVariables = true;
    if (
      !owner ||
      !['inputs', 'expression', 'foreach', 'conditions', 'splitOn', 'recurrence'].includes(field)
    ) {
      // Unknown expression-bearing fields can hide a use. They must not create
      // missing-reference claims, but neither can we prove a variable unused.
      if (scanned.references.some((reference) => reference.functionName === 'variables'))
        uncertainVariables = true;
      continue;
    }
    for (const reference of scanned.references) {
      if (reference.functionName === 'variables')
        usages.push({ name: reference.name, action: owner, span: reference.span });
      else if (!names.has(reference.name.toLowerCase()))
        issues.push({
          code: 'ACTION_REFERENCE_MISSING',
          subject: reference.name,
          action: owner,
          span: reference.span,
        });
    }
  }
  const usedNames = new Set(usages.map((usage) => usage.name.toLowerCase()));
  for (const usage of usages)
    if (!declarations.has(usage.name.toLowerCase()))
      issues.push({
        code: 'VARIABLE_NOT_INITIALIZED',
        subject: usage.name,
        action: usage.action,
        span: usage.span,
      });
  if (!uncertainVariables)
    for (const [name, declaration] of declarations)
      if (!usedNames.has(name))
        issues.push({
          code: 'VARIABLE_UNUSED',
          subject: declaration.name,
          action: declaration.action,
          span: declaration.span,
        });
  return {
    ok: true as const,
    text,
    definition: parsed.definition,
    actions,
    issues,
    source,
    graphIssue,
  };
}

export type Analysis = Extract<ReturnType<typeof analyzeDefinition>, { ok: true }>;
export type ActionPair = { before: ActionRecord; after: ActionRecord; pureRename: boolean };
export type ActionPairs = {
  byBefore: ReadonlyMap<string, ActionPair>;
  byAfter: ReadonlyMap<string, ActionPair>;
  equivalent: (beforeValue: unknown, afterValue: unknown) => boolean;
};
type NameResolver = (name: string) => ActionNameResolution;
type NameResolvers = { before: NameResolver; after: NameResolver };

const actionNames = (analysis: Analysis): ReadonlySet<string> =>
  new Set(analysis.actions.map((action) => action.name.toLowerCase()));

// WDL action names are case-insensitive.
function nameResolvers(
  pairs: Iterable<ActionPair>,
  beforeNames: ReadonlySet<string>,
  afterNames: ReadonlySet<string>,
): NameResolvers {
  const targets = new Map<string, Set<string>>();
  for (const { before, after } of pairs) {
    const name = before.name.toLowerCase();
    targets.set(name, (targets.get(name) ?? new Set()).add(after.name.toLowerCase()));
  }
  return {
    before: (name) => {
      const key = name.toLowerCase();
      if (!beforeNames.has(key)) return { kind: afterNames.has(key) ? 'unpaired' : 'unbound' };
      const [afterName, ambiguous] = targets.get(key) ?? [];
      return afterName === undefined || ambiguous !== undefined
        ? { kind: 'unpaired' }
        : { kind: 'paired', afterName };
    },
    after: (name) => {
      const afterName = name.toLowerCase();
      return afterNames.has(afterName) ? { kind: 'paired', afterName } : { kind: 'unbound' };
    },
  };
}

function equivalentDynamicStrings(before: string, after: string, resolve: NameResolver) {
  return (
    before === after &&
    scanExpressionString(before).references.every(({ name }) => {
      const target = resolve(name);
      return (
        target.kind === 'unbound' ||
        (target.kind === 'paired' && target.afterName === name.toLowerCase())
      );
    })
  );
}

function equivalentStrings(before: string, after: string, resolvers: NameResolvers) {
  if (scanExpressionString(before).uncertainActionReferences)
    return equivalentDynamicStrings(before, after, resolvers.before);
  const mapped = mapExpressionActionReferences(before, resolvers.before);
  return mapped !== null && mapped === mapExpressionActionReferences(after, resolvers.after);
}

function equivalentRecords(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  resolvers: NameResolvers,
) {
  const beforeKeys = Object.keys(before);
  const afterKeys = Object.keys(after);
  if (beforeKeys.length !== afterKeys.length) return false;
  const afterByMappedKey = new Map<string, string>();
  for (const key of afterKeys) {
    const mapped = mapExpressionActionReferences(key, resolvers.after);
    if (mapped === null) continue;
    if (afterByMappedKey.has(mapped)) return false;
    afterByMappedKey.set(mapped, key);
  }
  const keepsDynamicKey = (key: string) =>
    Object.hasOwn(after, key) && equivalentStrings(key, key, resolvers);
  const matched = new Set<string>();
  return beforeKeys.every((key) => {
    const mapped = mapExpressionActionReferences(key, resolvers.before);
    if (mapped === null && !keepsDynamicKey(key)) return false;
    const counterpart = mapped === null ? key : afterByMappedKey.get(mapped);
    if (counterpart === undefined || matched.has(counterpart)) return false;
    matched.add(counterpart);
    return equivalentValues(before[key], after[counterpart], resolvers);
  });
}

function equivalentValues(before: unknown, after: unknown, resolvers: NameResolvers): boolean {
  if (typeof before === 'string' && typeof after === 'string')
    return equivalentStrings(before, after, resolvers);
  if (Array.isArray(before) && Array.isArray(after))
    return (
      before.length === after.length &&
      before.every((value, index) => equivalentValues(value, after[index], resolvers))
    );
  if (!isRecord(before) || !isRecord(after)) return before === after;
  return equivalentRecords(before, after, resolvers);
}

function withEmptiedChildActions(value: unknown) {
  if (!isRecord(value) || !isRecord(value.actions)) return value;
  const malformed = Object.entries(value.actions).filter(([, child]) => !isRecord(child));
  return { ...value, actions: Object.fromEntries(malformed) };
}

function ownActionConfig({ type, value }: ActionRecord): Record<string, unknown> {
  const config = { ...value };
  delete config.runAfter;
  if (EXECUTABLE_CONTAINERS.has(type)) Object.assign(config, withEmptiedChildActions(config));
  if (type === 'If' && isRecord(value.else)) config.else = withEmptiedChildActions(value.else);
  if (type === 'Switch') {
    if (isRecord(value.cases))
      config.cases = Object.fromEntries(
        Object.entries(value.cases).map(([key, branch]) => [key, withEmptiedChildActions(branch)]),
      );
    if (isRecord(value.default)) config.default = withEmptiedChildActions(value.default);
  }
  return config;
}

const isBareScope = (action: ActionRecord) =>
  action.type === 'Scope' &&
  Object.keys(action.value).every((key) => ['type', 'actions', 'runAfter'].includes(key));
const nameStem = (action: ActionRecord) => action.name.replace(/^\d+_/, '');

function operationMetadataId({ value }: ActionRecord) {
  const id = isRecord(value.metadata) ? value.metadata.operationMetadataId : null;
  return typeof id === 'string' ? id.trim() || null : null;
}
function operationId({ value }: ActionRecord) {
  const host = isRecord(value.inputs) ? value.inputs.host : null;
  return isRecord(host) && typeof host.operationId === 'string' ? host.operationId : null;
}

function signatureOf(value: unknown, resolve: NameResolver): string | null {
  if (typeof value === 'string') {
    const mapped = mapExpressionActionReferences(value, resolve);
    return mapped === null ? null : JSON.stringify(mapped);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const part = signatureOf(item, resolve);
      if (part === null) return null;
      parts.push(part);
    }
    return `[${parts.join()}]`;
  }
  if (!isRecord(value)) return JSON.stringify(value);
  const parts = new Map<string, string>();
  for (const [key, child] of Object.entries(value)) {
    const mapped = mapExpressionActionReferences(key, resolve);
    const part = signatureOf(child, resolve);
    if (mapped === null || part === null || parts.has(mapped)) return null;
    parts.set(mapped, `${JSON.stringify(mapped)}:${part}`);
  }
  return `{${[...parts.keys()]
    .sort()
    .map((key) => parts.get(key))
    .join()}}`;
}

function uniqueBy(actions: ActionRecord[], keyOf: (action: ActionRecord) => string | null) {
  const unique = new Map<string, ActionRecord>();
  const repeated = new Set<string>();
  for (const action of actions) {
    const key = keyOf(action);
    if (key === null || repeated.has(key)) continue;
    if (unique.delete(key)) repeated.add(key);
    else unique.set(key, action);
  }
  return unique;
}

function childrenByParent(actions: ActionRecord[]) {
  const children = new Map<string, ActionRecord[]>();
  for (const action of actions) {
    if (action.parent === null) continue;
    const siblings = children.get(action.parent);
    if (siblings) siblings.push(action);
    else children.set(action.parent, [action]);
  }
  return children;
}

function runAfterStatuses({ value: { runAfter = {} } }: ActionRecord) {
  if (!isRecord(runAfter)) return null;
  const result = new Map<string, string>();
  for (const [name, statuses] of Object.entries(runAfter)) {
    if (!Array.isArray(statuses) || statuses.some((status) => typeof status !== 'string'))
      return null;
    result.set(name, JSON.stringify([...new Set(statuses)].sort()));
  }
  return result;
}

type ReferencedActionNames = { names: ReadonlySet<string>; uncertain: boolean };
function referencedActionNames(analysis: Analysis): ReferencedActionNames {
  const names = new Set<string>();
  let uncertain = false;
  const visit = (value: unknown) => {
    if (typeof value === 'string') {
      const scanned = scanExpressionString(value);
      uncertain ||= scanned.uncertainActionReferences;
      for (const { name } of scanned.references) names.add(name.toLowerCase());
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (isRecord(value)) {
      Object.keys(value).forEach(visit);
      Object.values(value).forEach(visit);
    }
  };
  visit(analysis.definition);
  for (const { value } of analysis.actions)
    if (isRecord(value.runAfter))
      for (const name of Object.keys(value.runAfter)) names.add(name.toLowerCase());
  return { names, uncertain };
}

type ActionIndex = {
  actions: ActionRecord[];
  names: ReadonlySet<string>;
  byPointer: ReadonlyMap<string, ActionRecord>;
  children: ReadonlyMap<string, ActionRecord[]>;
};
const indexActions = (analysis: Analysis): ActionIndex => ({
  actions: analysis.actions,
  names: actionNames(analysis),
  byPointer: new Map(analysis.actions.map((action) => [action.pointer, action])),
  children: childrenByParent(analysis.actions),
});

function scopeAfterPairing(action: ActionRecord, byBefore: ReadonlyMap<string, ActionPair>) {
  if (action.parent === null) return scopePointer(action);
  const parent = byBefore.get(action.parent);
  return parent ? parent.after.pointer + scopePointer(action).slice(action.parent.length) : null;
}

function pairUnambiguousActions(before: ActionIndex, after: ActionIndex) {
  const byBefore = new Map<string, ActionPair>();
  const byAfter = new Map<string, ActionPair>();
  const connect = (left: ActionRecord, right: ActionRecord) => {
    const pair = { before: left, after: right, pureRename: false };
    byBefore.set(left.pointer, pair);
    byAfter.set(right.pointer, pair);
  };
  const unpairedBefore = () => before.actions.filter((action) => !byBefore.has(action.pointer));
  const unpairedAfter = () => after.actions.filter((action) => !byAfter.has(action.pointer));

  function matchPointersAndMetadata() {
    const beforeIds = uniqueBy(before.actions, operationMetadataId);
    const afterIds = uniqueBy(after.actions, operationMetadataId);
    const conflictingIds = new Set<ActionRecord>();
    for (const [id, left] of beforeIds) {
      const right = afterIds.get(id);
      if (right && right.pointer !== left.pointer) conflictingIds.add(left).add(right);
    }
    for (const left of before.actions) {
      const right = after.byPointer.get(left.pointer);
      if (right?.type === left.type && !conflictingIds.has(left) && !conflictingIds.has(right))
        connect(left, right);
    }
    for (const [id, left] of beforeIds) {
      const right = afterIds.get(id);
      if (
        right?.type === left.type &&
        !byBefore.has(left.pointer) &&
        !byAfter.has(right.pointer) &&
        operationId(left) === operationId(right)
      )
        connect(left, right);
    }
  }

  matchPointersAndMetadata();
  if (byBefore.size === before.actions.length || byAfter.size === after.actions.length)
    return { byBefore, byAfter };

  const uniqueBeforeNames = uniqueBy(before.actions, (action) => action.name.toLowerCase());
  const beforeSignatures = new Map<string, string>();
  const waitingOn = new Map<string, string>();
  const neverSignable = new Set<string>();
  const { after: resolveAfter } = nameResolvers([], before.names, after.names);
  const afterSignatures = new Map(
    unpairedAfter()
      .filter((action) => !isBareScope(action))
      .map((action) => [action.pointer, signatureOf(ownActionConfig(action), resolveAfter)]),
  );
  const resolveBefore: NameResolver = (name) => {
    const key = name.toLowerCase();
    if (!before.names.has(key)) return { kind: after.names.has(key) ? 'unpaired' : 'unbound' };
    const afterName = byBefore
      .get(uniqueBeforeNames.get(key)?.pointer ?? '')
      ?.after.name.toLowerCase();
    return afterName === undefined ? { kind: 'unpaired' } : { kind: 'paired', afterName };
  };

  function signBefore(left: ActionRecord) {
    if (isBareScope(left) || beforeSignatures.has(left.pointer) || neverSignable.has(left.pointer))
      return;
    const waitingFor = waitingOn.get(left.pointer);
    if (waitingFor !== undefined && !byBefore.has(waitingFor)) return;
    let blocker = null as string | null;
    let permanent = false;
    const trackingResolve: NameResolver = (name) => {
      const result = resolveBefore(name);
      if (result.kind === 'unpaired') {
        const target = uniqueBeforeNames.get(name.toLowerCase());
        if (target) blocker ??= target.pointer;
        else permanent = true;
      }
      return result;
    };
    const signature = signatureOf(ownActionConfig(left), trackingResolve);
    if (signature !== null) beforeSignatures.set(left.pointer, signature);
    else if (permanent || blocker === null) neverSignable.add(left.pointer);
    else waitingOn.set(left.pointer, blocker);
  }

  function matchSignatures(withinContainer: boolean) {
    const lefts = unpairedBefore();
    const rights = unpairedAfter();
    const keyOf = (scope: string | null, signature: string | null | undefined) => {
      if (!signature) return null;
      return withinContainer ? scope && `${scope} ${signature}` : signature;
    };
    lefts.forEach(signBefore);
    const candidates = uniqueBy(rights, (action) =>
      keyOf(scopePointer(action), afterSignatures.get(action.pointer)),
    );
    const matches = uniqueBy(lefts, (action) =>
      keyOf(scopeAfterPairing(action, byBefore), beforeSignatures.get(action.pointer)),
    );
    const beforeStems = new Set(lefts.map(nameStem));
    const afterStems = new Set(rights.map(nameStem));
    const stemClaimedElsewhere = (left: ActionRecord, right: ActionRecord) =>
      nameStem(left) !== nameStem(right) &&
      (afterStems.has(nameStem(left)) || beforeStems.has(nameStem(right)));
    for (const [key, left] of matches) {
      const right = candidates.get(key);
      if (right && !stemClaimedElsewhere(left, right)) connect(left, right);
    }
  }

  function matchBareScopesByChildren() {
    for (const left of unpairedBefore().filter(isBareScope).reverse()) {
      const children = before.children.get(left.pointer) ?? [];
      const targets = new Set(
        children.map((child) => byBefore.get(child.pointer)?.after.parent ?? null),
      );
      const [target] = targets;
      const right = target ? after.byPointer.get(target) : undefined;
      if (
        right &&
        targets.size === 1 &&
        isBareScope(right) &&
        !byAfter.has(right.pointer) &&
        after.children.get(right.pointer)?.length === children.length
      )
        connect(left, right);
    }
  }

  function matchEmptyBareScopes() {
    const emptyStem =
      ({ children }: ActionIndex) =>
      (action: ActionRecord) =>
        isBareScope(action) && !children.has(action.pointer) ? nameStem(action) || null : null;
    const candidates = uniqueBy(unpairedAfter(), emptyStem(after));
    for (const [stem, left] of uniqueBy(unpairedBefore(), emptyStem(before))) {
      const right = candidates.get(stem);
      if (right) connect(left, right);
    }
  }

  let previousSize: number;
  do {
    previousSize = byBefore.size;
    matchSignatures(true);
    matchSignatures(false);
    matchBareScopesByChildren();
    matchEmptyBareScopes();
  } while (byBefore.size !== previousSize);
  return { byBefore, byAfter };
}

function pairsKeepingContainerBranch(
  { actions }: ActionIndex,
  byBefore: ReadonlyMap<string, ActionPair>,
) {
  const kept = new Set<ActionPair | undefined>();
  for (const action of actions) {
    const pair = byBefore.get(action.pointer);
    if (
      pair &&
      scopeAfterPairing(action, byBefore) === scopePointer(pair.after) &&
      (action.parent === null || kept.has(byBefore.get(action.parent)))
    )
      kept.add(pair);
  }
  return kept;
}

function equivalentRunAfter(
  pair: ActionPair,
  before: ActionIndex,
  after: ActionIndex,
  byBefore: ReadonlyMap<string, ActionPair>,
) {
  const left = runAfterStatuses(pair.before);
  const right = runAfterStatuses(pair.after);
  if (!left || !right || left.size !== right.size) return false;
  return [...left].every(([name, statuses]) => {
    const beforePointer = siblingPointer(pair.before, name);
    if (!before.byPointer.has(beforePointer))
      return right.get(name) === statuses && !after.byPointer.has(siblingPointer(pair.after, name));
    const target = byBefore.get(beforePointer)?.after;
    return (
      target !== undefined &&
      scopePointer(target) === scopePointer(pair.after) &&
      right.get(target.name) === statuses
    );
  });
}

function markPureRenames(
  before: ActionIndex,
  after: ActionIndex,
  { byBefore, equivalent }: ActionPairs,
  referencedAfter: ReferencedActionNames,
) {
  const keepingBranch = pairsKeepingContainerBranch(before, byBefore);
  const equivalentSubtrees = new Set<ActionPair | undefined>();
  for (const action of [...before.actions].reverse()) {
    const pair = byBefore.get(action.pointer);
    if (!pair || !keepingBranch.has(pair)) continue;
    const children = before.children.get(action.pointer) ?? [];
    const oldName = action.name.toLowerCase();
    const keepsName = oldName === pair.after.name.toLowerCase();
    if (
      children.length !== (after.children.get(pair.after.pointer)?.length ?? 0) ||
      !children.every((child) => equivalentSubtrees.has(byBefore.get(child.pointer))) ||
      (!keepsName &&
        (referencedAfter.uncertain ||
          after.names.has(oldName) ||
          referencedAfter.names.has(oldName))) ||
      !equivalentRunAfter(pair, before, after, byBefore) ||
      !equivalent(ownActionConfig(action), ownActionConfig(pair.after))
    )
      continue;
    equivalentSubtrees.add(pair);
    pair.pureRename = action.pointer !== pair.after.pointer;
  }
}

export function pairActions(before: Analysis, after: Analysis): ActionPairs {
  const beforeIndex = indexActions(before);
  const afterIndex = indexActions(after);
  const { byBefore, byAfter } = pairUnambiguousActions(beforeIndex, afterIndex);
  const resolvers = nameResolvers(byBefore.values(), beforeIndex.names, afterIndex.names);
  const pairs: ActionPairs = {
    byBefore,
    byAfter,
    equivalent: (beforeValue, afterValue) => equivalentValues(beforeValue, afterValue, resolvers),
  };
  if ([...byBefore.values()].some((pair) => pair.before.pointer !== pair.after.pointer))
    markPureRenames(beforeIndex, afterIndex, pairs, referencedActionNames(after));
  return pairs;
}
