import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { guidSchema, type TriggerSummaries } from '../../contracts/browsing.js';
import {
  type BackupEntry,
  backupIdSchema,
  canReportUnconfirmed,
  type FlowDocument,
  type UploadRejection,
  type UploadResult,
  writeCapability,
} from '../../contracts/editor.js';
import { HTTP_LIMITS, type TransportError } from '../../contracts/protocol.js';
import {
  type BackupTarget,
  compareReadBackDefinition,
  type FlowDefinition,
  isRecord,
  matchesBackupTarget,
  readBackupTarget,
  readDefinition,
  readImportedDefinition,
  structurallyEqual,
  validateDefinition,
} from '../../core/definition.js';
import { extractDonorActions, summarizeConnectionReferences } from '../../core/prompt.js';
import { summarizeTriggers } from '../../core/trigger-facts.js';
import type { AuthContext, SessionService } from '../auth/session.js';
import { AppError } from '../errors.js';
import {
  canWriteFlowRp,
  flowRpDesignDefinition,
  flowRpResource,
  isFlowRpForbidden,
  isSharedFlowRp,
  listFlowRp,
  readFlowRp,
  writeFlowRp,
} from './flow-rp.js';
import type { FlowRpAttempt, localFlowRpAttempts } from './flow-rp-attempts.js';
import { type createInventory, dataverseFlowState } from './inventory.js';
import type { Reader } from './reads.js';
import { readUploadRejection } from './upload-rejection.js';

const rowSchema = z.object({
  workflowid: guidSchema,
  name: z.string().nullish(),
  clientdata: z.string(),
  category: z.literal(5),
  type: z.literal(1),
  componentstate: z.unknown().optional(),
  statecode: z.number().int().nullish().catch(undefined),
  modifiedon: z.string().nullish().catch(undefined),
  '@odata.etag': z.string().regex(/^(?:W\/)?"[^"\r\n]+"$/),
});
const MAX_IDLE_HELD = 32;
const BACKUP_HEAD_BYTES = 1024;
// Microsoft throttles per user, and the inventory reads run at the same time.
const SUMMARY_READS = 3;
// Bounds how long a hung environment can hold the browser's batch slot.
const SUMMARY_BATCH_MS = 30_000;
/** These failures belong to one flow. Any other failure belongs to the account or session. */
const UNREADABLE_FLOW: ReadonlySet<TransportError> = new Set([
  'MICROSOFT_UNAVAILABLE',
  'INVENTORY_INVALID',
  'DOCUMENT_INVALID',
]);
type Remote = Pick<FlowDocument, 'state' | 'modifiedOn'> & {
  connectionReferences: NonNullable<FlowDocument['connectionReferences']>;
  name: string;
  clientData: Record<string, unknown> & { properties: Record<string, unknown> };
  text: string;
  etag: string;
  capability: FlowDocument['capability'];
};

function withConnectionReferences(
  document: FlowDocument,
  connectionReferences: NonNullable<FlowDocument['connectionReferences']>,
): FlowDocument {
  return { ...document, connectionReferences };
}
type Held = {
  owner: string;
  environment: string;
  workflowId: string | null;
  baseline: Remote | null;
  flowRp?: {
    key: string;
    environmentId: string;
    rpEnvironmentId: string;
    id: string;
    before: FlowRpAttempt['before'];
  };
  document: FlowDocument;
  pending: { text: string; rejection: UploadRejection | null } | null;
  locked: boolean;
  lastUpload: 'none' | 'sent' | 'saved';
  /** The session this one replaced after a verified save. */
  previous?: string;
};

