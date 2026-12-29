import assert from 'node:assert/strict';
import test from 'node:test';
import { flowSchema, metadataSchema } from '../../.cache/node/contracts/browsing.js';
import {
  ENVIRONMENT_SORTS,
  evaluateEnvironments,
  evaluateFlows,
  FLOW_SORTS,
} from '../../.cache/node/web/features/browsing/query.js';

const userId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const otherId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const solutionId = (number) => `cccccccc-cccc-cccc-cccc-${String(number).padStart(12, '0')}`;
const workflowId = (number) => `dddddddd-dddd-dddd-dddd-${String(number).padStart(12, '0')}`;
const query = Object.freeze({
  search: '',
  ownership: 'automatic',
  state: 'all',
  solution: 'all',
  sort: 'modified-desc',
  favoritesOnly: false,
});

function flow(number, fields = {}) {
  return flowSchema.parse({
    id: `flow-${number}`,
    name: `Flow ${number}`,
    provider: 'dataverse',
    workflowId: workflowId(number),
    flowRpId: null,
    state: 'active',
    componentState: 0,
    modifiedOn: '2026-01-02T03:04:05+09:00',
    createdOn: '2025-01-02T03:04:05+09:00',
    owner: '',
    ownerId: otherId,
    owned: false,
    managed: false,
    ...fields,
  });
}

function metadata(solutions = [], fields = {}) {
  return metadataSchema.parse({
    available: true,
    solutionsAvailable: true,
    currentUserId: userId,
    solutions,
    ...fields,
  });
}

function membership(number, solution, name = 'Finance', uniqueName = `finance_${solution}`) {
  return { workflowId: workflowId(number), solutionId: solutionId(solution), name, uniqueName };
}

function evaluate(flows, fields = {}, options = {}) {
  return evaluateFlows(
    flows,
    { ...query, ...fields },
    { locale: 'en', metadata: metadata(), isFavorite: () => false, ...options },
  );
}

const ids = (result) => result.visible.map((item) => item.id);

test('automatic ownership falls back under the current view and rebounds without rewriting intent', () => {
  const owned = flow(1, { name: 'Approval owned', owned: true, ownerId: userId });
  const shared = flow(2, { name: 'Approval shared', state: 'draft' });
  const flows = Object.freeze([Object.freeze(owned), Object.freeze(shared)]);
  const options = {
    locale: 'en',
    metadata: metadata([membership(1, 1), membership(2, 2)]),
    isFavorite: (item) => item.id === shared.id,
  };
  const initial = evaluateFlows(flows, query, options);
  assert.equal(initial.ownership, 'owned');
  assert.deepEqual(ids(initial), [owned.id]);
  assert.deepEqual(
    [
      initial.facets.state.draft,
      initial.facets.solutions.find(({ value }) => value === solutionId(2)).count,
      initial.facets.favorites,
    ],
    [1, 1, 1],
  );
  assert.equal(evaluate(flows, { state: 'draft' }, options).facets.state.all, 1);
  assert.equal(evaluate(flows, { solution: solutionId(2) }, options).facets.solutions[0].count, 1);
  for (const fields of [
    { search: 'shared' },
    { state: 'draft' },
    { solution: solutionId(2) },
    { favoritesOnly: true },
    { search: 'approval', state: 'draft', solution: solutionId(2), favoritesOnly: true },
  ]) {
    const automatic = Object.freeze({ ...query, ...fields });
    const result = evaluateFlows(flows, automatic, options);
    assert.equal(result.ownership, 'all');
    assert.equal(result.facets.ownership.owned, 0);
    assert.deepEqual(ids(result), [shared.id]);
    assert.equal(automatic.ownership, 'automatic');
    const explicit = evaluateFlows(flows, { ...automatic, ownership: 'owned' }, options);
    assert.equal(explicit.ownership, 'owned');
    assert.deepEqual(explicit.visible, []);
  }
  assert.equal(evaluateFlows(flows, query, options).ownership, 'owned');
  assert.deepEqual(ids(evaluateFlows(flows, { ...query, ownership: 'all' }, options)), [
    owned.id,
    shared.id,
  ]);
  const refreshed = [owned, { ...shared, owned: true }];
  assert.equal(evaluate(refreshed, { search: 'shared' }).ownership, 'owned');
  assert.equal(evaluate([], {}).ownership, 'all');
  assert.equal(evaluate([], { ownership: 'owned' }).ownership, 'owned');
});

