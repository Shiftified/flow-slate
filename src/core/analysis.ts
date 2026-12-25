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
    // JSON whitespace only: tab, line feed, carriage return and space.
    for (; offset < text.length; offset++) {
      const code = text.charCodeAt(offset);
      if (code !== 32 && code !== 10 && code !== 13 && code !== 9) return;
    }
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
  function value(pointer: string): SourceSpan {
    space();
    const start = offset;
    if (text[offset] === '{') {
      const members: SourceProperty[] = [];
      properties.set(pointer, members);
      offset++;
      space();
      while (text[offset] !== '}') {
        const key = string();
        const name = JSON.parse(text.slice(key.start, key.end)) as string;
        const childPointer = `${pointer}/${escapePointer(name)}`;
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
        members.push({ name, key, value: value(childPointer) });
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
        value(`${pointer}/${index}`);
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
  value('');
  return { keys, values, properties };
}

function traverseExecutableActions<TParent>(
  root: unknown,
  initialParent: TParent,
  isContainer: (value: unknown, path: string[]) => value is Record<string, unknown>,
  onAction: (
    entry: {
      name: string;
      type: string;
      path: string[];
      pointer: string;
      value: Record<string, unknown>;
    },
    parent: TParent,
  ) => TParent,
): void {
  function visit(container: unknown, path: string[], parent: TParent) {
    if (!isContainer(container, path)) return;
    for (const [name, value] of Object.entries(container)) {
      const actionPath = [...path, name];
      if (!isContainer(value, actionPath)) continue;
      const type = typeof value.type === 'string' ? value.type : '';
      const nextParent = onAction(
        {
          name,
          type,
          path: actionPath,
          pointer: jsonPointer(actionPath),
          value,
        },
        parent,
      );
      if (EXECUTABLE_CONTAINERS.has(type))
        visit(value.actions, [...actionPath, 'actions'], nextParent);
      if (type === 'If' && isContainer(value.else, [...actionPath, 'else']))
        visit(value.else.actions, [...actionPath, 'else', 'actions'], nextParent);
      if (type === 'Switch') {
        if (isContainer(value.cases, [...actionPath, 'cases']))
          for (const [branchName, branch] of Object.entries(value.cases))
            if (isContainer(branch, [...actionPath, 'cases', branchName]))
              visit(branch.actions, [...actionPath, 'cases', branchName, 'actions'], nextParent);
        if (isContainer(value.default, [...actionPath, 'default']))
          visit(value.default.actions, [...actionPath, 'default', 'actions'], nextParent);
      }
    }
  }
  visit(root, ['actions'], initialParent);
}

export function walkExecutableActions(
  container: unknown,
  onAction: (entry: {
    name: string;
    type: string;
    path: string[];
    pointer: string;
    value: Record<string, unknown>;
  }) => void,
): void {
  traverseExecutableActions<undefined>(
    container,
    undefined,
    (value): value is Record<string, unknown> => isRecord(value),
    (entry) => {
      onAction(entry);
      return undefined;
    },
  );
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
  traverseExecutableActions<ActionRecord | null>(
    parsed.definition.actions,
    null,
    checkGraphContainer,
    ({ name, type, path: actionPath, pointer, value }, parent) => {
      const action: ActionRecord = {
        name,
        type,
        path: actionPath,
        pointer,
        parent: parent?.pointer ?? null,
        depth: parent ? parent.depth + 1 : 0,
        value,
        span: source.keys.get(pointer) as SourceSpan,
      };
      actions.push(action);
      return action;
    },
  );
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
    const scanned = expressionReferences(text, span);
    if (scanned.uncertainVariables) uncertainVariables = true;
    if (!scanned.references.length) continue;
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

export function ownActionConfig({ type, value }: ActionRecord): Record<string, unknown> {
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

  function matchSignatures(within: 'container' | 'anywhere' | 'sameStem') {
    const lefts = unpairedBefore();
    const rights = unpairedAfter();
    const keyOf = (
      action: ActionRecord,
      scope: string | null,
      signature: string | null | undefined,
    ) => {
      if (!signature) return null;
      if (within === 'container') return scope && `${scope} ${signature}`;
      return within === 'sameStem' ? `${nameStem(action)} ${signature}` : signature;
    };
    lefts.forEach(signBefore);
    const candidates = uniqueBy(rights, (action) =>
      keyOf(action, scopePointer(action), afterSignatures.get(action.pointer)),
    );
    const matches = uniqueBy(lefts, (action) =>
      keyOf(action, scopeAfterPairing(action, byBefore), beforeSignatures.get(action.pointer)),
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
    matchSignatures('container');
    matchSignatures('anywhere');
    matchSignatures('sameStem');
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

export function keptContainerBranches(
  before: Analysis,
  pairs: ActionPairs,
): ReadonlySet<ActionPair | undefined> {
  return pairsKeepingContainerBranch(indexActions(before), pairs.byBefore);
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

const isContainerActionType = (type: string) =>
  EXECUTABLE_CONTAINERS.has(type) || type === 'Switch';

const OWN_ITEM_INPUTS = new Map([
  ['Select', 'select'],
  ['Query', 'where'],
  ['Table', 'columns'],
]);

const VARIABLE_READ_WRITE_TYPES = new Set([
  'IncrementVariable',
  'DecrementVariable',
  'AppendToStringVariable',
  'AppendToArrayVariable',
]);

export type ScannedStepUsage = {
  referencedActions: string[];
  resultTargets: string[];
  readVariables: string[];
  initializedVariables: string[];
  writtenVariables: string[];
  usesTrigger: boolean;
  usesLoopItem: boolean;
  uncertain: boolean;
};

function createEmptyStepUsage(): ScannedStepUsage {
  return {
    referencedActions: [],
    resultTargets: [],
    readVariables: [],
    initializedVariables: [],
    writtenVariables: [],
    usesTrigger: false,
    usesLoopItem: false,
    uncertain: false,
  };
}

function scanValueExpressions(value: unknown, countLoopItem: boolean, target: ScannedStepUsage) {
  const scanText = (text: string) => {
    const scanned = scanExpressionString(text);
    for (const reference of scanned.references) target.referencedActions.push(reference.name);
    for (const name of scanned.resultReferences) target.resultTargets.push(name);
    for (const variable of scanned.variableReferences) target.readVariables.push(variable);
    if (scanned.hasTriggerReference) target.usesTrigger = true;
    if (countLoopItem && scanned.hasItemCall) target.usesLoopItem = true;
    if (scanned.uncertainActionReferences || scanned.uncertainVariableReferences)
      target.uncertain = true;
  };
  if (typeof value === 'string') {
    scanText(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) scanValueExpressions(item, countLoopItem, target);
    return;
  }
  if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      scanText(key);
      scanValueExpressions(child, countLoopItem, target);
    }
  }
}

export function scanActionUsage(action: ActionRecord): ScannedStepUsage {
  const usage = createEmptyStepUsage();
  const config = ownActionConfig(action);
  const ownItemKey = OWN_ITEM_INPUTS.get(action.type);
  for (const [key, child] of Object.entries(config)) {
    scanValueExpressions(key, true, usage);
    if (key === 'inputs' && ownItemKey && isRecord(child)) {
      for (const [inputKey, inputValue] of Object.entries(child)) {
        scanValueExpressions(inputKey, true, usage);
        scanValueExpressions(inputValue, inputKey !== ownItemKey, usage);
      }
    } else {
      scanValueExpressions(child, true, usage);
    }
  }
  const { inputs } = action.value;
  if (isRecord(inputs)) {
    if (action.type === 'InitializeVariable' && Array.isArray(inputs.variables)) {
      for (const entry of inputs.variables) {
        if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name) continue;
        if (entry.name.startsWith('@')) usage.uncertain = true;
        else {
          usage.initializedVariables.push(entry.name);
          usage.writtenVariables.push(entry.name);
        }
      }
    }
    if (VARIABLE_WRITE_TYPES.has(action.type) && typeof inputs.name === 'string' && inputs.name) {
      if (inputs.name.startsWith('@')) usage.uncertain = true;
      else {
        usage.writtenVariables.push(inputs.name);
        if (VARIABLE_READ_WRITE_TYPES.has(action.type)) usage.readVariables.push(inputs.name);
      }
    }
  }
  return usage;
}

function scanTriggerUsage(trigger: Record<string, unknown>): ScannedStepUsage {
  const usage = createEmptyStepUsage();
  scanValueExpressions(trigger, false, usage);
  return usage;
}

export type ScopeLockTarget = {
  pointer: string;
  name: string;
  type: string;
  isContainer: boolean;
};
export type ScopeLockOutputContract = {
  name: string;
  pointer: string;
  referencedBy: string[];
};
export type ScopeLockVariableContract = {
  name: string;
  initializedInside: boolean;
  referencedOutside: string[];
};
export type ScopeLockContract = {
  targets: ScopeLockTarget[];
  referencedOutputs: ScopeLockOutputContract[];
  sharedVariables: ScopeLockVariableContract[];
  uncertainReferences: boolean;
};

export function normalizeScopeLock(analysis: Analysis, pointers: Iterable<string>): string[] {
  const requested = new Set(pointers);
  const valid = analysis.actions
    .map((action) => action.pointer)
    .filter((pointer) => requested.has(pointer));
  return valid.filter(
    (pointer) => !valid.some((other) => other !== pointer && pointer.startsWith(`${other}/`)),
  );
}

export function toggleScopeLockPointers(
  analysis: Analysis,
  current: ReadonlySet<string>,
  targetPointer: string,
): Set<string> {
  if (!analysis.actions.some((action) => action.pointer === targetPointer)) return new Set(current);
  const next = new Set(normalizeScopeLock(analysis, current));
  if (next.has(targetPointer)) {
    next.delete(targetPointer);
    return next;
  }
  for (const pointer of next) {
    if (pointer.startsWith(`${targetPointer}/`) || targetPointer.startsWith(`${pointer}/`))
      next.delete(pointer);
  }
  next.add(targetPointer);
  return new Set(normalizeScopeLock(analysis, next));
}

export function describeScopeLock(
  analysis: Analysis,
  lockedPointers: Iterable<string>,
): ScopeLockContract | null {
  const roots = normalizeScopeLock(analysis, lockedPointers);
  if (!roots.length) return null;
  const byPointer = new Map(analysis.actions.map((action) => [action.pointer, action]));
  const isInside = (pointer: string) =>
    roots.some((root) => pointer === root || pointer.startsWith(`${root}/`));
  const inside = analysis.actions.filter((action) => isInside(action.pointer));
  const outside = analysis.actions.filter((action) => !isInside(action.pointer));
  const triggers = Object.entries(analysis.definition.triggers).filter(
    (entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]),
  );

  const targets: ScopeLockTarget[] = roots.map((pointer) => {
    const action = byPointer.get(pointer) as ActionRecord;
    return {
      pointer,
      name: action.name,
      type: action.type,
      isContainer: isContainerActionType(action.type),
    };
  });

  const insideByName = new Map<string, ActionRecord>();
  for (const action of inside) {
    const key = action.name.toLowerCase();
    if (!insideByName.has(key)) insideByName.set(key, action);
  }

  const insideVariables = new Map<string, { name: string; initializedInside: boolean }>();
  for (const action of inside) {
    const usage = scanActionUsage(action);
    for (const name of usage.initializedVariables) {
      const key = name.toLowerCase();
      insideVariables.set(key, { name, initializedInside: true });
    }
    for (const name of [...usage.writtenVariables, ...usage.readVariables]) {
      const key = name.toLowerCase();
      if (!insideVariables.has(key)) insideVariables.set(key, { name, initializedInside: false });
    }
  }

  const outputReferencingOwners = new Map<string, Set<string>>();
  const recordOutputOwner = (target: ActionRecord, ownerName: string) => {
    let owners = outputReferencingOwners.get(target.pointer);
    if (!owners) {
      owners = new Set();
      outputReferencingOwners.set(target.pointer, owners);
    }
    owners.add(ownerName);
  };

  const outsideVariables = new Map<string, { declaredName?: string; owners: Set<string> }>();
  const recordOutsideVariable = (name: string, ownerName: string, declared = false) => {
    const key = name.toLowerCase();
    let entry = outsideVariables.get(key);
    if (!entry) {
      entry = { owners: new Set() };
      outsideVariables.set(key, entry);
    }
    if (declared && entry.declaredName === undefined) entry.declaredName = name;
    entry.owners.add(ownerName);
  };

  let uncertainReferences = false;
  for (const action of outside) {
    const usage = scanActionUsage(action);
    if (usage.uncertain) uncertainReferences = true;
    for (const referencedName of usage.referencedActions) {
      const target = insideByName.get(referencedName.toLowerCase());
      if (target) recordOutputOwner(target, action.name);
    }
    if (isRecord(action.value.runAfter)) {
      for (const prerequisiteName of Object.keys(action.value.runAfter)) {
        const sibling = byPointer.get(siblingPointer(action, prerequisiteName));
        if (sibling && isInside(sibling.pointer)) recordOutputOwner(sibling, action.name);
      }
    }
    for (const name of usage.initializedVariables) recordOutsideVariable(name, action.name, true);
    for (const name of [...usage.writtenVariables, ...usage.readVariables])
      recordOutsideVariable(name, action.name);
  }

  for (const [triggerName, triggerValue] of triggers) {
    const usage = scanTriggerUsage(triggerValue);
    if (usage.uncertain) uncertainReferences = true;
    for (const referencedName of usage.referencedActions) {
      const target = insideByName.get(referencedName.toLowerCase());
      if (target) recordOutputOwner(target, triggerName);
    }
    for (const name of usage.readVariables) recordOutsideVariable(name, triggerName);
  }

  const referencedOutputs: ScopeLockOutputContract[] = [];
  for (const action of inside) {
    const owners = outputReferencingOwners.get(action.pointer);
    if (owners?.size)
      referencedOutputs.push({
        name: action.name,
        pointer: action.pointer,
        referencedBy: [...owners],
      });
  }

  const sharedVariables: ScopeLockVariableContract[] = [];
  for (const [key, insideEntry] of insideVariables) {
    const outsideEntry = outsideVariables.get(key);
    if (!outsideEntry?.owners.size) continue;
    sharedVariables.push({
      name: insideEntry.initializedInside
        ? insideEntry.name
        : (outsideEntry.declaredName ?? insideEntry.name),
      initializedInside: insideEntry.initializedInside,
      referencedOutside: [...outsideEntry.owners],
    });
  }

  return {
    targets,
    referencedOutputs,
    sharedVariables,
    uncertainReferences,
  };
}

export type ActionBoundaryKind = 'external' | 'termination' | 'internal';
export type ReachabilityItem = {
  pointer: string;
  name: string;
  type: string;
  boundary: ActionBoundaryKind;
  operationLabel: string | null;
};
export type ReachabilityReport = {
  originPointers: string[];
  data: ReachabilityItem[];
  controlOnly: ReachabilityItem[];
  unreachable: ReachabilityItem[];
  hasDynamicReferences: boolean;
  terminateChanged: boolean;
};

export function classifyActionBoundary(action: ActionRecord): ActionBoundaryKind {
  const type = action.type.trim();
  if (/^(?:Terminate|Response)$/i.test(type)) return 'termination';
  if (
    /^(?:(?:Open)?ApiConnection(?:Webhook|Notification)?|Http(?:Webhook)?|Workflow|ApiManagement|Function)$/i.test(
      type,
    )
  )
    return 'external';
  return 'internal';
}

export function formatOperationLabel(action: ActionRecord): string | null {
  const inputs = isRecord(action.value.inputs) ? action.value.inputs : null;
  const host = isRecord(inputs?.host) ? inputs.host : null;
  const apiConnector =
    typeof host?.apiId === 'string' && host.apiId.trim()
      ? (host.apiId.split('/').filter(Boolean).at(-1) ?? '')
      : '';
  const connector =
    apiConnector || (typeof host?.connectionName === 'string' ? host.connectionName.trim() : '');
  const operation = typeof host?.operationId === 'string' ? host.operationId.trim() : '';
  if (connector && operation) return `${connector} · ${operation}`;
  if (connector || operation) return connector || operation;
  if (
    /^Http(?:Webhook)?$/i.test(action.type.trim()) &&
    typeof inputs?.method === 'string' &&
    inputs.method.trim() &&
    !inputs.method.trim().startsWith('@')
  )
    return `${action.type} · ${inputs.method.trim()}`;
  return action.type || null;
}

export function analyzeReachability(
  analysis: Analysis,
  originPointers: Iterable<string>,
  options?: {
    expandContainers?: boolean;
    seedVariables?: Iterable<string>;
    terminateChanged?: boolean;
  },
): ReachabilityReport {
  const expandContainers = options?.expandContainers ?? true;
  const terminateChanged = options?.terminateChanged ?? false;
  const requested = new Set(originPointers);

  const triggers = Object.entries(analysis.definition.triggers)
    .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
    .map(([name, value]) => ({ name, pointer: jsonPointer(['triggers', name]), value }));
  const originTriggers = triggers.filter((trigger) => requested.has(trigger.pointer));

  const directOriginActions = analysis.actions.filter((action) => requested.has(action.pointer));
  const originActions = expandContainers
    ? analysis.actions.filter((action) =>
        directOriginActions.some(
          (origin) =>
            action.pointer === origin.pointer || action.pointer.startsWith(`${origin.pointer}/`),
        ),
      )
    : directOriginActions;
  const resolvedOriginPointers = [
    ...originTriggers.map((trigger) => trigger.pointer),
    ...originActions.map((action) => action.pointer),
  ];
  const originSet = new Set(resolvedOriginPointers);

  const byPointer = new Map(analysis.actions.map((action) => [action.pointer, action]));
  const children = childrenByParent(analysis.actions);
  const topLevelActions = analysis.actions.filter((action) => action.parent === null);
  const scopes = new Map<string, Map<string, ActionRecord>>();
  for (const action of analysis.actions) {
    const scope = scopePointer(action);
    let members = scopes.get(scope);
    if (!members) {
      members = new Map();
      scopes.set(scope, members);
    }
    members.set(action.name, action);
  }
  const dependentsByPointer = new Map<string, string[]>();
  for (const action of analysis.actions) {
    if (!isRecord(action.value.runAfter)) continue;
    const members = scopes.get(scopePointer(action));
    for (const prerequisiteName of Object.keys(action.value.runAfter)) {
      const prerequisite = members?.get(prerequisiteName);
      if (!prerequisite || prerequisite.pointer === action.pointer) continue;
      const dependents = dependentsByPointer.get(prerequisite.pointer);
      if (dependents) dependents.push(action.pointer);
      else dependentsByPointer.set(prerequisite.pointer, [action.pointer]);
    }
  }

  const isEntryAction = (action: ActionRecord) =>
    action.value.runAfter === undefined ||
    (isRecord(action.value.runAfter) && Object.keys(action.value.runAfter).length === 0);

  const propagateExecution = (
    initialEntries: readonly string[],
    bubbleOrigins: readonly ActionRecord[],
    enterOriginContainers: boolean,
  ): Set<string> => {
    const reachable = new Set<string>();
    const enterContainer = (containerPointer: string) => {
      for (const child of children.get(containerPointer) ?? []) {
        if (isEntryAction(child)) enterDown(child.pointer);
      }
    };
    const enterDown = (pointer: string) => {
      if (reachable.has(pointer)) return;
      reachable.add(pointer);
      const action = byPointer.get(pointer);
      if (action && isContainerActionType(action.type)) enterContainer(pointer);
      for (const successor of dependentsByPointer.get(pointer) ?? []) enterDown(successor);
    };
    for (const pointer of initialEntries) enterDown(pointer);
    for (const origin of bubbleOrigins) {
      if (enterOriginContainers && isContainerActionType(origin.type))
        enterContainer(origin.pointer);
      for (
        let current: ActionRecord | undefined = origin;
        current;
        current = current.parent ? byPointer.get(current.parent) : undefined
      ) {
        for (const successor of dependentsByPointer.get(current.pointer) ?? [])
          enterDown(successor);
      }
    }
    return reachable;
  };

  const triggerEntries =
    originTriggers.length > 0
      ? topLevelActions.filter(isEntryAction).map((action) => action.pointer)
      : [];
  const executionReachable = propagateExecution(triggerEntries, originActions, !expandContainers);

  const executionFromCache = new Map<string, Set<string>>();
  const executionFrom = (action: ActionRecord): Set<string> => {
    const cached = executionFromCache.get(action.pointer);
    if (cached) return cached;
    const computed = propagateExecution([], [action], true);
    executionFromCache.set(action.pointer, computed);
    return computed;
  };

  const chainCache = new Map<string, ActionRecord[]>();
  const selfChain = (action: ActionRecord): ActionRecord[] => {
    const cached = chainCache.get(action.pointer);
    if (cached) return cached;
    const parent = action.parent ? byPointer.get(action.parent) : undefined;
    const chain = parent ? [...selfChain(parent), action] : [action];
    chainCache.set(action.pointer, chain);
    return chain;
  };

  const enclosingForeach = new Map<string, ActionRecord | null>();
  for (const action of analysis.actions) {
    const chain = selfChain(action);
    let nearest: ActionRecord | null = null;
    for (let index = chain.length - 2; index >= 0; index--) {
      if (chain[index]?.type === 'Foreach') {
        nearest = chain[index] as ActionRecord;
        break;
      }
    }
    enclosingForeach.set(action.pointer, nearest);
  }

  const canObserveWrite = (writer: ActionRecord | null, reader: ActionRecord): boolean => {
    if (writer === null) return true;
    if (executionFrom(writer).has(reader.pointer)) return true;
    const writerChain = selfChain(writer);
    const readerChain = selfChain(reader);
    let lcaIndex = -1;
    const minLength = Math.min(writerChain.length, readerChain.length);
    while (
      lcaIndex + 1 < minLength &&
      writerChain[lcaIndex + 1]?.pointer === readerChain[lcaIndex + 1]?.pointer
    )
      lcaIndex++;
    for (let index = 0; index <= lcaIndex; index++) {
      const ancestor = writerChain[index] as ActionRecord;
      if (ancestor.type === 'Until' && ancestor.pointer !== writer.pointer) return true;
      if (
        ancestor.type === 'Foreach' &&
        ancestor.pointer !== writer.pointer &&
        ancestor.pointer !== reader.pointer
      )
        return true;
    }
    if (executionFrom(reader).has(writer.pointer)) return false;
    const lca = lcaIndex >= 0 ? writerChain[lcaIndex] : null;
    if (lca && (lca.type === 'If' || lca.type === 'Switch')) {
      const writerBranchChild = writerChain[lcaIndex + 1];
      const readerBranchChild = readerChain[lcaIndex + 1];
      if (
        writerBranchChild &&
        readerBranchChild &&
        scopePointer(writerBranchChild) !== scopePointer(readerBranchChild)
      )
        return false;
    }
    return true;
  };

  type PreScannedAction = {
    referencedActions: Set<string>;
    resultTargets: Set<string>;
    readVariables: Set<string>;
    writtenVariables: Set<string>;
    usesTrigger: boolean;
    usesLoopItem: boolean;
    uncertain: boolean;
  };
  const preScanned = new Map<string, PreScannedAction>();
  let hasDynamicReferences = false;
  for (const action of analysis.actions) {
    const usage = scanActionUsage(action);
    if (usage.uncertain) hasDynamicReferences = true;
    preScanned.set(action.pointer, {
      referencedActions: new Set(usage.referencedActions.map((name) => name.toLowerCase())),
      resultTargets: new Set(usage.resultTargets.map((name) => name.toLowerCase())),
      readVariables: new Set(usage.readVariables.map((name) => name.toLowerCase())),
      writtenVariables: new Set(usage.writtenVariables.map((name) => name.toLowerCase())),
      usesTrigger: usage.usesTrigger,
      usesLoopItem: usage.usesLoopItem,
      uncertain: usage.uncertain,
    });
  }
  for (const trigger of triggers) {
    if (scanTriggerUsage(trigger.value).uncertain) hasDynamicReferences = true;
  }

  const taintedActionNames = new Set<string>();
  const taintedResultContainers = new Set<string>();
  const taintedForeachPointers = new Set<string>();
  const taintedVariableWriters = new Map<string, Set<ActionRecord | null>>();
  const addVariableWriter = (variable: string, writer: ActionRecord | null) => {
    let writers = taintedVariableWriters.get(variable);
    if (!writers) {
      writers = new Set();
      taintedVariableWriters.set(variable, writers);
    }
    writers.add(writer);
  };
  const taintFromAction = (action: ActionRecord) => {
    const lowerName = action.name.toLowerCase();
    taintedActionNames.add(lowerName);
    for (const step of selfChain(action)) taintedResultContainers.add(step.name.toLowerCase());
    if (action.type === 'Foreach') taintedForeachPointers.add(action.pointer);
    const info = preScanned.get(action.pointer);
    if (info) {
      for (const variable of info.writtenVariables) addVariableWriter(variable, action);
    }
  };

  for (const origin of originActions) taintFromAction(origin);
  for (const variable of options?.seedVariables ?? [])
    addVariableWriter(variable.toLowerCase(), null);
  const taintedTrigger = originTriggers.length > 0;

  const dataReachable = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const action of analysis.actions) {
      if (originSet.has(action.pointer) || dataReachable.has(action.pointer)) continue;
      const info = preScanned.get(action.pointer) as PreScannedAction;
      const loop = enclosingForeach.get(action.pointer);
      const reached =
        (taintedTrigger && info.usesTrigger) ||
        [...info.referencedActions].some((name) => taintedActionNames.has(name)) ||
        [...info.resultTargets].some((name) => taintedResultContainers.has(name)) ||
        (info.usesLoopItem &&
          loop !== null &&
          loop !== undefined &&
          taintedForeachPointers.has(loop.pointer)) ||
        [...info.readVariables].some((variable) => {
          const writers = taintedVariableWriters.get(variable);
          return (
            writers !== undefined && [...writers].some((writer) => canObserveWrite(writer, action))
          );
        });
      if (reached) {
        dataReachable.add(action.pointer);
        taintFromAction(action);
        changed = true;
      }
    }
  }

  const toItem = (action: ActionRecord): ReachabilityItem => ({
    pointer: action.pointer,
    name: action.name,
    type: action.type,
    boundary: classifyActionBoundary(action),
    operationLabel: formatOperationLabel(action),
  });

  const data: ReachabilityItem[] = [];
  const controlOnly: ReachabilityItem[] = [];
  const unreachable: ReachabilityItem[] = [];
  for (const action of analysis.actions) {
    if (originSet.has(action.pointer)) continue;
    if (dataReachable.has(action.pointer)) data.push(toItem(action));
    else if (executionReachable.has(action.pointer)) controlOnly.push(toItem(action));
    else unreachable.push(toItem(action));
  }

  return {
    originPointers: resolvedOriginPointers,
    data,
    controlOnly,
    unreachable,
    hasDynamicReferences,
    terminateChanged,
  };
}
