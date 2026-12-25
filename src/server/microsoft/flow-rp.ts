import { z } from 'zod';
import { type Flow, guidSchema } from '../../contracts/browsing.js';
import type { FlowDocument, UploadRejection } from '../../contracts/editor.js';
import { analyzeDefinition } from '../../core/analysis.js';
import {
  type FlowDefinition,
  isRecord,
  structurallyEqual,
  validateDefinition,
} from '../../core/definition.js';
import type { AuthContext } from '../auth/session.js';
import { AppError } from '../errors.js';
import type { Reader } from './reads.js';
import { readUploadRejection } from './upload-rejection.js';

// Unsupported compatibility surface. Only this adapter owns its endpoint and wire shape.
const origin = 'https://api.flow.microsoft.com';
export const flowRpResource = 'https://service.flow.microsoft.com';
export function isFlowRpForbidden(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.code === 'MICROSOFT_UNAVAILABLE' &&
    error.diagnostic?.source === 'reader' &&
    error.diagnostic.reason === 'upstream-status' &&
    error.diagnostic.upstreamStatus === 403
  );
}
const optional = z.string().nullish();
const rowSchema = z.object({
  name: guidSchema,
  properties: z.object({
    displayName: z.string().min(1),
    workflowEntityId: guidSchema.nullish(),
    workflowUniqueId: guidSchema.nullish(),
    sharingType: optional,
    userType: optional,
    sharedUserType: optional,
    state: optional,
    lastModifiedTime: optional,
    createdTime: optional,
  }),
});
export type FlowRpRow = z.infer<typeof rowSchema> & { fromSharedList?: boolean };

export function flowRpState(state: string | null | undefined): Flow['state'] {
  switch (state?.toLowerCase()) {
    case 'started':
      return 'active';
    case 'stopped':
      return 'inactive';
    default:
      return 'unknown';
  }
}

function flowsUrl(environmentId: string) {
  const id = environmentId.trim();
  if (!/^[a-z0-9-]{1,100}$/i.test(id)) throw new AppError('ENVIRONMENT_UNKNOWN');
  return `${origin}/providers/Microsoft.ProcessSimple/environments/${id}/flows`;
}

export function flowRpEnvironmentCandidates({
  id,
  type,
  tenantId,
}: {
  id: string;
  type: string;
  tenantId?: string | undefined;
}): string[] {
  const trimmed = id.trim();
  if (type.trim().toLowerCase() !== 'default' || /^Default-/i.test(trimmed)) return [trimmed];
  const candidates = [`Default-${trimmed}`];
  const cleanTenant = tenantId?.trim();
  if (
    cleanTenant &&
    /^[a-z0-9-]{1,100}$/i.test(cleanTenant) &&
    cleanTenant.toLowerCase() !== trimmed.toLowerCase()
  )
    candidates.push(`Default-${cleanTenant}`);
  candidates.push(trimmed);
  return [...new Set(candidates)];
}

function detailUrl(environmentId: string, id: string) {
  return `${flowsUrl(environmentId)}/${guidSchema.parse(id)}?api-version=2016-11-01`;
}

export function isSolutionLinked(properties: Record<string, unknown>) {
  return Boolean(
    properties.workflowEntityId ||
      properties.workflowUniqueId ||
      /^common\s*data\s*service$/i.test(String(properties.sharingType ?? '').trim()),
  );
}

function isOwner(userType: unknown) {
  return typeof userType === 'string' && userType.trim().toLowerCase() === 'owner';
}

function hasSharingType(sharingType: unknown) {
  return typeof sharingType === 'string' && sharingType.trim().length > 0;
}

export function isOwnedFlowRp(row: FlowRpRow) {
  return isOwner(row.properties.userType) && !isSolutionLinked(row.properties);
}

const sharedRoles = new Set([
  'sharedwithme',
  'shared with me',
  'shared',
  'team',
  'other',
  'otheraccessible',
]);