test('pending identity is unknown rather than zero; only direct ownership qualifies', () => {
  const rows = [
    flow(1, { name: 'Known owned', owned: true }),
    flow(2, { name: 'Pending direct owner', owned: null, ownerId: userId.toUpperCase() }),
    flow(3, {
      name: 'Created by current user',
      owned: null,
      createdBy: userId,
      modifiedBy: userId,
    }),
    flow(4, { name: 'Known shared', ownerId: userId, owned: false }),
  ];
  const pending = { metadata: undefined };
  const initial = evaluate(rows, {}, pending);
  assert.equal(initial.ownershipKnown, false);
  assert.equal(initial.ownership, 'all');
  assert.equal(initial.facets.ownership.owned, null);
  assert.equal(initial.visible.length, 4);
  const explicit = evaluate(rows, { ownership: 'owned' }, pending);
  assert.equal(explicit.ownership, 'owned');
  assert.equal(explicit.facets.ownership.owned, null);
  assert.deepEqual(ids(explicit), ['flow-1']);
  const knownSubset = evaluate(rows, { search: 'Known' }, pending);
  assert.equal(knownSubset.ownershipKnown, true);
  assert.equal(knownSubset.ownership, 'owned');
  assert.equal(knownSubset.facets.ownership.owned, 1);
  const resolved = evaluate(rows);
  assert.equal(resolved.ownershipKnown, true);
  assert.equal(resolved.ownership, 'owned');
  assert.deepEqual(ids(resolved), ['flow-1', 'flow-2']);
  assert.deepEqual(resolved.facets.ownership, { owned: 2, all: 4 });
  assert.deepEqual(ids(evaluate(rows, { ownership: 'all' })), [
    'flow-3',
    'flow-1',
    'flow-4',
    'flow-2',
  ]);
  const missingOwner = flow(5, {
    name: 'Missing owner identity',
    ownerId: ' ',
    owned: null,
    state: 'draft',
  });
  const incomplete = [...rows, missingOwner];
  // WhoAmI alone cannot classify a row whose owner identity was not returned.
  const partial = evaluate(incomplete);
  assert.equal(partial.ownershipKnown, false);
  assert.equal(partial.ownership, 'all');
  assert.deepEqual(partial.facets.ownership, { owned: null, all: 5 });
  assert.equal(partial.facets.state.active, 2);
  assert.equal(evaluate(incomplete, { state: 'active' }).facets.state.all, 5);
  assert.ok(partial.visible.includes(missingOwner));
  const partialExplicit = evaluate(incomplete, { ownership: 'owned' });
  assert.equal(partialExplicit.ownership, 'owned');
  assert.equal(partialExplicit.facets.ownership.owned, null);
  assert.deepEqual(ids(partialExplicit), ['flow-1', 'flow-2']);
  const ownerResolved = evaluate([...rows, { ...missingOwner, ownerId: otherId }]);
  assert.equal(ownerResolved.ownershipKnown, true);
  assert.equal(ownerResolved.ownership, 'owned');
  assert.deepEqual(ownerResolved.facets.ownership, { owned: 2, all: 5 });
  assert.deepEqual(ids(ownerResolved), ['flow-1', 'flow-2']);
});

