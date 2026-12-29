import type { SourceSpan } from './analysis.js';

function quotedEnd(text: string, start: number) {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] !== "'") index++;
    else if (text[index + 1] === "'") index += 2;
    else return { end: index + 1, closed: true };
  }
  return { end: text.length, closed: false };
}
export function expressionRanges(value: string) {
  if (value.startsWith('@') && !value.startsWith('@@') && !value.startsWith('@{'))
    return { ranges: [[1, value.length]] as [number, number][], uncertain: false };
  const ranges: [number, number][] = [];
  let uncertain = false;
  for (let index = 0; index < value.length; index++) {
    if (value[index] !== '@') continue;
    if (value[index + 1] === '@') {
      index++;
      continue;
    }
    if (value[index + 1] !== '{') continue;
    const start = index + 2;
    index = start;
    while (index < value.length && value[index] !== '}')
      index = value[index] === "'" ? quotedEnd(value, index).end : index + 1;
    if (index < value.length) ranges.push([start, index]);
    else uncertain = true;
  }
  return { ranges, uncertain };
}
// Only static literal names in real expression regions are assertions. Dynamic
// or uncertain variable calls suppress unused-variable advice, not other checks.
export function expressionReferences(text: string, span: SourceSpan) {
  const raw = text.slice(span.start, span.end);
  const references: { functionName: string; name: string; span: SourceSpan }[] = [];
  // Every expression needs an @, written directly or as a JSON escape.
  if (!raw.includes('@') && !raw.includes('\\')) return { references, uncertainVariables: false };
  const value: unknown = JSON.parse(raw);
  if (typeof value !== 'string') return { references, uncertainVariables: false };
  const regions = expressionRanges(value);
  let uncertainVariables = regions.uncertain;
  if (!regions.ranges.length) return { references, uncertainVariables };
  const offsets: number[] = [];
  for (let index = 1; index < raw.length - 1; ) {
    offsets.push(span.start + index);
    index += raw[index] === '\\' ? (raw[index + 1] === 'u' ? 6 : 2) : 1;
  }
  offsets.push(span.end - 1);
  for (const [start, end] of regions.ranges) {
    for (let index = start; index < end; ) {
      if (value[index] === "'") {
        const quoted = quotedEnd(value, index);
        if (!quoted.closed) uncertainVariables = true;
        index = quoted.end;
        continue;
      }
      const identifier = /^[a-z_][a-z0-9_]*/i.exec(value.slice(index, end));
      if (!identifier) {
        index++;
        continue;
      }
      if (/[.a-z0-9_]/i.test(value[index - 1] ?? '')) {
        index += identifier[0].length;
        continue;
      }
      const match =
        /^(body|outputs|actions|items|result|iterationindexes|variables)\s*\(\s*'([^'\\]+)'\s*\)/i.exec(
          value.slice(index, end),
        );
      if (match) {
        references.push({
          functionName: (match[1] as string).toLowerCase(),
          name: match[2] as string,
          span: {
            start: offsets[index] as number,
            end: offsets[index + match[0].length] as number,
          },
        });
        index += match[0].length;
      } else {
        if (/^variables\s*\(/i.test(value.slice(index, end))) uncertainVariables = true;
        index += identifier[0].length;
      }
    }
  }
  return { references, uncertainVariables };
}

const ACTION_REFERENCE_FUNCTIONS = new Set([
  'body',
  'outputs',
  'actions',
  'actionbody',
  'actionoutputs',
  'result',
  'items',
  'iterationindexes',
]);
const TWO_ARG_ACTION_FUNCTIONS = new Set(['formdatavalue', 'formdatamultivalues', 'multipartbody']);
const TRIGGER_FUNCTIONS = new Set([
  'trigger',
  'triggeroutputs',
  'triggerbody',
  'triggerformdatavalue',
  'triggerformdatamultivalues',
  'triggermultipartbody',
]);
const COMPARISON_FUNCTIONS = new Set([
  'equals',
  'less',
  'lessorequals',
  'greater',
  'greaterorequals',
  'contains',
  'startswith',
  'endswith',
]);
export type ActionNameResolution =
  | { kind: 'paired'; afterName: string }
  | { kind: 'unpaired' }
  | { kind: 'unbound' };

