import type { Environment, Flow, FlowMetadata } from '../../../contracts/browsing.js';
import {
  environmentPresentation,
  environmentRegion,
  environmentType,
  flowStatePresentation,
} from './presentation.js';

// Full-width, half-width and decomposed forms look the same to the user.
const searchable = (text: string, locale: string) =>
  text.normalize('NFKC').toLocaleLowerCase(locale);

export const ENVIRONMENT_SORTS = ['name-asc', 'name-desc', 'created-desc', 'created-asc'] as const;
export type EnvironmentSort = (typeof ENVIRONMENT_SORTS)[number];

export function evaluateEnvironments(
  environments: readonly Environment[],
  query: {
    search: string;
    type: string;
    region: string;
    favoritesOnly: boolean;
    sort?: EnvironmentSort;
  },
  locale: string,
  favorites: ReadonlySet<string>,
) {
  const search = searchable(query.search, locale).trim();
  type Option = { value: string; label: string; count: number };
  const types = new Map<string, Option>();
  const regions = new Map<string, Option>();
  // Normalize previously saved raw values for matching while leaving the URL intact.
  const selectedType = query.type
    ? environmentType(query.type.slice('type:'.length), locale)
    : null;
  const selectedRegion = query.region
    ? environmentRegion(query.region.slice('region:'.length), locale)
    : null;
  const visible: Environment[] = [];
  const presentation = new Map<string, ReturnType<typeof environmentPresentation>>();
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  function countOption(
    options: Map<string, Option>,
    option: Pick<Option, 'value' | 'label'>,
    count: number,
  ) {
    const existing = options.get(option.value);
    if (existing) existing.count += count;
    else options.set(option.value, { value: option.value, label: option.label, count });
  }
  function facets(values: Map<string, Option>, selected: Pick<Option, 'value' | 'label'> | null) {
    if (selected) countOption(values, selected, 0);
    const options = [...values.values()].sort(
      (a, b) => Number(!a.label) - Number(!b.label) || collator.compare(a.label, b.label),
    );
    return [
      { value: '', label: '', count: options.reduce((sum, option) => sum + option.count, 0) },
      ...options,
    ];
  }
  for (const item of environments) {
    const display = environmentPresentation(item, locale);
    const { type, region } = display;
    const matchesType = !selectedType || selectedType.value === type.value;
    const matchesRegion = !selectedRegion || selectedRegion.value === region.value;
    const matchesSearch = !search || searchable(display.searchText, locale).includes(search);
    const included = matchesSearch && (!query.favoritesOnly || favorites.has(item.id));
    countOption(types, type, Number(included && matchesRegion));
    countOption(regions, region, Number(included && matchesType));
    if (included && matchesType && matchesRegion) {
      visible.push(item);
      presentation.set(item.id, display);
    }
  }
  const sort = query.sort ?? 'name-asc';
  visible.sort((a, b) => {
    const name = collator.compare(a.name, b.name);
    const comparison =
      sort === 'name-asc'
        ? name
        : sort === 'name-desc'
          ? -name
          : compareDate(
              Date.parse(a.createdDateTime ?? ''),
              Date.parse(b.createdDateTime ?? ''),
              sort === 'created-asc' ? 1 : -1,
            ) || name;
    return comparison || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  return {
    visible,
    presentation,
    type: selectedType?.value ?? '',
    region: selectedRegion?.value ?? '',
    types: facets(types, selectedType),
    regions: facets(regions, selectedRegion),
  };
}

export const FLOW_SORTS = [
  'modified-desc',
  'modified-asc',
  'name-asc',
  'name-desc',
  'created-desc',
] as const;
export type FlowSort = (typeof FLOW_SORTS)[number];
export interface FlowQuery {
  search: string;
  ownership: 'automatic' | 'owned' | 'all';
  state: 'all' | Flow['state'];
  solution: string;
  sort: FlowSort;
  favoritesOnly: boolean;
}
export interface FlowQueryResult {
  visible: Flow[];
  ownership: 'owned' | 'all';
  ownershipKnown: boolean;
  solutionApplied: boolean;
  facets: {
    ownership: { owned: number | null; all: number };
    state: Record<'all' | Flow['state'], number>;
    // The first entry is All; its label belongs to the UI's locale catalog.
    solutions: { value: string; name: string; uniqueName: string; count: number }[];
    favorites: number;
  };
}

function identity(value: string) {
  return value.trim().toLowerCase();
}

function compareDate(a: number, b: number, direction: 1 | -1) {
  // Missing dates stay last in either direction, including name-sort ties.
  if (!Number.isFinite(a)) return Number.isFinite(b) ? 1 : 0;
  if (!Number.isFinite(b)) return -1;
  return (a - b) * direction;
}

export function evaluateFlows(
  flows: readonly Flow[],
  query: FlowQuery,
  {
    locale,
    metadata,
    isFavorite,
  }: {
    locale: string;
    metadata: FlowMetadata | undefined;
    isFavorite: (flow: Flow) => boolean;
  },
): FlowQueryResult {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const solutions = new Map<string, Omit<FlowMetadata['solutions'][number], 'workflowId'>>();
  const memberships = new Map<string, Set<string>>();
  for (const solution of metadata?.solutions ?? []) {
    const value = identity(solution.solutionId);
    if (!solutions.has(value)) solutions.set(value, solution);
    const workflow = identity(solution.workflowId);
    const members = memberships.get(workflow) ?? new Set<string>();
    members.add(value);
    memberships.set(workflow, members);
  }
  const userId = identity(metadata?.currentUserId ?? '');
  const search = searchable(query.search, locale).trim();
  const selectedSolution = identity(query.solution);
  const solutionApplied = selectedSolution !== 'all' && metadata?.solutionsAvailable === true;
  function matchesSearch(flow: Flow, memberOf: ReadonlySet<string>) {
    if (!search) return true;
    const solutionText = [...memberOf].flatMap((value) => {
      const solution = solutions.get(value);
      return solution ? [solution.name, solution.uniqueName, solution.version] : [];
    });
    const state = flowStatePresentation(flow, locale);
    return searchable(
      [
        flow.name,
        flow.description,
        flow.uniqueName,
        flow.owner,
        flow.createdBy,
        flow.modifiedBy,
        flow.state,
        flow.stateLabel,
        flow.statusLabel,
        flow.componentStateLabel,
        state.label,
        state.english,
        flow.state === 'active' && flow.provider === 'dataverse' ? 'Activated' : '',
        ...solutionText,
      ]
        .filter(Boolean)
        .join(' '),
      locale,
    ).includes(search);
  }
  // Each option can change which owners are present, including when a filter is cleared.
  const tally = () => ({ total: 0, owned: 0, unknown: false });
  type Tally = ReturnType<typeof tally>;
  function add(counts: Tally, owned: boolean | null) {
    counts.total++;
    if (owned === true) counts.owned++;
    if (owned === null) counts.unknown = true;
  }
  function resolveOwnership(counts: Tally) {
    if (query.ownership !== 'automatic') return query.ownership;
    return !counts.unknown && counts.owned > 0 ? 'owned' : 'all';
  }
  function projectedCount(counts: Tally) {
    return resolveOwnership(counts) === 'owned' ? counts.owned : counts.total;
  }

  const current = tally();
  const states = {
    all: tally(),
    draft: tally(),
    active: tally(),
    inactive: tally(),
    unknown: tally(),
  };
  const allSolutions = tally();
  const solutionCounts = new Map<string, Tally>();
  const favorites = tally();
  const candidates: { flow: Flow; index: number; owned: boolean | null; date: number }[] = [];
  for (const [index, flow] of flows.entries()) {
    const memberOf = memberships.get(identity(flow.workflowId ?? '')) ?? new Set<string>();
    if (!matchesSearch(flow, memberOf)) continue;
    const ownerId = identity(flow.ownerId);
    const owned = flow.owned ?? (userId && ownerId ? ownerId === userId : null);
    const favorite = isFavorite(flow);
    const matchesFavorites = !query.favoritesOnly || favorite;
    const matchesState = query.state === 'all' || flow.state === query.state;
    const matchesSolution = !solutionApplied || memberOf.has(selectedSolution);

    if (matchesSolution && matchesFavorites) {
      add(states.all, owned);
      add(states[flow.state], owned);
    }
    if (matchesState && matchesFavorites) {
      add(allSolutions, owned);
      for (const value of memberOf) {
        const counts = solutionCounts.get(value) ?? tally();
        add(counts, owned);
        solutionCounts.set(value, counts);
      }
    }
    if (!matchesState || !matchesSolution) continue;
    if (favorite) add(favorites, owned);
    if (!matchesFavorites) continue;
    add(current, owned);
    candidates.push({
      flow,
      index,
      owned,
      date: Date.parse((query.sort === 'created-desc' ? flow.createdOn : flow.modifiedOn) ?? ''),
    });
  }
  const ownership = resolveOwnership(current);
  const visible = candidates
    .filter((row) => ownership === 'all' || row.owned === true)
    .sort((left, right) => {
      const a = left.flow;
      const b = right.flow;
      let comparison: number;
      switch (query.sort) {
        case 'name-asc':
        case 'name-desc':
          comparison =
            collator.compare(a.name, b.name) * (query.sort === 'name-asc' ? 1 : -1) ||
            compareDate(left.date, right.date, -1);
          break;
        case 'created-desc':
          comparison = compareDate(left.date, right.date, -1) || collator.compare(a.name, b.name);
          break;
        default:
          comparison =
            compareDate(left.date, right.date, query.sort === 'modified-asc' ? 1 : -1) ||
            collator.compare(a.name, b.name);
      }
      return comparison || left.index - right.index;
    })
    .map((row) => row.flow);
  const solutionFacets = [...solutions.values()]
    .map(({ solutionId, name, uniqueName }) => {
      const value = identity(solutionId);
      return {
        value,
        name,
        uniqueName,
        count: projectedCount(solutionCounts.get(value) ?? tally()),
      };
    })
    .sort(
      (a, b) =>
        collator.compare(a.name || a.uniqueName || a.value, b.name || b.uniqueName || b.value) ||
        collator.compare(a.uniqueName, b.uniqueName) ||
        collator.compare(a.value, b.value),
    );
  return {
    visible,
    ownership,
    ownershipKnown: !current.unknown,
    solutionApplied,
    facets: {
      ownership: { owned: current.unknown ? null : current.owned, all: current.total },
      state: {
        all: projectedCount(states.all),
        draft: projectedCount(states.draft),
        active: projectedCount(states.active),
        inactive: projectedCount(states.inactive),
        unknown: projectedCount(states.unknown),
      },
      solutions: [
        { value: 'all', name: '', uniqueName: '', count: projectedCount(allSolutions) },
        ...solutionFacets,
      ],
      favorites: projectedCount(favorites),
    },
  };
}