test('facets omit exactly their own dimension and preserve all stable solution identities', () => {
  const rows = [
    flow(1, { name: 'Order 10', owned: true }),
    flow(2, { name: 'Order 2', owned: true, state: 'draft' }),
    flow(3, { name: 'Order 3' }),
    flow(4, { name: 'Order 4', owned: true }),
    flow(5, { name: 'Order 5', owned: true }),
    flow(6, { name: 'Other 6', owned: true }),
    flow(7, { name: 'Order 7', owned: true, state: 'inactive' }),
    flow(8, { name: 'Order 8', owned: true, state: 'unknown' }),
  ];
  const options = {
    metadata: metadata([
      ...[1, 2, 3, 5, 6, 7].map((number) => membership(number, 1)),
      membership(1, 1),
      membership(1, 2),
      membership(4, 2),
      membership(8, 3, 'Solution 2'),
      membership(99, 4, 'Solution 10'),
    ]),
    isFavorite: (item) => item.id !== 'flow-5',
  };
  const selected = {
    search: 'order',
    ownership: 'owned',
    state: 'active',
    solution: solutionId(1),
    favoritesOnly: true,
    sort: 'name-asc',
  };
  const result = evaluate(rows, selected, options);
  assert.deepEqual(ids(result), ['flow-1']);
  assert.deepEqual(result.facets.ownership, { owned: 1, all: 2 });
  assert.deepEqual(result.facets.state, { all: 3, active: 1, draft: 1, inactive: 1, unknown: 0 });
  assert.deepEqual(
    result.facets.solutions.map(({ value, name, uniqueName, count }) => [
      value,
      name,
      uniqueName,
      count,
    ]),
    [
      ['all', '', '', 2],
      [solutionId(1), 'Finance', 'finance_1', 1],
      [solutionId(2), 'Finance', 'finance_2', 2],
      [solutionId(3), 'Solution 2', 'finance_3', 0],
      [solutionId(4), 'Solution 10', 'finance_4', 0],
    ],
  );
  assert.equal(result.facets.favorites, 1);
  const allFavorites = evaluate(rows, { ...selected, favoritesOnly: false }, options);
  assert.deepEqual(ids(allFavorites), ['flow-5', 'flow-1']);
  assert.equal(allFavorites.facets.favorites, 1);
  assert.deepEqual(ids(evaluate(rows, { ...selected, solution: 'all' }, options)), [
    'flow-4',
    'flow-1',
  ]);
  assert.deepEqual(ids(evaluate(rows, { ...selected, solution: solutionId(2) }, options)), [
    'flow-4',
    'flow-1',
  ]);
});

test('search composes recovered people and solution metadata with filters and source state', () => {
  const rows = [
    flow(1, {
      name: 'Approval',
      description: 'Route invoices',
      uniqueName: 'custom_invoice_router',
      stateLabel: 'Unpublished',
      statusLabel: 'Awaiting release',
      componentStateLabel: 'Unmanaged layer',
      owner: 'Owner Person',
      createdBy: '作成者',
      modifiedBy: 'ผู้แก้ไข',
      owned: true,
      state: 'draft',
    }),
    flow(2, { name: 'Unrelated', owned: true }),
  ];
  const options = {
    metadata: metadata([{ ...membership(1, 1, 'Finance', 'approval_solution'), version: '3.7.4' }]),
    isFavorite: (item) => item.id === 'flow-1',
  };
  for (const search of [
    'approval',
    ' owner person ',
    '作成者',
    'ผู้แก้ไข',
    'FINANCE',
    'approval_solution',
    '3.7.4',
    'route invoices',
    'custom_invoice_router',
    'draft',
    'unpublished',
    'awaiting release',
    'unmanaged layer',
  ]) {
    const result = evaluate(rows, { search, state: 'draft', favoritesOnly: true }, options);
    assert.deepEqual(ids(result), ['flow-1']);
    assert.equal(result.facets.state.draft, 1);
    assert.equal(result.facets.favorites, 1);
  }
  assert.deepEqual(ids(evaluate(rows, { state: 'active' }, options)), ['flow-2']);
  assert.deepEqual(ids(evaluate(rows, { search: 'Activated' }, options)), ['flow-2']);
  assert.deepEqual(ids(evaluate(rows, { search: '下書き' }, { ...options, locale: 'ja' })), [
    'flow-1',
  ]);
  assert.deepEqual(ids(evaluate(rows, { search: 'แบบร่าง' }, { ...options, locale: 'th' })), [
    'flow-1',
  ]);
});

test('search matches the text a user sees across width and composition forms', () => {
  for (const [name, search] of [
    ['2026年度 経費申請', '２０２６'],
    ['2026年度 経費申請', '経費申請　'],
    ['経費 申請', '経費　申請'],
    ['ﾌﾛｰ承認', 'フロー'],
    ['คำขอ', 'คำขอ'.normalize('NFKD')],
  ]) {
    assert.deepEqual(ids(evaluate([flow(1, { name }), flow(2)], { search }, { locale: 'ja' })), [
      'flow-1',
    ]);
    const environment = { id: 'x', name, type: 'Production', url: 'https://x.crm7.dynamics.com' };
    const filters = { search, type: '', region: '', favoritesOnly: false };
    assert.equal(evaluateEnvironments([environment], filters, 'ja', new Set()).visible.length, 1);
  }
});

