import { z } from 'zod';
import { flowSchema, guidSchema } from './browsing.js';
export const connectionReferenceSchema = z
  .object({
    connectionName: z.string().min(1),
    connector: z.string().regex(/^[\w.-]+$/),
  })
  .strict();
export const documentSchema = z
  .object({
    sessionId: guidSchema,
    name: z.string(),
    state: flowSchema.shape.state.optional(),
    modifiedOn: flowSchema.shape.modifiedOn.optional(),
    connectionReferences: z.array(connectionReferenceSchema).optional(),
    text: z.string(),
    pendingText: z.string().nullable(),
    provider: z.literal('flowrp').optional(),
    shared: z.boolean().optional(),
    capability: z.enum(['writable', 'draft', 'protected', 'local']),
  })
  .strict();
export type FlowDocument = z.infer<typeof documentSchema>;
export const loadDocumentSchema = z
  .object({
    account: z.string().min(1),
    environmentId: z.string().min(1),
    flowId: z.string().min(1),
  })
  .strict();
export const uploadSchema = z
  .object({ account: z.string().min(1), sessionId: guidSchema, text: z.string() })
  .strict();
/** `text` is what the tab sent. The server compares it with the flow as stored now. */
export const reconcileSchema = uploadSchema.extend({
  acknowledgeUnchanged: z.literal(true).optional(),
});
export const definitionErrorCode = z.enum([
  'InvalidTemplate',
  'InvalidOpenApiFlow',
  'InvalidWorkflowRunActionName',
  'InvalidWorkflowTriggerName',
  'OpenApiOperationParameterValidationFailed',
  'WorkflowOperationParametersExtraParameter',
  'WorkflowOperationParametersMissingParameter',
]);
const rejectionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('definition'),
      code: definitionErrorCode,
      action: z.string().optional(),
      parameter: z.string().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('local'),
      code: z.literal('RUN_AFTER_TARGET_MISSING'),
      subject: z.string(),
    })
    .strict(),
  z.object({ kind: z.enum(['auth', 'permission', 'missing', 'conflict', 'other']) }).strict(),
]);
export type UploadRejection = z.infer<typeof rejectionSchema>;
export function canReportUnconfirmed(reason: UploadRejection) {
  return reason.kind === 'auth' || reason.kind === 'permission' || reason.kind === 'missing';
}
export const uploadResultSchema = z
  .object({
    outcome: z.enum(['verified', 'unchanged', 'unknown', 'conflict']),
    document: documentSchema.nullable(),
    rejection: rejectionSchema.optional(),
  })
  .strict()
  .refine(
    (result) =>
      !result.rejection ||
      result.outcome === 'unchanged' ||
      (result.outcome === 'unknown' && canReportUnconfirmed(result.rejection)),
  );
export type UploadResult = z.infer<typeof uploadResultSchema>;
export function writeCapability(componentState: unknown): FlowDocument['capability'] {
  if (componentState === 0) return 'writable';
  if (componentState === 1) return 'draft';
  return 'protected';
}
export const backupIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,120}\.json$/)
  .refine((value) => !value.includes('..'));
export const backupEntrySchema = z
  .object({
    id: backupIdSchema,
    savedAt: z.string().min(1),
    size: z.number().int().nonnegative(),
  })
  .strict();
export type BackupEntry = z.infer<typeof backupEntrySchema>;
export const backupsSchema = z.object({ backups: z.array(backupEntrySchema) }).strict();
export const backupContentSchema = z.object({ text: z.string() }).strict();
const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    !Object.getOwnPropertySymbols(value).some((key) =>
      Object.prototype.propertyIsEnumerable.call(value, key),
    )
  );
};
const donorRecordSchema: z.ZodType<Record<string, unknown>> = z
  .custom<Record<string, unknown>>(isPlainRecord)
  .transform((record, ctx) => {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      const parsed = donorValueSchema.safeParse(entry);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({ code: 'custom', message: issue.message, path: [key, ...issue.path] });
        }
        continue;
      }
      Object.defineProperty(out, key, {
        value: parsed.data,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  });
export const donorValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string().regex(/^__DONOR_[1-9]\d*__$/),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(donorValueSchema),
    donorRecordSchema,
  ]),
);
export const donorActionSchema = z
  .object({
    id: z.string().min(1),
    actionName: z.string().min(1),
    connector: z.string().regex(/^[\w.-]+$/),
    apiId: z
      .string()
      .regex(
        /^(?:\/providers\/Microsoft\.(?:PowerApps|Web)(?:\/locations\/[\w-]+)?\/(?:managed)?apis\/[\w.-]+|\/apis\/[\w.-]+)$/i,
      ),
    operationId: z.string().regex(/^[\w.-]+$/),
    parameters: donorRecordSchema.optional(),
  })
  .strict();
export const donorActionsSchema = z.object({ actions: z.array(donorActionSchema) }).strict();