export function isSharedFlowRp(
  properties: { sharingType?: unknown; sharedUserType?: unknown; userType?: unknown } | undefined,
  fromSharedList = false,
): boolean {
  if (fromSharedList) return true;
  if (!properties) return false;
  if (hasSharingType(properties.sharingType) || hasSharingType(properties.sharedUserType))
    return true;
  const role =
    typeof properties.userType === 'string' ? properties.userType.trim().toLowerCase() : '';
  return sharedRoles.has(role);
}

export function canWriteFlowRp(
  listed: FlowRpRow | undefined,
  detail: { allowsWrite: boolean; userType?: unknown; sharingType?: unknown },
) {
  if (!listed || !isOwnedFlowRp(listed) || !detail.allowsWrite) return false;
  if (detail.userType != null) return isOwner(detail.userType);
  return !hasSharingType(listed.properties.sharingType) && !hasSharingType(detail.sharingType);
}

async function collectFlowRp(reader: Reader, context: AuthContext, url: string) {
  const raw = await reader.collection(url, context, flowRpResource, 'nextLink');
  const parsed = z.array(rowSchema).safeParse(raw);
  if (!parsed.success)
    throw new AppError('INVENTORY_INVALID', 502, {
      source: 'flow-rp',
      reason: 'invalid-schema',
      path: parsed.error.issues[0]?.path ?? [],
    });
  const seen = new Map<string, { row: FlowRpRow; raw: unknown }>();
  for (const [index, row] of parsed.data.entries()) {
    const previous = seen.get(row.name);
    if (previous && !structurallyEqual(previous.raw, raw[index]))
      throw new AppError('INVENTORY_INVALID', 502, { source: 'flow-rp', reason: 'duplicate-id' });
    if (!previous) seen.set(row.name, { row, raw: raw[index] });
  }
  return [...seen.values()].map(({ row }) => row);
}

function conflictingOverlap(a: FlowRpRow, b: FlowRpRow) {
  const left = a.properties;
  const right = b.properties;
  if (
    (left.workflowEntityId ?? null) !== (right.workflowEntityId ?? null) ||
    (left.workflowUniqueId ?? null) !== (right.workflowUniqueId ?? null)
  )
    return true;
  if (isSolutionLinked(left) !== isSolutionLinked(right)) return true;
  const normalized = (value: string | null | undefined) => value?.trim().toLowerCase() || '';
  for (const key of ['userType', 'sharedUserType', 'sharingType'] as const) {
    const x = normalized(left[key]);
    const y = normalized(right[key]);
    if (x && y && x !== y) return true;
  }
  return false;
}

export async function listFlowRp(reader: Reader, context: AuthContext, environmentId: string) {
  const base = `${flowsUrl(environmentId)}?api-version=2016-11-01&include=includeSolutionCloudFlows`;
  const results = await Promise.allSettled([
    collectFlowRp(reader, context, base),
    collectFlowRp(reader, context, `${base}&$filter=properties%2FsharedUserType+eq+%27Owner%27`),
  ]);
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length) {
    const failure = failures.find((result) => !isFlowRpForbidden(result.reason)) ?? failures[0];
    throw failure?.reason;
  }
  const [regularResult, sharedResult] = results;
  if (regularResult.status !== 'fulfilled' || sharedResult.status !== 'fulfilled')
    throw new AppError('INTERNAL_ERROR', 500);
  const regular = regularResult.value;
  const shared = sharedResult.value;
  const known = new Map<string, FlowRpRow>(regular.map((row) => [row.name, row]));
  for (const row of shared) {
    const prior = known.get(row.name);
    if (prior && conflictingOverlap(prior, row))
      throw new AppError('INVENTORY_INVALID', 502, { source: 'flow-rp', reason: 'duplicate-id' });
    if (!prior) {
      known.set(row.name, { ...row, fromSharedList: true });
    } else if (
      !hasSharingType(prior.properties.sharingType) &&
      typeof row.properties.sharingType === 'string' &&
      hasSharingType(row.properties.sharingType)
    ) {
      // Preserve evidence that the regular projection omitted, without using
      // the filtered list's ownership fields to grant additional permissions.
      known.set(row.name, {
        ...prior,
        properties: { ...prior.properties, sharingType: row.properties.sharingType },
      });
    }
  }
  return [...known.values()];
}

