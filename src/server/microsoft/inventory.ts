import { z } from 'zod';
import {
  type Environment,
  type Flow,
  type FlowMetadata,
  guidSchema,
} from '../../contracts/browsing.js';
import type { SessionService } from '../auth/session.js';
import { AppError } from '../errors.js';
import {
  type FlowRpRow,
  flowRpEnvironmentCandidates,
  flowRpState,
  isFlowRpForbidden,
  isSharedFlowRp,
  isSolutionLinked,
  listFlowRp,
} from './flow-rp.js';
import type { Reader } from './reads.js';

const optionalText = z.string().nullish();
const creatorPrincipal = z.object({
  id: z
    .string()
    .trim()
    .regex(/^[a-z0-9._@+-]+$/i),
  type: z.string().trim(),
});
const environmentRow = z.object({
  createdBy: z.unknown().optional(),
  id: z.string().min(1),
  tenantId: optionalText,
  displayName: optionalText,
  domainName: optionalText,
  url: optionalText,
  type: optionalText,
  geo: optionalText,
  azureRegion: optionalText,
  createdDateTime: optionalText,
});
const workflowRow = z.object({
  workflowid: guidSchema,
  workflowidunique: guidSchema.nullish(),
  name: optionalText,
  description: optionalText,
  uniquename: optionalText,
  'statecode@OData.Community.Display.V1.FormattedValue': optionalText,
  'statuscode@OData.Community.Display.V1.FormattedValue': optionalText,
  'componentstate@OData.Community.Display.V1.FormattedValue': optionalText,
  statecode: z.number().int().nullish(),
  componentstate: z.number().int().nullish(),
  modifiedon: optionalText,
  createdon: optionalText,
  _ownerid_value: optionalText,
  ismanaged: z.boolean().optional(),
  '_ownerid_value@OData.Community.Display.V1.FormattedValue': optionalText,
  '_createdby_value@OData.Community.Display.V1.FormattedValue': optionalText,
  '_modifiedby_value@OData.Community.Display.V1.FormattedValue': optionalText,
});
type WorkflowRow = z.infer<typeof workflowRow>;

function workflowsUrl(origin: string, fields: string) {
  const url = new URL(`${origin}/api/data/v9.2/workflows`);
  url.searchParams.set('$filter', 'category eq 5 and type eq 1');
  url.searchParams.set('$select', fields);
  return url.href;
}

function flowRpOwned(userType: string | null | undefined): boolean | null {
  const role = userType?.trim().toLowerCase();
  if (role === 'owner') return true;
  if (
    ['sharedwithme', 'shared with me', 'shared', 'team', 'other', 'otheraccessible'].includes(
      role ?? '',
    )
  )
    return false;
  return null;
}

export function dataverseFlowState(statecode: number | null | undefined): Flow['state'] {
  switch (statecode) {
    case 0:
      return 'draft';
    case 1:
      return 'active';
    case 2:
      return 'inactive';
    default:
      return 'unknown';
  }
}