test('environment rows and facets use localized labels while saved raw aliases still match', () => {
  const rows = [
    {
      id: 'one',
      name: 'One',
      url: 'https://one.test',
      type: 'MicrosoftTeamsPowerActions',
      geo: 'NAM',
    },
    {
      id: 'two',
      name: 'Two',
      url: 'https://two.test',
      type: 'Dataverse for Teams',
      geo: 'northamerica',
    },
    {
      id: 'three',
      name: 'Three',
      url: 'https://three.test',
      type: 'FutureType',
      geo: 'FutureRegion',
    },
    { id: 'four', name: 'Four', url: 'https://four.test', type: '' },
  ];
  const saved = Object.freeze({
    type: 'type:MicrosoftTeamsPowerActions',
    region: 'region:NAM',
    search: '',
    favoritesOnly: false,
  });
  const result = evaluateEnvironments(rows, saved, 'ja', new Set());
  assert.deepEqual(ids(result), ['one', 'two']);
  assert.deepEqual([result.type, result.region], ['type:Teams', 'region:NorthAmerica']);
  assert.deepEqual(
    result.types.find((option) => option.value === result.type),
    {
      value: 'type:Teams',
      label: 'Teams',
      count: 2,
    },
  );
  assert.deepEqual(
    result.regions.find((option) => option.value === result.region),
    {
      value: 'region:NorthAmerica',
      label: '北米',
      count: 2,
    },
  );
  assert.equal(result.presentation.get('one').region.label, '北米');
  assert.equal(saved.region, 'region:NAM');
  assert.equal(saved.type, 'type:MicrosoftTeamsPowerActions');

  for (const [locale, search] of [
    ['ja', '北米'],
    ['th', 'อเมริกาเหนือ'],
    ['en', 'North America'],
    ['en', 'Microsoft Dataverse for Teams'],
  ]) {
    assert.deepEqual(ids(evaluateEnvironments(rows, { ...saved, search }, locale, new Set())), [
      'one',
      'two',
    ]);
  }
  const all = { ...saved, type: '', region: '' };
  assert.deepEqual(ids(evaluateEnvironments(rows, all, 'en', new Set())), [
    'four',
    'one',
    'three',
    'two',
  ]);
  assert.deepEqual(
    ids(evaluateEnvironments(rows, { ...all, search: 'Future Region' }, 'en', new Set())),
    ['three'],
  );
  assert.deepEqual(ids(evaluateEnvironments(rows, { ...all, type: 'type:' }, 'en', new Set())), [
    'four',
  ]);
  assert.deepEqual(
    ids(evaluateEnvironments(rows, { ...all, type: 'type:FutureType' }, 'en', new Set())),
    ['three'],
  );
});