export function createDocuments({
  session,
  inventory,
  reader,
  fetchImpl = fetch,
  backup,
  backupStore,
  flowRpAttempts,
}: {
  session: SessionService;
  inventory: ReturnType<typeof createInventory>;
  reader: Reader;
  fetchImpl?: typeof fetch;
  backup: (value: unknown) => Promise<void>;
  backupStore?: ReturnType<typeof localBackupStore>;
  flowRpAttempts?: ReturnType<typeof localFlowRpAttempts>;
}) {
  const held = new Map<string, Held>();
  const isIdle = (item: Held) => item.pending === null && !item.locked;
  function touch(id: string, item: Held) {
    held.delete(id);
    held.set(id, item);
  }
  function pruneHeld() {
    const idle = [...held].filter(([, item]) => isIdle(item));
    for (const [id] of idle.slice(0, Math.max(0, idle.length - MAX_IDLE_HELD))) held.delete(id);
  }
  function clearIdle() {
    for (const [id, item] of held) {
      if (isIdle(item)) held.delete(id);
    }
  }
  const endpoint = (origin: string, id: string) => `${origin}/api/data/v9.2/workflows(${id})`;
  async function readRow(origin: string, id: string, context: AuthContext, signal?: AbortSignal) {
    const raw = await reader.json(
      `${endpoint(origin, id)}?$select=workflowid,name,clientdata,category,type,componentstate,statecode,modifiedon`,
      context,
      origin,
      signal,
    );
    const parsed = rowSchema.safeParse(raw);
    if (!parsed.success)
      throw new AppError('DOCUMENT_INVALID', 502, {
        source: 'document',
        reason: 'invalid-schema',
        path: parsed.error.issues[0]?.path ?? [],
      });
    if (parsed.data.workflowid !== id)
      throw new AppError('DOCUMENT_INVALID', 502, {
        source: 'document',
        reason: 'invalid-document',
      });
    let clientData: unknown;
    try {
      clientData = JSON.parse(parsed.data.clientdata);
    } catch {
      throw new AppError('DOCUMENT_INVALID', 502);
    }
    if (!isRecord(clientData) || !isRecord(clientData.properties))
      throw new AppError('DOCUMENT_INVALID', 502);
    const validated = validateDefinition(clientData.properties.definition);
    if (!validated.ok) throw new AppError('DOCUMENT_INVALID', 502);
    const { statecode, modifiedon } = parsed.data;
    return {
      name: parsed.data.name ?? '',
      state: statecode == null ? undefined : dataverseFlowState(statecode),
      modifiedOn: modifiedon?.trim() ? modifiedon : undefined,
      clientData: clientData as Remote['clientData'],
      definition: validated.definition,
      etag: parsed.data['@odata.etag'],
      capability: writeCapability(parsed.data.componentstate),
    };
  }
  async function read(origin: string, id: string, context: AuthContext): Promise<Remote> {
    const { definition, ...remote } = await readRow(origin, id, context);
    const connectionReferences = summarizeConnectionReferences(
      remote.clientData.properties.connectionReferences,
      definition,
    );
    return {
      ...remote,
      connectionReferences,
      text: JSON.stringify(definition, null, 2),
    };
  }
  async function readFlowDefinition(
    context: AuthContext,
    environmentId: string,
    flowId: string,
    signal?: AbortSignal,
  ): Promise<FlowDefinition> {
    const environment = inventory.environment(environmentId, context.owner);
    if (flowId.startsWith('flowrp~')) {
      const id = guidSchema.parse(flowId.slice(7));
      const rpEnvironmentId =
        inventory.flowRpEnvironmentId?.(environmentId, context.owner) ?? environmentId;
      return (await readFlowRp(reader, context, rpEnvironmentId, id, signal)).definition;
    }
    const id = guidSchema.parse(flowId);
    return (await readRow(environment.url, id, context, signal)).definition;
  }
  async function triggerSummaries({
    account,
    environmentId,
    flowIds,
  }: {
    account: string;
    environmentId: string;
    flowIds: readonly string[];
  }): Promise<TriggerSummaries> {
    return session.withSession(async (context) => {
      if (context.owner !== account) throw new AppError('SESSION_CHANGED', 409);
      const signal = AbortSignal.timeout(SUMMARY_BATCH_MS);
      const summaries = flowIds.map((flowId): TriggerSummaries['summaries'][number] => ({
        flowId,
        triggers: null,
      }));
      const queue = [...summaries];
      async function drain() {
        for (let summary = queue.shift(); summary; summary = queue.shift()) {
          try {
            const definition = await readFlowDefinition(
              context,
              environmentId,
              summary.flowId,
              signal,
            );
            summary.triggers = summarizeTriggers(definition);
          } catch (error) {
            if (error instanceof AppError && UNREADABLE_FLOW.has(error.code)) continue;
            queue.length = 0;
            throw error;
          }
        }
      }
      await Promise.all(Array.from({ length: SUMMARY_READS }, drain));
      return { summaries };
    });
  }
  async function donorActions({
    account,
    environmentId,
    flowId,
  }: {
    account: string;
    environmentId: string;
    flowId: string;
  }) {
    return session.withSession(async (context) => {
      if (context.owner !== account) throw new AppError('SESSION_CHANGED', 409);
      return {
        actions: extractDonorActions(await readFlowDefinition(context, environmentId, flowId)),
      };
    });
  }
  function backupTarget(
    account: string,
    environmentId: string,
    flowId: string,
    context: AuthContext,
  ): BackupTarget {
    if (context.owner !== account) throw new AppError('SESSION_CHANGED', 409);
    const environment = inventory.environment(environmentId, context.owner);
    if (flowId.startsWith('flowrp~')) {
      const id = guidSchema.parse(flowId.slice(7));
      return { provider: 'flowrp', environment: environmentId, workflowId: id };
    }
    const id = guidSchema.parse(flowId);
    return { provider: 'dataverse', environment: environment.url, workflowId: id };
  }
  async function listBackups({
    account,
    environmentId,
    flowId,
  }: {
    account: string;
    environmentId: string;
    flowId: string;
  }): Promise<{ backups: BackupEntry[] }> {
    return session.withSession(async (context) => {
      const target = backupTarget(account, environmentId, flowId, context);
      if (!backupStore) return { backups: [] };
      const entries = await backupStore.list();
      const backups: BackupEntry[] = [];
      for (const entry of entries) {
        let raw: string;
        try {
          const written = readBackupTarget(await backupStore.head(entry.id));
          if (written && !matchesBackupTarget(written, target)) continue;
          raw = await backupStore.read(entry.id);
        } catch (error) {
          if (
            error instanceof AppError &&
            (error.code === 'NOT_FOUND' || error.code === 'REQUEST_TOO_LARGE')
          )
            continue;
          throw error;
        }
        const parsed = readImportedDefinition(raw);
        if (
          parsed.ok &&
          parsed.format !== 'definition' &&
          matchesBackupTarget(parsed.target, target)
        )
          backups.push(entry);
      }
      return { backups };
    });
  }
  async function readBackup({
    account,
    environmentId,
    flowId,
    backupId,
  }: {
    account: string;
    environmentId: string;
    flowId: string;
    backupId: string;
  }): Promise<{ text: string }> {
    return session.withSession(async (context) => {
      const target = backupTarget(account, environmentId, flowId, context);
      if (!backupStore) throw new AppError('NOT_FOUND', 404);
      const raw = await backupStore.read(backupId);
      const parsed = readImportedDefinition(raw);
      if (!parsed.ok || parsed.format === 'definition') throw new AppError('DOCUMENT_INVALID');
      if (!matchesBackupTarget(parsed.target, target))
        throw new AppError('BACKUP_FLOW_MISMATCH', 409);
      return { text: parsed.text };
    });
  }
  function get(id: string, account: string, context: AuthContext): Held {
    if (context.owner !== account) throw new AppError('SESSION_CHANGED', 409);
    const item = held.get(id);
    if (!item || item.owner !== context.owner) throw new AppError('DOCUMENT_EXPIRED', 409);
    touch(id, item);
    return item;
  }
  async function findFlowRp(context: AuthContext, environmentId: string, id: string) {
    try {
      const rows = await listFlowRp(reader, context, environmentId);
      return rows.find((candidate) => candidate.name === id);
    } catch (error) {
      if (
        error instanceof AppError &&
        error.code === 'INVENTORY_INVALID' &&
        error.diagnostic?.source === 'flow-rp' &&
        error.diagnostic.reason === 'duplicate-id'
      )
        return undefined;
      throw error;
    }
  }
  async function loadFlowRp(
    context: AuthContext,
    environmentId: string,
    rpEnvironmentId: string,
    origin: string,
    id: string,
  ): Promise<Held> {
    const key = JSON.stringify([context.owner, environmentId, id]);
    const heldAttempt = [...held.values()].find(
      (item) => item.flowRp?.key === key && item.pending !== null,
    );
    if (heldAttempt) return heldAttempt;
    const attempt = await flowRpAttempts?.read(key);
    const [detail, listed] = await Promise.all([
      readFlowRp(reader, context, rpEnvironmentId, id).catch((error) => {
        if (attempt)
          return {
            ...attempt.before,
            definition: undefined,
            validReferences: true,
            allowsWrite: false,
            state: undefined,
            modifiedOn: undefined,
            userType: undefined,
            sharingType: undefined,
            sharedUserType: undefined,
          };
        throw error;
      }),
      flowRpAttempts
        ? findFlowRp(context, rpEnvironmentId, id).catch((error) => {
            // A refused list cannot grant ownership. An outage says nothing about it.
            if (
              !attempt &&
              error instanceof AppError &&
              error.code === 'MICROSOFT_UNAVAILABLE' &&
              !isFlowRpForbidden(error)
            )
              throw error;
            return undefined;
          })
        : undefined,
    ]);
    const before = attempt?.before ?? detail;
    const parsedBefore = attempt ? readDefinition(before.text) : null;
    const connectionReferences = summarizeConnectionReferences(
      !attempt && !detail.validReferences ? null : before.connectionReferences,
      attempt ? (parsedBefore?.ok ? parsedBefore.definition : undefined) : detail.definition,
    );
    const shared =
      isSharedFlowRp(listed?.properties, listed?.fromSharedList) || isSharedFlowRp(detail);
    const document: FlowDocument = {
      sessionId: randomUUID(),
      provider: 'flowrp',
      ...(shared ? { shared: true } : {}),
      name: before.name,
      state: detail.state,
      modifiedOn: detail.modifiedOn,
      connectionReferences,
      text: before.text,
      pendingText: attempt?.submitted ?? null,
      capability: canWriteFlowRp(listed, detail) ? 'writable' : 'local',
    };
    return {
      owner: context.owner,
      environment: origin,
      workflowId: null,
      baseline: null,
      flowRp: { key, environmentId, rpEnvironmentId, id, before },
      document,
      pending: attempt ? { text: attempt.submitted, rejection: null } : null,
      locked: attempt != null,
      lastUpload: 'none',
    };
  }
  async function load(
    account: string,
    environmentId: string,
    flowId: string,
  ): Promise<FlowDocument> {
    const result = await session.withSession(async (context) => {
      if (context.owner !== account) throw new AppError('SESSION_CHANGED', 409);
      const environment = inventory.environment(environmentId, context.owner);
      const local = flowId.startsWith('flowrp~');
      const id = guidSchema.parse(local ? flowId.slice(7) : flowId);
      if (local) {
        const rpEnvironmentId =
          inventory.flowRpEnvironmentId?.(environmentId, context.owner) ?? environmentId;
        return loadFlowRp(context, environmentId, rpEnvironmentId, environment.url, id);
      }
      const pending = [...held.values()].find(
        (item) =>
          item.owner === context.owner &&
          item.environment === environment.url &&
          item.workflowId === id &&
          item.pending !== null,
      );
      if (pending) return pending;
      const remote = await read(environment.url, id, context);
      const document: FlowDocument = {
        sessionId: randomUUID(),
        name: remote.name,
        state: remote.state,
        modifiedOn: remote.modifiedOn,
        connectionReferences: remote.connectionReferences,
        text: remote.text,
        pendingText: null,
        capability: remote.capability,
      };
      const item: Held = {
        owner: context.owner,
        environment: environment.url,
        workflowId: id,
        baseline: remote,
        document,
        pending: null,
        locked: false,
        lastUpload: 'none',
      };
      return item;
    });
    held.set(result.document.sessionId, result);
    pruneHeld();
    return result.document;
  }
  function unconfirmed(item: Held): UploadResult {
    const reason = item.pending?.rejection;
    return {
      outcome: 'unknown',
      document: null,
      ...(reason && canReportUnconfirmed(reason) ? { rejection: reason } : {}),
    };
  }
  async function observe(
    item: Held,
    context: AuthContext,
    confirmUnchanged = true,
  ): Promise<UploadResult> {
    let current: Remote;
    try {
      current = await read(item.environment, item.workflowId as string, context);
    } catch {
      return unconfirmed(item);
    }
    const stored = current.clientData.properties.definition;
    const unchanged =
      item.baseline?.etag === current.etag &&
      structurallyEqual(item.baseline.clientData.properties.definition, stored);
    const pending = item.pending?.text ?? null;
    const match =
      pending === null ? 'different' : compareReadBackDefinition(JSON.parse(pending), stored);
    if (
      pending !== null &&
      (match === 'exact' || (match === 'service-supplemented' && !unchanged))
    ) {
      item.baseline = current;
      item.document = withConnectionReferences(
        {
          ...item.document,
          text: match === 'service-supplemented' ? pending : current.text,
          pendingText: null,
          name: current.name,
          state: current.state,
          modifiedOn: current.modifiedOn,
          capability: current.capability,
        },
        current.connectionReferences,
      );
      item.pending = null;
      item.locked = false;
      item.lastUpload = 'saved';
      pruneHeld();
      return { outcome: 'verified', document: item.document };
    }
    if (unchanged) {
      if (pending === null && item.lastUpload === 'saved')
        return { outcome: 'verified', document: item.document };
      if (!confirmUnchanged) return { outcome: 'unknown', document: null };
      const rejection = item.pending?.rejection;
      item.pending = null;
      item.locked = false;
      item.document = { ...item.document, pendingText: null };
      pruneHeld();
      return { outcome: 'unchanged', document: null, ...(rejection ? { rejection } : {}) };
    }
    item.pending = null;
    item.document = { ...item.document, pendingText: null };
    return { outcome: 'conflict', document: null };
  }
  function sameFlowRp(a: FlowRpAttempt['before'], b: FlowRpAttempt['before']) {
    return (
      structurallyEqual(JSON.parse(a.text), JSON.parse(b.text)) &&
      structurallyEqual(a.connectionReferences, b.connectionReferences)
    );
  }
  async function observeFlowRp(
    item: Held,
    context: AuthContext,
    confirmUnchanged: boolean,
  ): Promise<UploadResult> {
    const target = item.flowRp;
    if (!target || !flowRpAttempts) throw new AppError('FLOW_WRITE_PROTECTED', 409);
    const attempt = await flowRpAttempts.read(target.key).catch(() => undefined);
    if (attempt === undefined) return { outcome: 'unknown', document: null };
    if (!attempt && item.lastUpload !== 'saved')
      return { outcome: item.locked ? 'conflict' : 'unchanged', document: null };
    let current: Awaited<ReturnType<typeof readFlowRp>>;
    try {
      current = await readFlowRp(reader, context, target.rpEnvironmentId, target.id);
      await context.assertCurrent();
    } catch {
      return unconfirmed(item);
    }
    if (!attempt)
      return sameFlowRp(target.before, current)
        ? { outcome: 'verified', document: item.document }
        : { outcome: 'conflict', document: null };
    const submitted = readDefinition(attempt.submitted);
    if (!submitted.ok || !current.validReferences) return { outcome: 'unknown', document: null };
    const unchanged = sameFlowRp(attempt.before, current);
    const rejection = item.pending?.text === attempt.submitted ? item.pending.rejection : null;
    if (unchanged && !confirmUnchanged && !rejection) return { outcome: 'unknown', document: null };
    const verified =
      !unchanged &&
      structurallyEqual(attempt.before.connectionReferences, current.connectionReferences) &&
      compareReadBackDefinition(
        flowRpDesignDefinition(submitted.definition),
        flowRpDesignDefinition(current.definition),
      ) !== 'different';
    try {
      await flowRpAttempts.clear(target.key);
    } catch {
      return unconfirmed(item);
    }
    item.pending = null;
    if (verified) {
      target.before = current;
      item.document = withConnectionReferences(
        {
          ...item.document,
          name: current.name,
          state: current.state,
          modifiedOn: current.modifiedOn,
          text: attempt.submitted,
          pendingText: null,
        },
        summarizeConnectionReferences(current.connectionReferences, submitted.definition),
      );
      item.locked = false;
      item.lastUpload = 'saved';
      pruneHeld();
      return { outcome: 'verified', document: item.document };
    }
    item.document = { ...item.document, pendingText: null };
    item.locked = !unchanged;
    if (unchanged) pruneHeld();
    return {
      outcome: unchanged ? 'unchanged' : 'conflict',
      document: null,
      ...(unchanged && rejection ? { rejection } : {}),
    };
  }
  async function uploadFlowRp(
    item: Held,
    context: AuthContext,
    parsed: Extract<ReturnType<typeof readDefinition>, { ok: true }>,
  ): Promise<UploadResult> {
    const target = item.flowRp;
    if (!target || !flowRpAttempts || item.document.capability !== 'writable')
      throw new AppError('FLOW_WRITE_PROTECTED', 409);
    if (item.locked || (await flowRpAttempts.read(target.key)))
      throw new AppError('UPLOAD_PENDING', 409);
    const current = await readFlowRp(reader, context, target.rpEnvironmentId, target.id);
    if (!current.allowsWrite) throw new AppError('FLOW_WRITE_PROTECTED', 409);
    if (!sameFlowRp(target.before, current)) throw new AppError('REMOTE_DRIFT', 409);
    const definition = flowRpDesignDefinition(parsed.definition);
    if (
      compareReadBackDefinition(definition, flowRpDesignDefinition(current.definition)) !==
      'different'
    ) {
      if (!canWriteFlowRp(await findFlowRp(context, target.rpEnvironmentId, target.id), current))
        throw new AppError('FLOW_WRITE_PROTECTED', 409);
      item.document = withConnectionReferences(
        {
          ...item.document,
          name: current.name,
          state: current.state,
          modifiedOn: current.modifiedOn,
          text: parsed.text,
        },
        summarizeConnectionReferences(current.connectionReferences, parsed.definition),
      );
      item.lastUpload = 'saved';
      return { outcome: 'verified', document: item.document };
    }
    await backup({
      provider: 'flowrp',
      environment: target.environmentId,
      workflowId: target.id,
      definition: current.definition,
      connectionReferences: current.connectionReferences,
    });
    const listed = await findFlowRp(context, target.rpEnvironmentId, target.id);
    const final = await readFlowRp(reader, context, target.rpEnvironmentId, target.id);
    if (!canWriteFlowRp(listed, final)) throw new AppError('FLOW_WRITE_PROTECTED', 409);
    if (!sameFlowRp(current, final)) throw new AppError('REMOTE_DRIFT', 409);
    const bearer = await context.token(flowRpResource);
    await context.assertCurrent();
    await flowRpAttempts.save(target.key, {
      before: {
        name: final.name,
        text: final.text,
        connectionReferences: final.connectionReferences,
      },
      submitted: parsed.text,
    });
    item.pending = { text: parsed.text, rejection: null };
    item.lastUpload = 'sent';
    item.locked = true;
    item.document = { ...item.document, pendingText: parsed.text };
    touch(item.document.sessionId, item);
    item.pending.rejection = await writeFlowRp(
      fetchImpl,
      bearer,
      target.rpEnvironmentId,
      target.id,
      definition,
      final.connectionReferences,
    );
    return observeFlowRp(item, context, false);
  }
  // Tabs that reopened a pending write share its session. Each one that learns
  // of the save continues in its own, or a later save in one tab would move the
  // baseline that protects the others.
  function deliver(item: Held, result: UploadResult): UploadResult {
    if (result.outcome !== 'verified') return result;
    const document = { ...item.document, sessionId: randomUUID() };
    if (item.previous) held.delete(item.previous);
    held.set(document.sessionId, {
      ...item,
      ...(item.flowRp ? { flowRp: { ...item.flowRp } } : {}),
      document,
      lastUpload: 'none',
      previous: item.document.sessionId,
    });
    pruneHeld();
    return { outcome: 'verified', document };
  }
  async function upload(account: string, id: string, text: string): Promise<UploadResult> {
    try {
      return await uploadOnce(account, id, text);
    } catch (error) {
      // Without a write there is no result to check, only a sign-in to repair.
      if (
        error instanceof AppError &&
        error.code === 'CLI_FAILED' &&
        held.get(id)?.lastUpload === 'none'
      )
        throw new AppError('AUTH_REQUIRED', 401);
      throw error;
    }
  }
  async function uploadOnce(account: string, id: string, text: string): Promise<UploadResult> {
    const parsed = readDefinition(text);
    if (!parsed.ok) throw new AppError('DOCUMENT_INVALID');
    const item = held.get(id);
    if (item && item.pending === null) item.lastUpload = 'none';
    return session.withSession(async (context) => {
      const item = get(id, account, context);
      if (item.flowRp) return deliver(item, await uploadFlowRp(item, context, parsed));
      if (!item.workflowId || !item.baseline || item.document.capability !== 'writable')
        throw new AppError('FLOW_WRITE_PROTECTED', 409);
      if (
        item.locked ||
        [...held.values()].some(
          (other) =>
            other !== item &&
            other.owner === item.owner &&
            other.environment === item.environment &&
            other.workflowId === item.workflowId &&
            other.pending !== null,
        )
      )
        throw new AppError('UPLOAD_PENDING', 409);
      const current = await read(item.environment, item.workflowId, context);
      if (
        current.etag !== item.baseline.etag ||
        !structurallyEqual(current.clientData, item.baseline.clientData)
      )
        throw new AppError('REMOTE_DRIFT', 409);
      if (current.capability !== 'writable') throw new AppError('FLOW_WRITE_PROTECTED', 409);
      await backup({
        environment: item.environment,
        workflowId: item.workflowId,
        etag: current.etag,
        clientdata: current.clientData,
      });
      const clientData = structuredClone(current.clientData);
      clientData.properties.definition = parsed.definition;
      const bearer = await context.token(item.environment);
      await context.assertCurrent();
      item.pending = { text, rejection: null };
      item.lastUpload = 'sent';
      item.document = { ...item.document, pendingText: text };
      item.locked = true;
      touch(id, item);
      // One conditional write. Even a lost response goes through read-back;
      // an unknown result is locked until an explicit reconciliation request.
      try {
        const response = await fetchImpl(endpoint(item.environment, item.workflowId), {
          method: 'PATCH',
          redirect: 'error',
          signal: AbortSignal.timeout(30000),
          headers: {
            Authorization: `Bearer ${bearer}`,
            'Content-Type': 'application/json',
            'If-Match': current.etag,
            'OData-Version': '4.0',
            'OData-MaxVersion': '4.0',
          },
          body: JSON.stringify({ clientdata: JSON.stringify(clientData) }),
        });
        item.pending.rejection = await readUploadRejection(response, parsed.definition);
      } catch {
        // The result is classified only by fresh remote evidence below.
        return deliver(item, await observe(item, context, false));
      }
      return deliver(item, await observe(item, context, item.pending.rejection !== null));
    }, true);
  }
  const reconcile = (account: string, id: string, acknowledgeUnchanged = false) =>
    session.withSession(async (context) => {
      const item = get(id, account, context);
      if (!item.flowRp && !item.workflowId) throw new AppError('FLOW_WRITE_PROTECTED', 409);
      const pending = [...held.values()].find(
        (other) =>
          other.pending !== null &&
          (item.flowRp
            ? other.flowRp?.key === item.flowRp.key
            : other.owner === item.owner &&
              other.environment === item.environment &&
              other.workflowId === item.workflowId),
      );
      const result = item.flowRp
        ? await observeFlowRp(pending ?? item, context, acknowledgeUnchanged)
        : await observe(pending ?? item, context);
      if (!pending || pending === item) return deliver(item, result);
      // The write came from another editor. Neither its rejection nor its saved
      // document describes this draft, and adopting its base would hide that edit.
      return {
        outcome: result.outcome === 'verified' ? 'conflict' : result.outcome,
        document: null,
      };
    }, true);
  return {
    load,
    triggerSummaries,
    donorActions,
    listBackups,
    readBackup,
    upload,
    reconcile,
    clearIdle,
  };
}
export function localBackupStore(directory: string) {
  return {
    async list(): Promise<BackupEntry[]> {
      let entries: import('node:fs').Dirent[];
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      const root = path.resolve(directory);
      const items: { id: string; ms: number; size: number }[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !backupIdSchema.safeParse(entry.name).success) continue;
        let info: Awaited<ReturnType<typeof stat>>;
        try {
          info = await stat(path.resolve(root, entry.name));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        if (!info.isFile() || info.size > HTTP_LIMITS.definitionBytes) continue;
        const match = /^(\d{10,15})-/.exec(entry.name);
        const parsedMs = match ? Number(match[1]) : Number.NaN;
        const fallbackMs = Math.trunc(info.mtimeMs);
        const candidateMs = Number.isFinite(parsedMs) ? parsedMs : fallbackMs;
        const ms = Number.isFinite(new Date(candidateMs).getTime()) ? candidateMs : fallbackMs;
        items.push({ id: entry.name, ms, size: info.size });
      }
      items.sort((a, b) => b.ms - a.ms || b.id.localeCompare(a.id));
      return items.map(({ id, ms, size }) => ({
        id,
        savedAt: new Date(ms).toISOString(),
        size,
      }));
    },
    async head(id: string): Promise<string> {
      const file = await open(path.join(directory, backupIdSchema.parse(id))).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw new AppError('NOT_FOUND', 404);
        throw error;
      });
      try {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(BACKUP_HEAD_BYTES), 0);
        return buffer.toString('utf8', 0, bytesRead);
      } finally {
        await file.close();
      }
    },
    async read(id: string): Promise<string> {
      backupIdSchema.parse(id);
      const root = path.resolve(directory);
      const target = path.resolve(root, id);
      if (path.dirname(target) !== root || path.basename(target) !== id)
        throw new AppError('REQUEST_INVALID', 400);
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw new AppError('NOT_FOUND', 404);
        throw error;
      }
      if (!info.isFile()) throw new AppError('NOT_FOUND', 404);
      if (info.size > HTTP_LIMITS.definitionBytes) throw new AppError('REQUEST_TOO_LARGE', 413);
      try {
        return await readFile(target, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw new AppError('NOT_FOUND', 404);
        throw error;
      }
    },
  };
}
export function localBackup(directory: string) {
  return async (value: unknown) => {
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, `${Date.now()}-${randomUUID()}.json`),
        JSON.stringify(value, null, 2),
        { flag: 'wx', mode: 0o600 },
      );
    } catch {
      throw new AppError('BACKUP_FAILED', 503);
    }
  };
}