export function reconcile(workflows: WorkflowRow[], powerAutomate: FlowRpRow[]) {
  const flows: Flow[] = workflows.map((row) => ({
    id: row.workflowid,
    workflowId: row.workflowid,
    flowRpId: null,
    provider: 'dataverse',
    name: row.name ?? '',
    description: row.description || undefined,
    uniqueName: row.uniquename || undefined,
    stateLabel: row['statecode@OData.Community.Display.V1.FormattedValue'] || undefined,
    statusLabel: row['statuscode@OData.Community.Display.V1.FormattedValue'] || undefined,
    componentStateLabel:
      row['componentstate@OData.Community.Display.V1.FormattedValue'] || undefined,
    state: dataverseFlowState(row.statecode),
    componentState: row.componentstate ?? null,
    modifiedOn: row.modifiedon ?? '',
    createdOn: row.createdon || undefined,
    // Lookup identifiers are not display names. Missing annotations remain absent.
    createdBy: row['_createdby_value@OData.Community.Display.V1.FormattedValue'] || undefined,
    modifiedBy: row['_modifiedby_value@OData.Community.Display.V1.FormattedValue'] || undefined,
    owner: row['_ownerid_value@OData.Community.Display.V1.FormattedValue'] ?? '',
    ownerId: row._ownerid_value ?? '',
    owned: null,
    managed: row.ismanaged ?? false,
  }));
  const index = new Map(workflows.map((row, i) => [row.workflowid, i]));
  if (index.size !== workflows.length)
    throw new AppError('INVENTORY_INVALID', 502, { source: 'inventory', reason: 'duplicate-id' });
  let quarantined = 0;
  const links = new Map<string, number>();
  for (const row of powerAutomate) {
    const relation = row.properties.workflowEntityId;
    if (relation) links.set(relation, (links.get(relation) ?? 0) + 1);
  }
  for (const row of powerAutomate) {
    const relation = row.properties.workflowEntityId;
    const match = relation ? index.get(relation) : undefined;
    if (match !== undefined) {
      const workflow = workflows[match];
      if (
        !workflow ||
        links.get(relation as string) !== 1 ||
        (workflow.workflowidunique &&
          row.properties.workflowUniqueId &&
          workflow.workflowidunique !== row.properties.workflowUniqueId)
      ) {
        quarantined += 1;
        continue;
      }
      const flow = flows[match];
      if (flow) flow.flowRpId = row.name;
    } else if (isSolutionLinked(row.properties)) {
      quarantined += 1;
    } else {
      flows.push({
        id: `flowrp~${row.name}`,
        workflowId: null,
        flowRpId: row.name,
        provider: 'flowrp',
        name: row.properties.displayName,
        state: flowRpState(row.properties.state),
        stateLabel: row.properties.state || undefined,
        componentState: null,
        modifiedOn: row.properties.lastModifiedTime ?? '',
        createdOn: row.properties.createdTime || undefined,
        owner: '',
        ownerId: '',
        owned: flowRpOwned(row.properties.userType),
        ...(isSharedFlowRp(row.properties, row.fromSharedList) ? { shared: true } : {}),
        managed: false,
      });
    }
  }
  return { flows, quarantined };
}

