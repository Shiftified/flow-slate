import { analyzeDefinition, jsonPointer } from './analysis.js';
import { type FlowDefinition, isRecord, structurallyEqual } from './definition.js';
export const PATCH_ISSUES = [
  'PATCH_INVALID',
  'PATCH_AMBIGUOUS',
  'PATCH_TOO_LARGE',
  'PATCH_BASE_MISMATCH',
  'PATCH_PATH_INVALID',
  'PATCH_OUTSIDE_SCOPE',
  'PATCH_RESULT_INVALID',
  'PATCH_DONOR_PLACEHOLDER',
] as const;
export class PatchError extends Error {
  constructor(
    public readonly code: (typeof PATCH_ISSUES)[number],
    public readonly path: string | null = null,
  ) {
    super(code);
  }
}
export type PatchOperation = { op: 'add' | 'remove' | 'replace'; path: string; value?: unknown };
export type PatchEnvelope = {
  baseSha256: string;
  summary: string;
  patch: PatchOperation[];
  messageMarkdown?: string;
};
export const MAX_PATCH_OPERATIONS = 500;
export function pointer(path: string): string[] {
  if (path === '') return [];
  if (!path.startsWith('/')) throw new PatchError('PATCH_PATH_INVALID', path);
  return path
    .slice(1)
    .split('/')
    .map((part) => {
      if (/~(?![01])/.test(part)) throw new PatchError('PATCH_PATH_INVALID', path);
      const token = part.replace(/~1/g, '/').replace(/~0/g, '~');
      if (['__proto__', 'constructor', 'prototype'].includes(token))
        throw new PatchError('PATCH_PATH_INVALID', path);
      return token;
    });
}
export type AnswerChoice = {
  text: string;
  summary: string;
  count: number;
  firstPath?: string;
  firstValue?: string;
};
export class AmbiguousAnswer extends PatchError {
  constructor(readonly choices: readonly AnswerChoice[]) {
    super('PATCH_AMBIGUOUS');
  }
}

