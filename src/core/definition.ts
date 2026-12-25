export const DEFINITION_ISSUES = [
  'INVALID_JSON',
  'INVALID_DEFINITION',
  'MISSING_DEFINITION_FIELDS',
  'INVALID_CONTAINERS',
] as const;

export type DefinitionIssue = (typeof DEFINITION_ISSUES)[number];
export type FlowDefinition = Record<string, unknown> & {
  triggers: Record<string, unknown>;
  actions: Record<string, unknown>;
};
export type DefinitionResult =
  | { ok: true; text: string; definition: FlowDefinition }
  | { ok: false; issue: DefinitionIssue };
export type ImportedDefinitionFormat = 'definition' | 'dataverse-backup' | 'flowrp-backup';
export type BackupTarget = {
  provider: 'dataverse' | 'flowrp';
  environment: string;
  workflowId: string;
};
export type ImportedDefinitionResult =
  | { ok: true; format: 'definition'; text: string; definition: FlowDefinition }
  | {
      ok: true;
      format: Exclude<ImportedDefinitionFormat, 'definition'>;
      target: BackupTarget;
      text: string;
      definition: FlowDefinition;
    }
  | { ok: false; issue: DefinitionIssue };
export type InspectionResult =
  | { ok: true; summary: { triggers: number; actions: number } }
  | { ok: false; issue: DefinitionIssue };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function structurallyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((value, i) => structurallyEqual(value, b[i]));
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && structurallyEqual(a[key], b[key]))
  );
}

export function compareReadBackDefinition(submitted: unknown, stored: unknown) {
  if (structurallyEqual(submitted, stored)) return 'exact';
  if (
    !isRecord(submitted) ||
    !isRecord(stored) ||
    !isRecord(submitted.triggers) ||
    !isRecord(stored.triggers)
  )
    return 'different';
  const submittedTriggers = { ...submitted.triggers };
  const storedTriggers = { ...stored.triggers };
  let supplemented = false;
  for (const [name, trigger] of Object.entries(submitted.triggers)) {
    const saved = storedTriggers[name];
    if (
      !isRecord(trigger) ||
      trigger.type !== 'Recurrence' ||
      !isRecord(trigger.recurrence) ||
      (Object.hasOwn(trigger, 'evaluatedRecurrence') && !isRecord(trigger.evaluatedRecurrence)) ||
      !isRecord(saved) ||
      !Object.hasOwn(saved, 'evaluatedRecurrence') ||
      !structurallyEqual(trigger.recurrence, saved.evaluatedRecurrence)
    )
      continue;
    const comparableSaved = { ...saved };
    delete comparableSaved.evaluatedRecurrence;
    storedTriggers[name] = comparableSaved;
    if (Object.hasOwn(trigger, 'evaluatedRecurrence')) {
      const comparableSubmitted = { ...trigger };
      delete comparableSubmitted.evaluatedRecurrence;
      submittedTriggers[name] = comparableSubmitted;
    }
    supplemented = true;
  }
  return supplemented &&
    structurallyEqual(
      { ...submitted, triggers: submittedTriggers },
      { ...stored, triggers: storedTriggers },
    )
    ? 'service-supplemented'
    : 'different';
}

/** Shape inspection, not a WDL compiler. Never normalize or reconstruct a flow. */
export function readDefinition(text: string): DefinitionResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, issue: 'INVALID_JSON' };
  }
  const result = validateDefinition(value);
  return result.ok ? { ok: true, text, definition: result.definition } : result;
}

export function validateDefinition(
  value: unknown,
):
  | { ok: true; definition: FlowDefinition }
  | { ok: false; issue: Exclude<DefinitionIssue, 'INVALID_JSON'> } {
  if (!isRecord(value)) return { ok: false, issue: 'INVALID_DEFINITION' };
  if (
    !['$schema', 'contentVersion', 'triggers', 'actions'].every((key) => Object.hasOwn(value, key))
  ) {
    return { ok: false, issue: 'MISSING_DEFINITION_FIELDS' };
  }
  if (!isRecord(value.triggers) || !isRecord(value.actions)) {
    return { ok: false, issue: 'INVALID_CONTAINERS' };
  }
  return { ok: true, definition: value as FlowDefinition };
}

export function inspectDefinition(text: string): InspectionResult {
  const result = readDefinition(text);
  if (!result.ok) return result;
  return {
    ok: true,
    summary: {
      triggers: Object.keys(result.definition.triggers).length,
      actions: Object.keys(result.definition.actions).length,
    },
  };
}

export function matchesBackupTarget(parsed: BackupTarget, target: BackupTarget): boolean {
  return (
    parsed.provider === target.provider &&
    parsed.environment === target.environment &&
    parsed.workflowId.toLowerCase() === target.workflowId.toLowerCase()
  );
}

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

// Backups are written with their target first, so a listing can skip other flows
// without parsing whole definitions. Null means the layout needs a full read.
export function readBackupTarget(head: string): BackupTarget | null {
  const match =
    /^\s*\{\s*("provider"\s*:\s*"flowrp"\s*,\s*)?"environment"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*"workflowId"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(
      head,
    );
  if (!match) return null;
  const remaining = head.slice(match[0].length);
  const layout = match[1]
    ? /^\s*,\s*"definition"\s*:\s*\{/
    : /^\s*,\s*(?:"etag"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*)?"clientdata"\s*:\s*\{/;
  if (!layout.test(remaining)) return null;
  try {
    return {
      provider: match[1] ? 'flowrp' : 'dataverse',
      environment: JSON.parse(match[2] as string),
      workflowId: JSON.parse(match[3] as string),
    };
  } catch {
    return null;
  }
}

export function readImportedDefinition(text: string): ImportedDefinitionResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, issue: 'INVALID_JSON' };
  }
  if (!isRecord(value)) return { ok: false, issue: 'INVALID_DEFINITION' };
  if (value.provider === 'flowrp' && !Object.hasOwn(value, '$schema')) {
    if (
      !hasNonEmptyString(value.environment) ||
      !hasNonEmptyString(value.workflowId) ||
      Object.hasOwn(value, 'clientdata')
    )
      return { ok: false, issue: 'INVALID_DEFINITION' };
    const validated = validateDefinition(value.definition);
    return validated.ok
      ? {
          ok: true,
          format: 'flowrp-backup',
          target: {
            provider: 'flowrp',
            environment: value.environment,
            workflowId: value.workflowId,
          },
          text: JSON.stringify(validated.definition, null, 2),
          definition: validated.definition,
        }
      : validated;
  }
  if (
    value.provider === undefined &&
    Object.hasOwn(value, 'clientdata') &&
    !Object.hasOwn(value, '$schema')
  ) {
    if (
      !hasNonEmptyString(value.environment) ||
      !hasNonEmptyString(value.workflowId) ||
      !isRecord(value.clientdata) ||
      !isRecord(value.clientdata.properties)
    )
      return { ok: false, issue: 'INVALID_DEFINITION' };
    const validated = validateDefinition(value.clientdata.properties.definition);
    return validated.ok
      ? {
          ok: true,
          format: 'dataverse-backup',
          target: {
            provider: 'dataverse',
            environment: value.environment,
            workflowId: value.workflowId,
          },
          text: JSON.stringify(validated.definition, null, 2),
          definition: validated.definition,
        }
      : validated;
  }
  const validated = validateDefinition(value);
  return validated.ok
    ? { ok: true, format: 'definition', text, definition: validated.definition }
    : validated;
}