export function createInventory(session: SessionService, reader: Reader) {
  const emptyRegistration = () => ({
    owner: '',
    environments: new Map<string, Environment>(),
    creatorIds: new Map<string, string>(),
    environmentTenantIds: new Map<string, string>(),
    flowRpEnvironmentIds: new Map<string, string>(),
  });
  let registered = emptyRegistration();
  let generation = 0;
  async function environments(expectedAccount: string) {
    const epoch = ++generation;
    const result = await session.withSession(async (context) => {
      if (context.owner !== expectedAccount) throw new AppError('SESSION_CHANGED', 409);
      const raw = await reader.collection(
        'https://api.powerplatform.com/environmentmanagement/environments?api-version=2024-10-01',
        context,
        'https://api.powerplatform.com',
      );
      const parsed = z.array(environmentRow).safeParse(raw);
      if (!parsed.success)
        throw new AppError('INVENTORY_INVALID', 502, {
          source: 'inventory',
          reason: 'invalid-schema',
          path: parsed.error.issues[0]?.path ?? [],
        });
      const items: Environment[] = [];
      const seen = new Set<string>();
      const creatorIds = new Map<string, string>();
      const environmentTenantIds = new Map<string, string>();
      let excluded = 0;
      for (const row of parsed.data) {
        let url: URL;
        try {
          url = new URL(row.url ?? '');
        } catch {
          excluded += 1;
          continue;
        }
        if (
          url.protocol !== 'https:' ||
          url.username ||
          url.password ||
          url.port ||
          url.pathname !== '/' ||
          url.search ||
          url.hash
        ) {
          excluded += 1;
          continue;
        }
        if (seen.has(row.id))
          throw new AppError('INVENTORY_INVALID', 502, {
            source: 'inventory',
            reason: 'duplicate-id',
          });
        seen.add(row.id);
        items.push({
          id: row.id,
          name: row.displayName || row.domainName || row.id,
          url: url.origin,
          type: row.type ?? '',
          geo: row.geo || undefined,
          azureRegion: row.azureRegion || undefined,
          createdDateTime: row.createdDateTime || undefined,
        });
        const principal = creatorPrincipal.safeParse(row.createdBy);
        if (principal.success && principal.data.type.toLowerCase() === 'user') {
          const id = principal.data.id.toLowerCase();
          if (id !== '.' && id !== '..') creatorIds.set(row.id, id);
        }
        const environmentTenantId = row.tenantId?.trim();
        if (environmentTenantId) environmentTenantIds.set(row.id, environmentTenantId);
      }
      return {
        owner: context.owner,
        environments: items,
        creatorIds,
        environmentTenantIds,
        excluded,
      };
    });
    if (epoch !== generation) throw new AppError('SESSION_CHANGED', 409);
    registered = {
      owner: result.owner,
      creatorIds: result.creatorIds,
      environmentTenantIds: result.environmentTenantIds,
      // Opening another tab reads the environments again. What a flow list
      // taught about this account still holds.
      flowRpEnvironmentIds:
        registered.owner === result.owner ? registered.flowRpEnvironmentIds : new Map(),
      environments: new Map(result.environments.map((item) => [item.id, item])),
    };
    return { environments: result.environments, excluded: result.excluded };
  }
  async function profile(expectedAccount: string) {
    return session.withSession(async (context) => {
      if (context.owner !== expectedAccount) throw new AppError('SESSION_CHANGED', 409);
      return reader.identity.profile(context);
    });
  }
  async function creators(expectedAccount: string) {
    const names = await session.withSession(async (context) => {
      if (context.owner !== expectedAccount) throw new AppError('SESSION_CHANGED', 409);
      const registration = registered;
      if (registration.owner !== context.owner) return [];
      const ids = [...new Set(registration.creatorIds.values())];
      const resolved = await reader.identity.creatorNames(ids, context);
      if (registered !== registration) throw new AppError('SESSION_CHANGED', 409);
      return [...registration.creatorIds].flatMap(([id, principal]) => {
        const name = resolved.get(principal);
        return name ? [{ id, name }] : [];
      });
    });
    return { creators: names };
  }
  async function flows(environmentId: string, expectedAccount: string) {
    return session.withSession(async (context) => {
      if (context.owner !== expectedAccount) throw new AppError('SESSION_CHANGED', 409);
      const registration = registered;
      const environment = registration.environments.get(environmentId);
      if (registration.owner !== context.owner || !environment)
        throw new AppError('ENVIRONMENT_UNKNOWN');
      const resolveFlowRp = async () => {
        const known = registration.flowRpEnvironmentIds.get(environment.id);
        const guesses = flowRpEnvironmentCandidates({
          id: environment.id,
          type: environment.type,
          tenantId: registration.environmentTenantIds.get(environment.id),
        });
        const candidates = [...new Set(known ? [known, ...guesses] : guesses)];
        for (const candidate of candidates) {
          try {
            const rows = await listFlowRp(reader, context, candidate);
            if (candidates.length > 1)
              registration.flowRpEnvironmentIds.set(environment.id, candidate);
            return rows;
          } catch (error: unknown) {
            if (!isFlowRpForbidden(error)) throw error;
          }
        }
        return null;
      };
      const [raw, rp] = await Promise.all([
        reader.collection(
          workflowsUrl(
            environment.url,
            'workflowid,workflowidunique,name,description,uniquename,statecode,statuscode,componentstate,modifiedon,createdon,_ownerid_value,_createdby_value,_modifiedby_value,ismanaged',
          ),
          context,
          environment.url,
        ),
        resolveFlowRp(),
      ]);
      const parsed = z.array(workflowRow).safeParse(raw);
      if (!parsed.success)
        throw new AppError('INVENTORY_INVALID', 502, {
          source: 'inventory',
          reason: 'invalid-schema',
          path: parsed.error.issues[0]?.path ?? [],
        });
      return { ...reconcile(parsed.data, rp ?? []), flowRpAvailable: rp !== null };
    });
  }
  async function metadata(environmentId: string, expectedAccount: string): Promise<FlowMetadata> {
    return session.withSession(async (context) => {
      if (context.owner !== expectedAccount) throw new AppError('SESSION_CHANGED', 409);
      const environment = registered.environments.get(environmentId);
      if (registered.owner !== context.owner || !environment)
        throw new AppError('ENVIRONMENT_UNKNOWN');
      const origin = environment.url;
      try {
        await context.token(origin);
      } catch (error) {
        if (error instanceof AppError && error.code === 'SESSION_CHANGED') throw error;
        return { available: false, solutionsAvailable: false, solutions: [], currentUserId: '' };
      }
      const signal = AbortSignal.timeout(15000);
      const [solutions, identity] = await Promise.allSettled([
        (async () => {
          const [rawLinks, rawSolutions] = await Promise.all([
            reader.collection(
              workflowsUrl(origin, 'workflowid,solutionid'),
              context,
              origin,
              '@odata.nextLink',
              signal,
            ),
            reader.collection(
              `${origin}/api/data/v9.2/solutions?$select=solutionid,friendlyname,uniquename,version`,
              context,
              origin,
              '@odata.nextLink',
              signal,
            ),
          ]);
          const links = z
            .array(z.object({ workflowid: guidSchema, solutionid: guidSchema.nullish() }))
            .parse(rawLinks);
          const names = new Map(
            z
              .array(
                z.object({
                  solutionid: guidSchema,
                  friendlyname: z.string(),
                  uniquename: optionalText,
                  version: optionalText,
                }),
              )
              .parse(rawSolutions)
              .map((row) => [
                row.solutionid,
                {
                  name: row.friendlyname,
                  uniqueName: row.uniquename ?? '',
                  ...(row.version ? { version: row.version } : {}),
                },
              ]),
          );
          return links.flatMap((row) => {
            const solution = row.solutionid ? names.get(row.solutionid) : undefined;
            return row.solutionid && solution
              ? [{ workflowId: row.workflowid, solutionId: row.solutionid, ...solution }]
              : [];
          });
        })(),
        reader
          .json(`${origin}/api/data/v9.2/WhoAmI`, context, origin, signal)
          .then((raw) => z.object({ UserId: guidSchema }).parse(raw).UserId),
      ]);
      for (const result of [solutions, identity]) {
        if (
          result.status === 'rejected' &&
          result.reason instanceof AppError &&
          result.reason.code === 'SESSION_CHANGED'
        )
          throw result.reason;
      }
      return {
        available: solutions.status === 'fulfilled' && identity.status === 'fulfilled',
        solutionsAvailable: solutions.status === 'fulfilled',
        solutions: solutions.status === 'fulfilled' ? solutions.value : [],
        currentUserId: identity.status === 'fulfilled' ? identity.value : '',
      };
    });
  }
  return {
    environments,
    profile,
    creators,
    flows,
    metadata,
    environment: (id: string, owner: string) => {
      const item = registered.environments.get(id);
      if (!item || owner !== registered.owner) throw new AppError('ENVIRONMENT_UNKNOWN');
      return item;
    },
    flowRpEnvironmentId: (id: string, owner: string) => {
      const item = registered.environments.get(id);
      if (!item || owner !== registered.owner) throw new AppError('ENVIRONMENT_UNKNOWN');
      return (
        registered.flowRpEnvironmentIds.get(id) ??
        flowRpEnvironmentCandidates({
          id: item.id,
          type: item.type,
          tenantId: registered.environmentTenantIds.get(id),
        })[0] ??
        item.id
      );
    },
    clear: () => {
      generation += 1;
      registered = emptyRegistration();
    },
  };
}