test('environment sorts are natural, deterministic, non-mutating and keep missing dates last', () => {
  assert.deepEqual(ENVIRONMENT_SORTS, ['name-asc', 'name-desc', 'created-desc', 'created-asc']);
  const rows = Object.freeze([
    Object.freeze({
      id: 'c',
      name: 'Env 10',
      type: '',
      url: 'https://c.test',
      createdDateTime: '2025-01-01T00:00:00Z',
    }),
    Object.freeze({
      id: 'b',
      name: 'Env 2',
      type: '',
      url: 'https://b.test',
      createdDateTime: '2024-01-01T00:00:00Z',
    }),
    Object.freeze({
      id: 'a',
      name: 'Env 2',
      type: '',
      url: 'https://a.test',
      createdDateTime: '2024-01-01T00:00:00Z',
    }),
    Object.freeze({
      id: 'd',
      name: 'Env 1',
      type: '',
      url: 'https://d.test',
      createdDateTime: 'invalid',
    }),
    Object.freeze({ id: 'e', name: 'Env 3', type: '', url: 'https://e.test' }),
  ]);
  const query = { search: '', type: '', region: '', favoritesOnly: false };
  const sorted = (sort) => ids(evaluateEnvironments(rows, { ...query, sort }, 'en', new Set()));
  assert.deepEqual(ids(evaluateEnvironments(rows, query, 'en', new Set())), [
    'd',
    'a',
    'b',
    'e',
    'c',
  ]);
  assert.deepEqual(sorted('name-asc'), ['d', 'a', 'b', 'e', 'c']);
  assert.deepEqual(sorted('name-desc'), ['c', 'e', 'a', 'b', 'd']);
  assert.deepEqual(sorted('created-desc'), ['c', 'a', 'b', 'd', 'e']);
  assert.deepEqual(sorted('created-asc'), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(
    rows.map((row) => row.id),
    ['c', 'b', 'a', 'd', 'e'],
  );
});

test('unavailable solution data temporarily means All without discarding the selected ID', () => {
  const rows = [
    flow(1),
    flow(2, { provider: 'flowrp', workflowId: null, flowRpId: workflowId(2) }),
  ];
  const saved = Object.freeze({ ...query, ownership: 'all', solution: solutionId(1) });
  const options = { locale: 'en', isFavorite: () => false };
  for (const unavailable of [undefined, metadata([], { solutionsAvailable: false })]) {
    const result = evaluateFlows(rows, saved, { ...options, metadata: unavailable });
    assert.equal(result.solutionApplied, false);
    assert.deepEqual(ids(result), ['flow-1', 'flow-2']);
    assert.deepEqual(result.facets.solutions, [
      { value: 'all', name: '', uniqueName: '', count: 2 },
    ]);
  }
  const available = metadata([
    membership(1, 1),
    // A Flow RP ID is not a workflow ID and must never be used for this join.
    membership(2, 1),
  ]);
  const resolved = evaluateFlows(rows, saved, { ...options, metadata: available });
  assert.equal(resolved.solutionApplied, true);
  assert.deepEqual(ids(resolved), ['flow-1']);
  assert.equal(saved.solution, solutionId(1));
  assert.equal(evaluate(rows, {}, { metadata: available }).solutionApplied, false);
  assert.deepEqual(
    evaluate(rows, { solution: solutionId(9) }, { metadata: available }).visible,
    [],
  );
});

test('canonical sorts are natural and deterministic, leave missing dates last, and never mutate input', () => {
  assert.deepEqual(FLOW_SORTS, [
    'modified-desc',
    'modified-asc',
    'name-asc',
    'name-desc',
    'created-desc',
  ]);
  const rows = [
    flow(10, {
      name: 'Flow 10',
      modifiedOn: '2026-01-01T00:00:00Z',
      createdOn: '2025-01-01T00:00:00Z',
    }),
    flow(2, {
      name: 'Flow 2',
      modifiedOn: '2026-02-01T09:00:00+09:00',
      createdOn: '2025-02-01T00:00:00Z',
    }),
    flow(3, {
      name: 'Flow 2',
      modifiedOn: '2026-02-01T00:00:00Z',
      createdOn: '2025-02-01T00:00:00Z',
    }),
    flow(1, { name: 'Flow 1', modifiedOn: '', createdOn: 'not-a-date' }),
    flow(4, { name: 'Flow 2', modifiedOn: 'not-a-date' }),
  ];
  delete rows[4].createdOn;
  for (const row of rows) Object.freeze(row);
  Object.freeze(rows);
  const original = structuredClone(rows);
  const expected = {
    'modified-desc': ['flow-2', 'flow-3', 'flow-10', 'flow-1', 'flow-4'],
    'modified-asc': ['flow-10', 'flow-2', 'flow-3', 'flow-1', 'flow-4'],
    'name-asc': ['flow-1', 'flow-2', 'flow-3', 'flow-4', 'flow-10'],
    'name-desc': ['flow-10', 'flow-2', 'flow-3', 'flow-4', 'flow-1'],
    'created-desc': ['flow-2', 'flow-3', 'flow-10', 'flow-1', 'flow-4'],
  };
  for (const sort of FLOW_SORTS) {
    const result = evaluate(rows, { ownership: 'all', sort });
    assert.deepEqual(ids(result), expected[sort]);
    assert.notEqual(result.visible, rows);
    assert.ok(result.visible.every((row) => rows.includes(row)));
  }
  assert.deepEqual(rows, original);
  const localized = [flow(1, { name: 'Äventyr 2' }), flow(2, { name: 'Zulu 10' })];
  assert.deepEqual(ids(evaluate(localized, { sort: 'name-asc' }, { locale: 'en' })), [
    'flow-1',
    'flow-2',
  ]);
  assert.deepEqual(ids(evaluate(localized, { sort: 'name-asc' }, { locale: 'sv' })), [
    'flow-2',
    'flow-1',
  ]);
});
