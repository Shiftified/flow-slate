export const API_PREFIX = '/api/';
export const INSTANCE_HEADER = 'X-FlowSlate-Instance';
export const ROUTES = {
  health: '/api/health',
  exit: '/api/exit',
  inspect: '/api/definition/inspect',
  session: '/api/session',
  profile: '/api/session/profile',
  login: '/api/session/login',
  logout: '/api/session/logout',
  setupDetect: '/api/setup/detect',
  setupEmail: '/api/setup/email',
  setupConfirm: '/api/setup/confirm',
  environments: '/api/environments',
  creators: '/api/environments/creators',
  flows: '/api/flows',
  metadata: '/api/flows/metadata',
  triggerSummaries: '/api/flows/trigger-summaries',
  donorActions: '/api/flows/donor-actions',
  document: '/api/document',
  backups: '/api/document/backups',
  backup: '/api/document/backup',
  upload: '/api/document/upload',
  reconcile: '/api/document/reconcile',
} as const;

export const TRANSPORT_ERRORS = [
  'REQUEST_INVALID',
  'REQUEST_TOO_LARGE',
  'ORIGIN_REJECTED',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'INTERNAL_ERROR',
  'NETWORK_UNAVAILABLE',
  'RESPONSE_INVALID',
  'CLI_NOT_FOUND',
  'CLI_FAILED',
  'AUTH_REQUIRED',
  'AUTH_BUSY',
  'SESSION_CHANGED',
  'TENANT_INVALID',
  'SETUP_NOT_PROPOSED',
  'CONFIG_INVALID',
  'CONFIG_SAVE_FAILED',
  'MICROSOFT_UNAVAILABLE',
  'INVENTORY_INVALID',
  'ENVIRONMENT_UNKNOWN',
  'DOCUMENT_INVALID',
  'DOCUMENT_EXPIRED',
  'FLOW_WRITE_PROTECTED',
  'REMOTE_DRIFT',
  'BACKUP_FAILED',
  'BACKUP_FLOW_MISMATCH',
  'UPLOAD_PENDING',
] as const;
export type TransportError = (typeof TRANSPORT_ERRORS)[number];
export type ErrorEnvelope = { error: TransportError };

export const HTTP_LIMITS = {
  definitionBytes: 4 * 1024 * 1024,
  /** About one screen of rows, so opening an environment usually takes one session. */
  triggerSummaryFlows: 20,
} as const;
export const DEFAULT_PORT = 43127;
