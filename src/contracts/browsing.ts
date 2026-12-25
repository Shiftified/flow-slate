import { z } from 'zod';
import { TRIGGER_KINDS } from '../core/trigger-facts.js';

export const guidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)
  .transform((value) => value.toLowerCase());
export const accountSchema = z.object({ tenantId: guidSchema, name: z.string().min(1) }).strict();
export const proposalSchema = z.object({ tenantId: guidSchema, label: z.string() }).strict();
export const sessionSchema = z
  .object({
    tenantId: guidSchema.nullable(),
    account: accountSchema.nullable(),
  })
  .strict();
export const photoContentTypes = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
] as const;
export const maxPhotoBytes = 2 * 1024 * 1024;
export const profileSchema = z
  .object({
    displayName: z.string().min(1).optional(),
    mail: z.string().min(1).optional(),
    photo: z
      .string()
      .max(4 * Math.ceil(maxPhotoBytes / 3) + 'data:image/jpeg;base64,'.length)
      .regex(new RegExp(`^data:(?:${photoContentTypes.join('|')});base64,[a-zA-Z0-9+/]+={0,2}$`))
      .optional(),
  })
  .strict();
export const environmentSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    url: z.url(),
    type: z.string(),
    geo: z.string().optional(),
    azureRegion: z.string().optional(),
    createdDateTime: z.string().optional(),
  })
  .strict();
export const environmentsSchema = z
  .object({
    environments: z.array(environmentSchema),
    excluded: z.number().int().nonnegative(),
  })
  .strict();
export const creatorsSchema = z
  .object({
    creators: z.array(z.object({ id: z.string().min(1), name: z.string().min(1) }).strict()),
  })
  .strict();
export const flowSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    provider: z.enum(['dataverse', 'flowrp']),
    description: z.string().optional(),
    uniqueName: z.string().optional(),
    stateLabel: z.string().optional(),
    statusLabel: z.string().optional(),
    componentStateLabel: z.string().optional(),
    workflowId: guidSchema.nullable(),
    flowRpId: guidSchema.nullable(),
    state: z.enum(['draft', 'active', 'inactive', 'unknown']),
    componentState: z.number().int().nullable(),
    modifiedOn: z.string(),
    createdOn: z.string().optional(),
    createdBy: z.string().optional(),
    modifiedBy: z.string().optional(),
    owner: z.string(),
    ownerId: z.string(),
    owned: z.boolean().nullable(),
    shared: z.boolean().optional(),
    managed: z.boolean(),
  })
  .strict();
export const flowsSchema = z
  .object({
    flows: z.array(flowSchema),
    quarantined: z.number().int().nonnegative(),
    flowRpAvailable: z.boolean().default(true),
  })
  .strict();
const triggerFactSchema = z
  .object({
    kind: z.enum(TRIGGER_KINDS),
    connector: z.string().optional(),
    operationId: z.string().optional(),
  })
  .strict();
export const triggerSummariesSchema = z
  .object({
    summaries: z.array(
      z
        .object({
          flowId: z.string().min(1),
          /** Null when this flow could not be read. The rest of the batch is still valid. */
          triggers: z.array(triggerFactSchema).nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export const metadataSchema = z
  .object({
    available: z.boolean(),
    solutionsAvailable: z.boolean(),
    currentUserId: z.string(),
    solutions: z.array(
      z
        .object({
          workflowId: guidSchema,
          solutionId: guidSchema,
          name: z.string(),
          uniqueName: z.string(),
          version: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict();
export const setupEmailSchema = z.object({ email: z.email() }).strict();
export const setupConfirmSchema = z.object({ tenantId: guidSchema }).strict();
export const intentSchema = z.object({ confirm: z.literal(true) }).strict();
export const successSchema = z.object({ ok: z.literal(true) }).strict();
export type Account = z.infer<typeof accountSchema>;
export type Session = z.infer<typeof sessionSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type Profile = z.infer<typeof profileSchema>;
export type Environment = z.infer<typeof environmentSchema>;
export type Flow = z.infer<typeof flowSchema>;
export type FlowMetadata = z.infer<typeof metadataSchema>;
export type TriggerFact = z.infer<typeof triggerFactSchema>;
export type TriggerSummaries = z.infer<typeof triggerSummariesSchema>;