const MAX_PROSE_BRACKETS = 16;
function* scanAnswers(text: string) {
  // Only consider whole top-level objects. An example nested inside an array or
  // another response must never become the user's edit.
  let depth = 0;
  let start = 0;
  let quoted = false;
  let proseBrackets = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length) {
      // An unclosed bracket in prose must not hide the answer after it. An
      // unclosed JSON value is a cut-off answer, and nothing inside it counts.
      // Every retry reads to the end again, so a pasted source file gets only a few.
      if (
        !depth ||
        ++proseBrackets > MAX_PROSE_BRACKETS ||
        /^[{[]\s*(?:["{[/\d-]|true\b|false\b|null\b)/.test(text.slice(start))
      )
        return;
      i = start;
      depth = 0;
      quoted = false;
      continue;
    }
    const ch = text[i];
    if (quoted) {
      if (ch === '\\') i++;
      else if (ch === '"') quoted = false;
    } else if (depth && ch === '"') quoted = true;
    else if (ch === '{' || ch === '[') {
      // A quoted bracket in prose can also start a wrapper like "["example", ...].
      // Keep the wrapper if the string continues with an escape or a JSON delimiter.
      if (
        !depth &&
        text[i - 1] === '"' &&
        text[i + 1] === '"' &&
        !/^"[^"\\\r\n]*(?:\\|"\s*[:,\]}])/.test(text.slice(i + 1))
      )
        continue;
      if (depth++ === 0) start = i;
    } else if (depth && (ch === '}' || ch === ']') && --depth === 0) {
      const body = text.slice(start, i + 1);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        continue;
      }
      if (
        !isRecord(parsed) ||
        !Object.hasOwn(parsed, 'baseSha256') ||
        !Object.hasOwn(parsed, 'patch') ||
        !Object.hasOwn(parsed, 'summary')
      )
        continue;
      yield { raw: parsed, text: body };
    }
  }
}

export function parseAnswer(text: string): PatchEnvelope {
  const candidates: { raw: Record<string, unknown>; text: string }[] = [];
  const answerBlocks = text.split(/^[ \t]*(?:`{3,}|~{3,})[\w+. \t-]*$/m);
  for (const block of answerBlocks) {
    for (const candidate of scanAnswers(block)) {
      if (!candidates.some((prior) => structurallyEqual(prior.raw, candidate.raw)))
        candidates.push(candidate);
    }
  }
  if (candidates.length > 1) {
    throw new AmbiguousAnswer(
      candidates.map(({ raw, text }) => {
        const patch = Array.isArray(raw.patch) ? raw.patch : [];
        const first = patch[0];
        const path = first?.path;
        return {
          text,
          summary: typeof raw.summary === 'string' ? raw.summary : '',
          count: patch.length,
          ...(first?.value !== undefined ? { firstValue: JSON.stringify(first.value) } : {}),
          ...(typeof path === 'string' ? { firstPath: path } : {}),
        };
      }),
    );
  }
  return validateAnswer(candidates[0]?.raw);
}

function validateAnswer(raw: unknown): PatchEnvelope {
  if (
    !isRecord(raw) ||
    Object.keys(raw).some(
      (key) => !['baseSha256', 'summary', 'patch', 'messageMarkdown'].includes(key),
    ) ||
    typeof raw.baseSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(raw.baseSha256) ||
    typeof raw.summary !== 'string' ||
    !raw.summary.trim() ||
    !Array.isArray(raw.patch) ||
    (raw.messageMarkdown !== undefined &&
      (typeof raw.messageMarkdown !== 'string' || !raw.messageMarkdown.trim()))
  )
    throw new PatchError('PATCH_INVALID');
  if (raw.patch.length > MAX_PATCH_OPERATIONS) throw new PatchError('PATCH_TOO_LARGE');
  for (const operation of raw.patch) {
    if (
      !isRecord(operation) ||
      typeof operation.op !== 'string' ||
      !['add', 'remove', 'replace'].includes(operation.op) ||
      typeof operation.path !== 'string' ||
      Object.keys(operation).some((key) => !['op', 'path', 'value', 'comment'].includes(key)) ||
      (operation.comment !== undefined && typeof operation.comment !== 'string') ||
      (operation.op !== 'remove' && !Object.hasOwn(operation, 'value'))
    )
      throw new PatchError('PATCH_INVALID');
    pointer(operation.path);
    delete operation.comment;
  }
  return raw as PatchEnvelope;
}
function arrayIndex(token: string, length: number, append: boolean, path: string): number {
  if (append && token === '-') return length;
  const index = Number(token);
  if (
    !/^(0|[1-9]\d*)$/.test(token) ||
    !Number.isSafeInteger(index) ||
    index > length - (append ? 0 : 1)
  )
    throw new PatchError('PATCH_PATH_INVALID', path);
  return index;
}
const DONOR_PLACEHOLDER_PREFIX = '__DONOR_';
function assertNoDonorPlaceholder(value: unknown, currentPath: string): void {
  if (typeof value === 'string') {
    if (value.includes(DONOR_PLACEHOLDER_PREFIX))
      throw new PatchError('PATCH_DONOR_PLACEHOLDER', currentPath);
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      assertNoDonorPlaceholder(value[index], `${currentPath}/${index}`);
    }
    return;
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      const childPath = `${currentPath}${jsonPointer([key])}`;
      if (key.includes(DONOR_PLACEHOLDER_PREFIX))
        throw new PatchError('PATCH_DONOR_PLACEHOLDER', childPath);
      assertNoDonorPlaceholder(entry, childPath);
    }
  }
}

export function applyAnswer(
  definition: FlowDefinition,
  envelope: PatchEnvelope,
  hash: string,
  options?: { lockedPointers?: readonly string[] },
) {
  if (envelope.baseSha256 !== hash) throw new PatchError('PATCH_BASE_MISMATCH');
  if (options?.lockedPointers?.length) {
    const lockedRootTokens = options.lockedPointers.map((root) => pointer(root));
    for (const operation of envelope.patch) {
      const opTokens = pointer(operation.path);
      const allowed = lockedRootTokens.some(
        (rootTokens) =>
          (opTokens.length > rootTokens.length &&
            rootTokens.every((token, index) => opTokens[index] === token)) ||
          (opTokens.length === rootTokens.length &&
            rootTokens.every((token, index) => opTokens[index] === token) &&
            operation.op !== 'remove'),
      );
      if (!allowed) throw new PatchError('PATCH_OUTSIDE_SCOPE', operation.path);
    }
  }
  for (const operation of envelope.patch) {
    const opTokens = pointer(operation.path);
    if (
      operation.path.includes(DONOR_PLACEHOLDER_PREFIX) ||
      opTokens.some((token) => token.includes(DONOR_PLACEHOLDER_PREFIX))
    )
      throw new PatchError('PATCH_DONOR_PLACEHOLDER', operation.path);
    if (operation.op !== 'remove') assertNoDonorPlaceholder(operation.value, operation.path);
  }
  // All operations affect only this detached copy. Failure never returns partial work.
  let result: unknown = structuredClone(definition);
  for (const operation of envelope.patch) {
    const { path } = operation;
    const tokens = pointer(path);
    if (!tokens.length) {
      if (operation.op === 'remove') throw new PatchError('PATCH_PATH_INVALID', path);
      result = structuredClone(operation.value);
      continue;
    }
    let parent = result;
    for (const token of tokens.slice(0, -1)) {
      if (Array.isArray(parent)) parent = parent[arrayIndex(token, parent.length, false, path)];
      else if (isRecord(parent) && Object.hasOwn(parent, token)) parent = parent[token];
      else throw new PatchError('PATCH_PATH_INVALID', path);
    }
    const key = tokens.at(-1) as string;
    if (Array.isArray(parent)) {
      const index = arrayIndex(key, parent.length, operation.op === 'add', path);
      if (operation.op === 'remove') parent.splice(index, 1);
      else if (operation.op === 'add') parent.splice(index, 0, structuredClone(operation.value));
      else parent[index] = structuredClone(operation.value);
    } else if (isRecord(parent)) {
      if (operation.op !== 'add' && !Object.hasOwn(parent, key))
        throw new PatchError('PATCH_PATH_INVALID', path);
      if (operation.op === 'remove') delete parent[key];
      else parent[key] = structuredClone(operation.value);
    } else throw new PatchError('PATCH_PATH_INVALID', path);
  }
  const next = analyzeDefinition(JSON.stringify(result, null, 2));
  if (!next.ok) throw new PatchError('PATCH_RESULT_INVALID');
  return next;
}

export function fence(text: string, language = 'text'): string {
  let length = 4;
  for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const delimiter = '`'.repeat(length);
  return `${delimiter}${language}\n${text}\n${delimiter}`;
}
