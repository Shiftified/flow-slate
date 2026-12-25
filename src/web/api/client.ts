import type { z } from 'zod';
import {
  creatorsSchema,
  environmentsSchema,
  flowsSchema,
  metadataSchema,
  profileSchema,
  proposalSchema,
  sessionSchema,
  successSchema,
  triggerSummariesSchema,
} from '../../contracts/browsing.js';
import {
  backupContentSchema,
  backupsSchema,
  documentSchema,
  donorActionsSchema,
  uploadResultSchema,
} from '../../contracts/editor.js';
import { INSTANCE_HEADER, ROUTES, type TransportError } from '../../contracts/protocol.js';
import { errorSchema, inspectionSchema } from '../../contracts/schemas.js';
import type { InspectionResult } from '../../core/definition.js';

import { acceptsResponse, announceExit, serverInstance } from './lifetime.js';

export class ApiFailure extends Error {
  constructor(readonly code: TransportError) {
    super(code);
  }
}

/** The only browser fetch owner. Flow documents never pass through a closed DTO. */
async function request<T>(
  route: string,
  schema: z.ZodType<T>,
  options: RequestInit = {},
): Promise<T> {
  let response: Response;
  try {
    const headers = new Headers(options.headers);
    const id = serverInstance();
    if (id) headers.set(INSTANCE_HEADER, id);
    response = await fetch(route, { ...options, headers });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiFailure('NETWORK_UNAVAILABLE');
  }
  if (!acceptsResponse(response.headers.get(INSTANCE_HEADER))) {
    throw new ApiFailure(
      route === ROUTES.upload || route === ROUTES.reconcile
        ? 'DOCUMENT_EXPIRED'
        : 'SESSION_CHANGED',
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ApiFailure('RESPONSE_INVALID');
  }
  if (!response.ok) {
    const parsed = errorSchema.safeParse(payload);
    throw new ApiFailure(parsed.success ? parsed.data.error : 'RESPONSE_INVALID');
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new ApiFailure('RESPONSE_INVALID');
  return parsed.data;
}

export function inspect(text: string, signal: AbortSignal): Promise<InspectionResult> {
  return request(ROUTES.inspect, inspectionSchema, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: text,
    signal,
  });
}
const post = (body: unknown = { confirm: true }): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const accountRoute = (route: string, account: string) =>
  `${route}?${new URLSearchParams({ account })}`;
const environmentRoute = (route: string, id: string, account: string) =>
  `${route}?${new URLSearchParams({ environmentId: id, account })}`;
export const api = {
  async restarted() {
    try {
      const response = await fetch(ROUTES.health, {
        cache: 'no-store',
        signal: AbortSignal.timeout(2500),
      });
      const id = response.headers.get(INSTANCE_HEADER);
      return (
        response.ok &&
        !!id &&
        id !== serverInstance() &&
        (await response.json()).application === 'FlowSlate'
      );
    } catch {
      return false;
    }
  },
  document: (account: string, environmentId: string, flowId: string, signal: AbortSignal) =>
    request(ROUTES.document, documentSchema, {
      ...post({ account, environmentId, flowId }),
      signal,
    }),
  upload: (account: string, sessionId: string, text: string) =>
    request(ROUTES.upload, uploadResultSchema, post({ account, sessionId, text })),
  reconcile: (account: string, sessionId: string, text: string, acknowledgeUnchanged?: true) =>
    request(
      ROUTES.reconcile,
      uploadResultSchema,
      post({ account, sessionId, text, acknowledgeUnchanged }),
    ),
  session: (signal?: AbortSignal) =>
    request(ROUTES.session, sessionSchema, { signal: signal ?? null }),
  async exit() {
    await request(ROUTES.exit, successSchema, post());
    announceExit();
  },
  login: () => request(ROUTES.login, sessionSchema, post()),
  logout: () => request(ROUTES.logout, successSchema, post()),
  detect: () => request(ROUTES.setupDetect, proposalSchema, post()),
  resolveEmail: (email: string) => request(ROUTES.setupEmail, proposalSchema, post({ email })),
  confirm: (tenantId: string) => request(ROUTES.setupConfirm, sessionSchema, post({ tenantId })),
  profile: (account: string, signal: AbortSignal) =>
    request(accountRoute(ROUTES.profile, account), profileSchema, { signal }),
  creators: (account: string, signal: AbortSignal) =>
    request(accountRoute(ROUTES.creators, account), creatorsSchema, { signal }),
  environments: (account: string, signal: AbortSignal) =>
    request(accountRoute(ROUTES.environments, account), environmentsSchema, { signal }),
  flows: (id: string, account: string, signal: AbortSignal) =>
    request(environmentRoute(ROUTES.flows, id, account), flowsSchema, { signal }),
  metadata: (id: string, account: string, signal: AbortSignal) =>
    request(environmentRoute(ROUTES.metadata, id, account), metadataSchema, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
    }),
  triggerSummaries: (account: string, environmentId: string, flowIds: readonly string[]) => {
    const query = new URLSearchParams({ account, environmentId });
    for (const flowId of flowIds) query.append('flowId', flowId);
    return request(`${ROUTES.triggerSummaries}?${query}`, triggerSummariesSchema);
  },
  donorActions: (
    target: { account: string; environmentId: string; flowId: string },
    signal?: AbortSignal,
  ) =>
    request(`${ROUTES.donorActions}?${new URLSearchParams(target)}`, donorActionsSchema, {
      signal: signal ?? null,
    }),
  backups: (
    target: { account: string; environmentId: string; flowId: string },
    signal?: AbortSignal,
  ) =>
    request(`${ROUTES.backups}?${new URLSearchParams(target)}`, backupsSchema, {
      signal: signal ?? null,
    }),
  backup: (
    target: { account: string; environmentId: string; flowId: string; backupId: string },
    signal?: AbortSignal,
  ) =>
    request(`${ROUTES.backup}?${new URLSearchParams(target)}`, backupContentSchema, {
      signal: signal ?? null,
    }),
};
