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

/** One editor tab. Its baseline never moves: a verified save continues in a new session. */
type Held = {
  /** The same for every tab of one flow and account. */
  key: string;
  owner: string;
  environment: string;
  workflowId: string | null;
  baseline: Remote | null;
  flowRp?: {
    environmentId: string;
    rpEnvironmentId: string;
    id: string;
    before: FlowRpAttempt['before'];
  };
  document: FlowDocument;
  /** The last write this tab sent or reopened, for its rejection only. */
  write: Write | null;
  /** Kept only in case the reply that carried the next session was lost. */
  replaced: boolean;
};
type Write = { text: string; rejection: UploadRejection | null; source: Held };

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
  /** Writes whose remote result is still unknown, by flow. Nobody may write that flow. */
  const writes = new Map<string, Write>();
  const restoredAttempts = new Set<string>();
  const isIdle = (item: Held) => !writes.has(item.key) && !restoredAttempts.has(item.key);
  const fork = (item: Held, changes: Partial<Held>, document: Partial<FlowDocument>): Held => ({
    ...item,
    replaced: false,
    ...changes,
    document: { ...item.document, ...document, sessionId: randomUUID() },
  });
  const reopen = (write: Write) => fork(write.source, { write }, { pendingText: write.text });
  function touch(id: string, item: Held) {
    held.delete(id);
    held.set(id, item);
  }
  function pruneHeld() {
    const idle = [...held].filter(([, item]) => isIdle(item));
    for (const replaced of [true, false]) {
      const group = idle.filter(([, item]) => item.replaced === replaced);
      for (const [id] of group.slice(0, Math.max(0, group.length - MAX_IDLE_HELD))) held.delete(id);
    }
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
    const write = writes.get(key);
    if (write) return reopen(write);
    const attempt = await flowRpAttempts?.read(key);
    if (attempt) restoredAttempts.add(key);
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
      key,
      owner: context.owner,
      environment: origin,
      workflowId: null,
      baseline: null,
      flowRp: { environmentId, rpEnvironmentId, id, before },
      document,
      write: null,
      replaced: false,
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
      const key = JSON.stringify([context.owner, environment.url, id]);
      const write = writes.get(key);
      if (write) return reopen(write);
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
        key,
        owner: context.owner,
        environment: environment.url,
        workflowId: id,
        baseline: remote,
        document,
        write: null,
        replaced: false,
      };
      return item;
    });
    held.set(result.document.sessionId, result);
    pruneHeld();
    return result.document;
  }
  const rejectionOf = (item: Held, text: string) =>
    item.write?.text === text ? item.write.rejection : null;
  function unconfirmed(item: Held, text: string): UploadResult {
    const reason = rejectionOf(item, text);
    return {
      outcome: 'unknown',
      document: null,
      ...(reason && canReportUnconfirmed(reason) ? { rejection: reason } : {}),
    };
  }
  function unchanged(item: Held, text: string): UploadResult {
    const rejection = rejectionOf(item, text);
    pruneHeld();
    return { outcome: 'unchanged', document: null, ...(rejection ? { rejection } : {}) };
  }
  function verified(item: Held, changes: Partial<Held>, document: Partial<FlowDocument>) {
    const next = fork(item, { ...changes, write: null }, { ...document, pendingText: null });
    item.replaced = true;
    held.set(next.document.sessionId, next);
    pruneHeld();
    return { outcome: 'verified' as const, document: next.document };
  }
  // Only the tab knows what it sent, so every check brings that text. The answer
  // compares it, and then this tab's own baseline, with the flow as stored now.
  async function observe(
    item: Held,
    text: string,
    context: AuthContext,
    confirmUnchanged = true,
  ): Promise<UploadResult> {
    let current: Remote;
    try {
      current = await read(item.environment, item.workflowId as string, context);
    } catch {
      return unconfirmed(item, text);
    }
    const { definition: stored, connectionReferences } = current.clientData.properties;
    const sameReferences = (base: Remote) =>
      structurallyEqual(base.clientData.properties.connectionReferences, connectionReferences);
    const sameDefinition = (base: Remote) =>
      structurallyEqual(base.clientData.properties.definition, stored);
    const isBase = (base: Remote | null) =>
      base?.etag === current.etag && sameReferences(base) && sameDefinition(base);
    const landed = (sent: string, base: Remote | null) => {
      if (!base || !sameReferences(base)) return null;
      const submitted = readDefinition(sent);
      if (!submitted.ok) return null;
      const match = compareReadBackDefinition(submitted.definition, stored);
      // A supplement that was already stored before the write proves nothing.
      return match === 'exact' || (match === 'service-supplemented' && !sameDefinition(base))
        ? match
        : null;
    };
    const write = writes.get(item.key);
    const ownsWrite =
      write !== undefined && (item.write === write || item.write === null) && text === write.text;
    const saved =
      !write || ownsWrite || !isBase(item.baseline) ? landed(text, item.baseline) : null;
    if (write) {
      const base = write.source.baseline;
      if ((confirmUnchanged && ownsWrite) || !isBase(base) || landed(write.text, base))
        writes.delete(item.key);
      else if (!saved && (ownsWrite || isBase(item.baseline)))
        return { outcome: 'unknown', document: null };
    }
    if (saved)
      return verified(
        item,
        { baseline: current },
        {
          text: saved === 'service-supplemented' ? text : current.text,
          name: current.name,
          state: current.state,
          modifiedOn: current.modifiedOn,
          capability: current.capability,
          connectionReferences: current.connectionReferences,
        },
      );
    return isBase(item.baseline) ? unchanged(item, text) : { outcome: 'conflict', document: null };
  }
  function parseFlowRpText(text: string) {
    try {
      return { ok: true, value: JSON.parse(text) as unknown };
    } catch {
      return { ok: false };
    }
  }
  function sameFlowRp(a: FlowRpAttempt['before'], b: FlowRpAttempt['before']) {
    const left = parseFlowRpText(a.text);
    const right = parseFlowRpText(b.text);
    return (
      left.ok &&
      right.ok &&
      structurallyEqual(left.value, right.value) &&
      structurallyEqual(a.connectionReferences, b.connectionReferences)
    );
  }
  function verifiedFlowRp(
    item: Held,
    text: string,
    definition: FlowDefinition,
    current: Awaited<ReturnType<typeof readFlowRp>>,
  ) {
    return verified(item, item.flowRp ? { flowRp: { ...item.flowRp, before: current } } : {}, {
      name: current.name,
      state: current.state,
      modifiedOn: current.modifiedOn,
      text,
      connectionReferences: summarizeConnectionReferences(current.connectionReferences, definition),
    });
  }
  async function observeFlowRp(
    item: Held,
    text: string,
    context: AuthContext,
    confirmUnchanged: boolean,
  ): Promise<UploadResult> {
    const target = item.flowRp;
    if (!target || !flowRpAttempts) throw new AppError('FLOW_WRITE_PROTECTED', 409);
    const attempt = await flowRpAttempts.read(item.key).catch(() => undefined);
    if (attempt === undefined) return { outcome: 'unknown', document: null };
    let current: Awaited<ReturnType<typeof readFlowRp>>;
    try {
      current = await readFlowRp(reader, context, target.rpEnvironmentId, target.id);
      await context.assertCurrent();
    } catch {
      return unconfirmed(item, text);
    }
    if (!current.validReferences) return { outcome: 'unknown', document: null };
    const landed = (sent: string, before: FlowRpAttempt['before']) => {
      const submitted = readDefinition(sent);
      if (
        !submitted.ok ||
        !structurallyEqual(before.connectionReferences, current.connectionReferences)
      )
        return null;
      const match = compareReadBackDefinition(
        flowRpDesignDefinition(submitted.definition),
        flowRpDesignDefinition(current.definition),
      );
      return match === 'exact' || (match !== 'different' && !sameFlowRp(before, current))
        ? submitted.definition
        : null;
    };
    const write = writes.get(item.key);
    const ownsAttempt =
      attempt !== null &&
      (write ? item.write === write || item.write === null : item.write === null) &&
      text === attempt.submitted;
    const saved =
      !attempt || ownsAttempt || !sameFlowRp(target.before, current)
        ? landed(text, target.before)
        : null;
    if (!attempt) {
      restoredAttempts.delete(item.key);
      writes.delete(item.key);
    } else {
      const refused = write?.text === attempt.submitted && write.rejection !== null;
      if (
        (confirmUnchanged && ownsAttempt) ||
        refused ||
        !sameFlowRp(attempt.before, current) ||
        landed(attempt.submitted, attempt.before)
      ) {
        try {
          await flowRpAttempts.clear(item.key);
        } catch {
          return unconfirmed(item, text);
        }
        restoredAttempts.delete(item.key);
        writes.delete(item.key);
      } else if (!saved && (ownsAttempt || sameFlowRp(target.before, current)))
        return { outcome: 'unknown', document: null };
    }
    if (saved) return verifiedFlowRp(item, text, saved, current);
    return sameFlowRp(target.before, current)
      ? unchanged(item, text)
      : { outcome: 'conflict', document: null };
  }
  function startWrite(item: Held, text: string) {
    const write: Write = { text, rejection: null, source: item };
    item.write = write;
    writes.set(item.key, write);
    touch(item.document.sessionId, item);
    return write;
  }
  async function uploadFlowRp(
    item: Held,
    context: AuthContext,
    parsed: Extract<ReturnType<typeof readDefinition>, { ok: true }>,
  ): Promise<UploadResult> {
    const target = item.flowRp;
    if (!target || !flowRpAttempts || item.document.capability !== 'writable')
      throw new AppError('FLOW_WRITE_PROTECTED', 409);
    if (await flowRpAttempts.read(item.key)) {
      restoredAttempts.add(item.key);
      throw new AppError('UPLOAD_PENDING', 409);
    }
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
      return verifiedFlowRp(item, parsed.text, parsed.definition, current);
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
    const before = {
      name: final.name,
      text: final.text,
      connectionReferences: final.connectionReferences,
    };
    await flowRpAttempts.save(item.key, { before, submitted: parsed.text });
    const write = startWrite(item, parsed.text);
    write.rejection = await writeFlowRp(
      fetchImpl,
      bearer,
      target.rpEnvironmentId,
      target.id,
      definition,
      final.connectionReferences,
    );
    return observeFlowRp(item, parsed.text, context, false);
  }
  async function upload(account: string, id: string, text: string): Promise<UploadResult> {
    const parsed = readDefinition(text);
    if (!parsed.ok) throw new AppError('DOCUMENT_INVALID');
    const before = held.get(id)?.write;
    return session
      .withSession(async (context) => {
        const item = get(id, account, context);
        return item.flowRp
          ? uploadFlowRp(item, context, parsed)
          : uploadDataverse(item, context, parsed);
      }, true)
      .catch((error) => {
        // Without a write there is no result to check, only a sign-in to repair.
        if (
          error instanceof AppError &&
          error.code === 'CLI_FAILED' &&
          held.get(id)?.write === before
        )
          throw new AppError('AUTH_REQUIRED', 401);
        throw error;
      });
  }
  async function uploadDataverse(
    item: Held,
    context: AuthContext,
    { text, definition }: Extract<ReturnType<typeof readDefinition>, { ok: true }>,
  ): Promise<UploadResult> {
    if (!item.workflowId || !item.baseline || item.document.capability !== 'writable')
      throw new AppError('FLOW_WRITE_PROTECTED', 409);
    if (writes.has(item.key)) throw new AppError('UPLOAD_PENDING', 409);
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
    clientData.properties.definition = definition;
    const bearer = await context.token(item.environment);
    await context.assertCurrent();
    const write = startWrite(item, text);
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
      write.rejection = await readUploadRejection(response, definition);
    } catch {
      // The result is classified only by fresh remote evidence below.
      return observe(item, text, context, false);
    }
    return observe(item, text, context, write.rejection !== null);
  }
  const reconcile = (account: string, id: string, text: string, acknowledgeUnchanged = false) =>
    session.withSession(async (context) => {
      const item = get(id, account, context);
      if (item.flowRp) return observeFlowRp(item, text, context, acknowledgeUnchanged);
      if (!item.workflowId) throw new AppError('FLOW_WRITE_PROTECTED', 409);
      return observe(item, text, context);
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
