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
import { ROUTES } from '../contracts/protocol.js';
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
  const parseFlowId = (url: URL) => {
    const rawFlowId = url.searchParams.get('flowId') ?? '';
    return rawFlowId.startsWith('flowrp~')
      ? `flowrp~${guidSchema.parse(rawFlowId.slice(7))}`
      : guidSchema.parse(rawFlowId);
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
          [ROUTES.triggerSummary]: {
            method: 'GET' as const,
            handle: (_: unknown, url: URL) =>
              documents.triggerSummary({
                account: expectedAccount(url),
                environmentId: environmentId(url),
                flowId: parseFlowId(url),
              }),
          },
          [ROUTES.donorActions]: {
            method: 'GET' as const,
            handle: (_: unknown, url: URL) =>
              documents.donorActions({
                account: expectedAccount(url),
                environmentId: environmentId(url),
                flowId: parseFlowId(url),
              }),
          },
          [ROUTES.backups]: {
            method: 'GET' as const,
            handle: (_: unknown, url: URL) =>
              documents.listBackups({
                account: expectedAccount(url),
                environmentId: environmentId(url),
                flowId: parseFlowId(url),
              }),
          },
          [ROUTES.backup]: {
            method: 'GET' as const,
            handle: (_: unknown, url: URL) =>
              documents.readBackup({
                account: expectedAccount(url),
                environmentId: environmentId(url),
                flowId: parseFlowId(url),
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