const unquote = (literal: string) => literal.slice(1, -1).replaceAll("''", "'");

export function scanExpressionString(value: string) {
  const regions = expressionRanges(value);
  const references: { name: string; argStart: number; argEnd: number }[] = [];
  const comparisonLiterals: { value: string; rawStart: number; rawEnd: number }[] = [];
  const variableReferences: string[] = [];
  const resultReferences: string[] = [];
  let uncertainActionReferences = regions.uncertain;
  let uncertainVariableReferences = regions.uncertain;
  let hasItemCall = false;
  let hasTriggerReference = false;
  for (const [start, end] of regions.ranges) {
    const enclosing: ('comparison' | 'other')[] = [];
    for (let index = start; index < end; ) {
      if (value[index] === "'") {
        const quoted = quotedEnd(value, index);
        if (!quoted.closed) {
          uncertainActionReferences = true;
          uncertainVariableReferences = true;
        } else if (enclosing.at(-1) === 'comparison')
          comparisonLiterals.push({
            value: unquote(value.slice(index, quoted.end)),
            rawStart: index,
            rawEnd: quoted.end,
          });
        index = quoted.end;
        continue;
      }
      if (value[index] === '(' || value[index] === '[') {
        enclosing.push('other');
        index++;
        continue;
      }
      if (value[index] === ')' || value[index] === ']') {
        enclosing.pop();
        index++;
        continue;
      }
      const token = /([a-z_][a-z0-9_]*)(\s*\(\s*)?/iy;
      token.lastIndex = index;
      const match = token.exec(value);
      if (!match) {
        index++;
        continue;
      }
      const standalone = !/[.a-z0-9_]/i.test(value[index - 1] ?? '');
      const functionName = (match[1] as string).toLowerCase();
      index = token.lastIndex;
      if (!match[2]) continue;
      const isComparison = standalone && COMPARISON_FUNCTIONS.has(functionName);
      enclosing.push(isComparison ? 'comparison' : 'other');
      if (!standalone) continue;
      if (functionName === 'item') hasItemCall ||= value[index] === ')';
      if (TRIGGER_FUNCTIONS.has(functionName)) hasTriggerReference = true;
      const takesSecondArgument = TWO_ARG_ACTION_FUNCTIONS.has(functionName);
      const isActionReference = takesSecondArgument || ACTION_REFERENCE_FUNCTIONS.has(functionName);
      if (!isActionReference && functionName !== 'variables' && functionName !== 'parameters')
        continue;
      const quoted = value[index] === "'" ? quotedEnd(value, index) : null;
      const argumentEnd = takesSecondArgument ? /^\s*,/ : /^\s*\)/;
      if (quoted?.closed && argumentEnd.test(value.slice(quoted.end, end))) {
        const unquoted = unquote(value.slice(index, quoted.end));
        if (isActionReference) {
          references.push({
            name: unquoted,
            argStart: index,
            argEnd: quoted.end,
          });
          if (functionName === 'result') resultReferences.push(unquoted);
        } else if (functionName === 'variables') {
          variableReferences.push(unquoted);
        }
        index = quoted.end;
      } else if (isActionReference) uncertainActionReferences = true;
      else if (functionName === 'variables') uncertainVariableReferences = true;
    }
  }
  return {
    references,
    comparisonLiterals,
    uncertainActionReferences,
    hasItemCall,
    variableReferences,
    uncertainVariableReferences,
    resultReferences,
    hasTriggerReference,
  };
}

export function mapExpressionActionReferences(
  value: string,
  resolveName: (name: string) => ActionNameResolution,
): string | null {
  const { references, uncertainActionReferences } = scanExpressionString(value);
  if (uncertainActionReferences) return null;
  let mapped = '';
  let cursor = 0;
  for (const { name, argStart, argEnd } of references) {
    const target = resolveName(name);
    if (target.kind === 'unpaired') return null;
    if (target.kind === 'unbound') continue;
    mapped += `${value.slice(cursor, argStart)}'${target.afterName.replaceAll("'", "''")}'`;
    cursor = argEnd;
  }
  return mapped + value.slice(cursor);
}
