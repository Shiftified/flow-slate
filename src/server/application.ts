import path from 'node:path';
import {
  guidSchema,
  intentSchema,
  setupConfirmSchema,
  setupEmailSchema,
} from '../contracts/browsing.js';
import {
  backupIdSchema,
  loadDocumentSchema,
  reconcileSchema,
  uploadSchema,
} from '../contracts/editor.js';
import { HTTP_LIMITS, ROUTES } from '../contracts/protocol.js';
import { createCli } from './auth/azure-cli.js';
import { createSession } from './auth/session.js';
import { loadTenant, saveTenant } from './auth/settings.js';
import { AppError } from './errors.js';
import { createDocuments, localBackup, localBackupStore } from './microsoft/documents.js';
import { localFlowRpAttempts } from './microsoft/flow-rp-attempts.js';
import { createInventory } from './microsoft/inventory.js';
import { createReader } from './microsoft/reads.js';

export type ApiRoutes = Record<
  string,
  { method: 'GET' | 'POST'; handle: (body: unknown, url: URL) => Promise<unknown> }
>;
export function applicationRoutes(
  session: ReturnType<typeof createSession>,
  inventory: ReturnType<typeof createInventory>,
  documents?: ReturnType<typeof createDocuments>,
): ApiRoutes {
  const environmentId = (url: URL) => {
    const value = url.searchParams.get('environmentId');
    if (!value) throw new AppError('ENVIRONMENT_UNKNOWN');
    return value;
  };
  const mutate = (operation: () => Promise<unknown>) => async (body: unknown) => {
    intentSchema.parse(body);
    inventory.clear();
    let busy = false;
    try {
      return await operation();
    } catch (error) {
      busy = error instanceof AppError && error.code === 'AUTH_BUSY';
      throw error;
    } finally {
      inventory.clear();
      if (!busy) documents?.clearIdle?.();
    }
  };
  const expectedAccount = (url: URL) => {
    const value = url.searchParams.get('account');
    if (!value) throw new AppError('SESSION_CHANGED', 409);
    return value;
  };
  const parseFlowId = (value: string) =>
    value.startsWith('flowrp~')
      ? `flowrp~${guidSchema.parse(value.slice(7))}`
      : guidSchema.parse(value);
  const flowId = (url: URL) => parseFlowId(url.searchParams.get('flowId') ?? '');
  const flowIds = (url: URL) => {
    const values = url.searchParams.getAll('flowId');
    if (!values.length || values.length > HTTP_LIMITS.triggerSummaryFlows)
      throw new AppError('REQUEST_INVALID');
    return values.map(parseFlowId);
  };
  return {
    ...(documents
      ? {
          [ROUTES.document]: {
            method: 'POST' as const,
            handle: async (body: unknown) => {
              const value = loadDocumentSchema.parse(body);
              return documents.load(value.account, value.environmentId, value.flowId);
            },
          },
          [ROUTES.triggerSummaries]: {
            method: 'GET' as const,
            handle: (_: unknown, url: URL) =>
              documents.triggerSummaries({
                account: expectedAccount(url),
                environmentId: environmentId(url),
                flowIds: flowIds(url),
              }),
          },
          [ROUTES.donorActions]: {
            method: 'GET' as const,
            handle: (_: unknown, url: URL) =>
              documents.donorActions({
                account: expectedAccount(url),
                environmentId: environmentId(url),
                flowId: flowId(url),
              }),
          },
          [ROUTES.backups]: {
            method: 'GET' as const,
            handle: (_: unknown, url: URL) =>
              documents.listBackups({
                account: expectedAccount(url),
                environmentId: environmentId(url),
                flowId: flowId(url),
              }),
          },
          [ROUTES.backup]: {
            method: 'GET' as const,
            handle: (_: unknown, url: URL) =>
              documents.readBackup({
                account: expectedAccount(url),
                environmentId: environmentId(url),
                flowId: flowId(url),
                backupId: backupIdSchema.parse(url.searchParams.get('backupId') ?? ''),
              }),
          },
          [ROUTES.upload]: {
            method: 'POST' as const,
            handle: async (body: unknown) => {
              const value = uploadSchema.parse(body);
              return documents.upload(value.account, value.sessionId, value.text);
            },
          },
          [ROUTES.reconcile]: {
            method: 'POST' as const,
            handle: async (body: unknown) => {
              const value = reconcileSchema.parse(body);
              return documents.reconcile(
                value.account,
                value.sessionId,
                value.text,
                value.acknowledgeUnchanged,
              );
            },
          },
        }
      : {}),
    [ROUTES.session]: { method: 'GET', handle: () => session.status() },
    [ROUTES.profile]: {
      method: 'GET',
      handle: (_, url) => inventory.profile(expectedAccount(url)),
    },
    [ROUTES.login]: { method: 'POST', handle: mutate(session.login) },
    [ROUTES.logout]: { method: 'POST', handle: mutate(session.logout) },
    [ROUTES.setupDetect]: { method: 'POST', handle: mutate(session.detect) },
    [ROUTES.setupEmail]: {
      method: 'POST',
      handle: (body) => session.resolveEmail(setupEmailSchema.parse(body).email),
    },
    [ROUTES.setupConfirm]: {
      method: 'POST',
      handle: (body) => session.confirm(setupConfirmSchema.parse(body).tenantId),
    },
    [ROUTES.environments]: {
      method: 'GET',
      handle: (_, url) => inventory.environments(expectedAccount(url)),
    },
    [ROUTES.creators]: {
      method: 'GET',
      handle: (_, url) => inventory.creators(expectedAccount(url)),
    },
    [ROUTES.flows]: {
      method: 'GET',
      handle: (_, url) => inventory.flows(environmentId(url), expectedAccount(url)),
    },
    [ROUTES.metadata]: {
      method: 'GET',
      handle: (_, url) => inventory.metadata(environmentId(url), expectedAccount(url)),
    },
  };
}

export async function createApplication(root: string) {
  const filename = path.join(root, '.local/settings.json');
  const session = createSession({
    run: createCli(root),
    tenantId: await loadTenant(filename),
    save: (id) => saveTenant(filename, id),
  });
  const reader = createReader();
  const inventory = createInventory(session, reader);
  const backupDirectory = path.join(root, '.local/backups');
  const documents = createDocuments({
    session,
    inventory,
    reader,
    backup: localBackup(backupDirectory),
    backupStore: localBackupStore(backupDirectory),
    flowRpAttempts: localFlowRpAttempts(path.join(root, '.local/pending-flow-rp')),
  });
  return applicationRoutes(session, inventory, documents);
}