export async function readFlowRp(
  reader: Reader,
  context: AuthContext,
  environmentId: string,
  id: string,
  signal?: AbortSignal,
): Promise<
  Pick<FlowDocument, 'state' | 'modifiedOn'> & {
    name: string;
    text: string;
    definition: FlowDefinition;
    connectionReferences?: Record<string, unknown> | null;
    allowsWrite: boolean;
    validReferences: boolean;
    userType: unknown;
    sharingType: unknown;
    sharedUserType: unknown;
  }
> {
  const name = guidSchema.parse(id);
  const raw = await reader.json(detailUrl(environmentId, name), context, flowRpResource, signal);
  if (
    !isRecord(raw) ||
    raw.name !== name ||
    !isRecord(raw.properties) ||
    isSolutionLinked(raw.properties)
  )
    throw new AppError('DOCUMENT_INVALID', 502, { source: 'flow-rp', reason: 'invalid-document' });
  const validated = validateDefinition(raw.properties.definition);
  if (!validated.ok)
    throw new AppError('DOCUMENT_INVALID', 502, { source: 'flow-rp', reason: 'invalid-document' });
  const text = JSON.stringify(validated.definition, null, 2);
  const references = raw.properties.connectionReferences;
  const role = raw.properties.userType;
  const sharing = raw.properties.sharingType;
  const sharedUserType = raw.properties.sharedUserType;
  const { state, lastModifiedTime } = raw.properties;
  const validReferences = references === undefined || references === null || isRecord(references);
  const validSharingType = sharing === undefined || sharing === null || typeof sharing === 'string';
  const allowsWrite =
    validReferences &&
    validSharingType &&
    (role != null ? isOwner(role) : !hasSharingType(sharing));
  return {
    name: typeof raw.properties.displayName === 'string' ? raw.properties.displayName : '',
    state: typeof state === 'string' && state.trim() ? flowRpState(state) : undefined,
    modifiedOn:
      typeof lastModifiedTime === 'string' && lastModifiedTime.trim()
        ? lastModifiedTime
        : undefined,
    text,
    definition: validated.definition,
    allowsWrite,
    validReferences,
    userType: role,
    sharingType: sharing,
    sharedUserType,
    ...(validReferences && references !== undefined ? { connectionReferences: references } : {}),
  };
}

export function flowRpDesignDefinition(definition: FlowDefinition) {
  const text = JSON.stringify(definition);
  if (!text.includes('$authentication')) return definition;
  const analysis = analyzeDefinition(text);
  if (!analysis.ok) return definition;
  for (const step of [
    ...Object.values(analysis.definition.triggers),
    ...analysis.actions.map((action) => action.value),
  ]) {
    if (
      isRecord(step) &&
      isRecord(step.inputs) &&
      isRecord(step.inputs.host) &&
      step.inputs.authentication === "@parameters('$authentication')"
    )
      delete step.inputs.authentication;
  }
  return analysis.definition;
}

export async function writeFlowRp(
  fetchImpl: typeof fetch,
  bearer: string,
  environmentId: string,
  id: string,
  definition: FlowDefinition,
  connectionReferences: Record<string, unknown> | null | undefined,
): Promise<UploadRejection | null> {
  const url = detailUrl(environmentId, id);
  try {
    const response = await fetchImpl(url, {
      method: 'PATCH',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ properties: { definition, connectionReferences } }),
    });
    return await readUploadRejection(response, definition);
  } catch {
    return null;
  }
}
