import { definitionErrorCode, type UploadRejection } from '../../contracts/editor.js';
import { analyzeDefinition } from '../../core/analysis.js';
import { type FlowDefinition, isRecord } from '../../core/definition.js';

function definitionRejection(body: unknown, definition: FlowDefinition): UploadRejection {
  const error = isRecord(body) && isRecord(body.error) ? body.error : {};
  const nested = error.innerError ?? error.innererror;
  const inner = isRecord(nested) ? nested : {};
  const message = [inner.message, error.message]
    .filter((part) => typeof part === 'string')
    .join('\n');
  // Dataverse can wrap the flow error code in the message of an OData error.
  const wrapped = message.match(/\bcode["']?\s*:?\s*["'](\w+)["']/i)?.[1];
  const code = [inner.code, wrapped, error.code]
    .map((value) => definitionErrorCode.safeParse(value).data)
    .find((value) => value !== undefined);
  if (!code) {
    const analysis = analyzeDefinition(JSON.stringify(definition));
    if (analysis.ok && !analysis.graphIssue) {
      for (const issue of analysis.issues)
        if (issue.code === 'RUN_AFTER_TARGET_MISSING')
          return { kind: 'local', code: issue.code, subject: issue.subject };
    }
    return { kind: 'other' };
  }

  // Never forward provider text or input values. Only identify submitted keys.
  const result: UploadRejection = { kind: 'definition', code };
  const name =
    inner.action ??
    error.action ??
    message.match(/\b(?:action|trigger)\s+['"]([^'"]+)['"]/i)?.[1] ??
    inner.target ??
    error.target;
  const parameter =
    inner.parameter ?? error.parameter ?? message.match(/\bparameter\s+['"]([^'"]+)['"]/i)?.[1];
  let parameters = definition.parameters;
  if (typeof name === 'string') {
    const step = Object.hasOwn(definition.triggers, name)
      ? definition.triggers[name]
      : analyzeDefinition(JSON.stringify(definition)).actions.find((action) => action.name === name)
          ?.value;
    if (isRecord(step)) {
      result.action = name;
      if (isRecord(step.inputs)) parameters = step.inputs.parameters;
    }
  }
  if (typeof parameter === 'string' && isRecord(parameters) && Object.hasOwn(parameters, parameter))
    result.parameter = parameter;
  return result;
}

// A missing rejection is not proof of success. The caller always checks the saved definition.
export async function readUploadRejection(
  response: Response,
  definition: FlowDefinition,
): Promise<UploadRejection | null> {
  if (response.status === 400 || response.status === 422)
    return definitionRejection(await response.json().catch(() => null), definition);
  await response.body?.cancel().catch(() => undefined);
  switch (response.status) {
    case 401:
      return { kind: 'auth' };
    case 403:
      return { kind: 'permission' };
    case 404:
      return { kind: 'missing' };
    case 409:
    case 412:
      return { kind: 'conflict' };
    default:
      return null;
  }
}
