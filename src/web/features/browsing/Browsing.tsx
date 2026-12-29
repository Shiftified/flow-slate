import { Button } from '@fluentui/react-components';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ComponentProps, ReactNode } from 'react';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom';
import type { Account, Flow } from '../../../contracts/browsing.js';
import { api } from '../../api/client.js';
import { Icon } from '../../Icons.js';
import { environmentFlowsUrl, flowPortalUrl } from '../../portal.js';
import { useShell, useShellPage } from '../../Shell.js';
import { StateLamp } from '../../StateLamp.js';
import { ErrorNotice } from '../account/index.js';
import { FilterOptions } from './FilterOptions.js';
import { readFavorites, writeFavorites } from './preferences.js';
import { flowStatePresentation } from './presentation.js';
import { QuickJump } from './QuickJump.js';
import {
  ENVIRONMENT_SORTS,
  type EnvironmentSort,
  evaluateEnvironments,
  evaluateFlows,
  FLOW_SORTS,
  type FlowSort,
} from './query.js';
import { useTriggerSummaries, useTriggerSummary } from './trigger-summaries.js';

type IconName = ComponentProps<typeof Icon>['name'];

function BrowseFacet({
  label,
  icon,
  value,
  onChange,
  active = false,
  loading = false,
  disabled = false,
  unavailable = false,
  title,
  children,
}: {
  label: string;
  icon: IconName;
  value: string;
  onChange: (value: string) => void;
  active?: boolean;
  loading?: boolean;
  disabled?: boolean;
  unavailable?: boolean;
  title?: string;
  children: ReactNode;
}) {
  return (
    <label
      className="browse-facet"
      data-loading={loading || undefined}
      data-active={active || undefined}
      data-unavailable={unavailable || undefined}
    >
      <span className="browse-facet-label">{label}</span>
      <span className="browse-facet-control" title={title ?? label}>
        <span className="browse-facet-icon" aria-hidden="true">
          <Icon name={icon} />
        </span>
        <select
          aria-label={label}
          aria-busy={loading || undefined}
          disabled={disabled}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          {children}
        </select>
        <span className="browse-facet-end" aria-hidden="true">
          <Icon name={unavailable ? 'warning' : 'chevronDown'} />
        </span>
        {loading && disabled && (
          <span className="browse-facet-shimmer skeleton" aria-hidden="true" />
        )}
      </span>
    </label>
  );
}

const SKELETON_ROWS = [
  [54, 24, 18],
  [40, 18, 22],
  [48, 28, 16],
  [36, 20, 20],
  [50, 22, 14],
] as const;

function BrowseSkeletonRows({ count = 5 }: { count?: number }) {
  return (
    <ul className="browse-list browse-skeleton" aria-hidden="true">
      {SKELETON_ROWS.slice(0, count).map(([titleWidth, metaA, metaB]) => (
        <li className="browse-row" key={`${titleWidth}-${metaA}-${metaB}`}>
          <span className="skeleton-icon skeleton" />
          <span className="browse-row-main">
            <span className="browse-row-title">
              <span className="skeleton-title skeleton" style={{ width: `${titleWidth}%` }} />
              <span className="skeleton-lamp skeleton" />
            </span>
            <span className="browse-row-meta">
              <span className="skeleton-meta skeleton" style={{ width: `${metaA}%` }} />
              <span className="skeleton-meta skeleton" style={{ width: `${metaB}%` }} />
            </span>
          </span>
          <span className="skeleton-icon skeleton" />
        </li>
      ))}
    </ul>
  );
}

function highlight(text: string, pattern: RegExp | null) {
  const match = pattern?.exec(text);
  if (!match) return text;
  return (
    <>
      {text.slice(0, match.index)}
      <mark>{match[0]}</mark>
      {text.slice(match.index + match[0].length)}
    </>
  );
}

function PortalLink({ href, name }: { href: string; name: string }) {
  const { t } = useTranslation();
  return (
    <a
      className="row-portal"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={t('browse.openPortalFor', { name })}
      title={t('browse.openPortal')}
    >
      <Icon name="openExternal" />
    </a>
  );
}

function creatorNames({ creators }: Awaited<ReturnType<typeof api.creators>>) {
  return new Map(creators.map(({ id, name }) => [id, name]));
}

export function Browsing({ account }: { account: Account }) {
  const list = useRef<HTMLDivElement>(null);
  const restored = useRef<string | null>(null);
  const rowIds = useId();
  const { t, i18n } = useTranslation();
  const { environmentId } = useParams();
  const location = useLocation();
  const shell = useShell();
  const [search] = useSearchParams();
  const queryClient = useQueryClient();
  const owner = `${account.tenantId}:${account.name.toLowerCase()}`;
  const favoriteKey = `flowslate:favorites:${owner}`;
  const [favorites, setFavorites] = useState(() => readFavorites(favoriteKey, () => localStorage));
  const [refreshing, setRefreshing] = useState(false);
  const environments = useQuery({
    queryKey: ['environments', owner],
    queryFn: ({ signal }) => api.environments(owner, signal),
  });
  const profile = useQuery({
    queryKey: ['profile', owner],
    queryFn: ({ signal }) => api.profile(owner, signal),
    staleTime: 60_000,
  });
  const creators = useQuery({
    queryKey: ['creators', owner],
    queryFn: ({ signal }) => api.creators(owner, signal),
    enabled: !environmentId && Boolean(environments.data?.environments.length),
    select: creatorNames,
  });
  const environment = environments.data?.environments.find((item) => item.id === environmentId);
  useShellPage(useMemo(() => ({ environment }), [environment]));
  const flows = useQuery({
    queryKey: ['flows', owner, environmentId],
    queryFn: ({ signal }) => api.flows(environmentId as string, owner, signal),
    enabled: Boolean(environment),
  });
  const metadata = useQuery({
    queryKey: ['metadata', owner, environmentId],
    queryFn: ({ signal }) => api.metadata(environmentId as string, owner, signal),
    enabled: Boolean(flows.data && environment),
  });
  // A failed refetch must not keep stale optional metadata acting as a filter.
  const details = metadata.error ? undefined : metadata.data;
  // Keeps the first solution named for a workflow when metadata repeats one.
  const solutionByWorkflow = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of details?.solutions ?? []) {
      if (!map.has(item.workflowId)) map.set(item.workflowId, item.name);
    }
    return map;
  }, [details?.solutions]);
  const query = search.get('q') ?? '';
  const searchPattern = useMemo(() => {
    const forms = [...new Set([query.trim(), query.normalize('NFKC').trim()])].filter(Boolean);
    if (!forms.length) return null;
    const escaped = forms.map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return new RegExp(escaped.join('|'), 'iu');
  }, [query]);
  const favoriteOnly = search.get('favorites') === '1';
  const rawType = search.get('type') ?? '';
  const rawRegion = search.get('region') ?? '';
  const type = rawType.startsWith('type:') ? rawType : '';
  const region = rawRegion.startsWith('region:') ? rawRegion : '';
  const rawState = search.get('state');
  const state =
    (['draft', 'active', 'inactive', 'unknown'] as const).find((value) => value === rawState) ??
    'all';
  const ownership =
    search.get('ownership') === 'all'
      ? 'all'
      : search.get('ownership') === 'owned'
        ? 'owned'
        : 'automatic';
  const solution = search.get('solution') || 'all';
  const sort: FlowSort =
    FLOW_SORTS.find((value) => value === search.get('sort')) ?? 'modified-desc';
  const environmentSort: EnvironmentSort =
    ENVIRONMENT_SORTS.find((value) => value === search.get('sort')) ?? 'name-asc';
  const result = useMemo(
    () =>
      evaluateFlows(
        flows.data?.flows ?? [],
        { search: query, ownership, state, solution, sort, favoritesOnly: favoriteOnly },
        {
          locale: i18n.language,
          metadata: details,
          isFavorite: (flow) => favorites.values.has(`${environmentId}/${flow.id}`),
        },
      ),
    [
      flows.data,
      query,
      ownership,
      state,
      solution,
      sort,
      favoriteOnly,
      i18n.language,
      details,
      favorites.values,
      environmentId,
    ],
  );
  const environmentResult = useMemo(
    () =>
      evaluateEnvironments(
        environments.data?.environments ?? [],
        { search: query, type, region, sort: environmentSort, favoritesOnly: favoriteOnly },
        i18n.language,
        favorites.values,
      ),
    [
      environments.data,
      query,
      type,
      region,
      environmentSort,
      i18n.language,
      favoriteOnly,
      favorites.values,
    ],
  );
  const items = useMemo(
    () =>
      (environmentId ? result.visible : environmentResult.visible).map((item) => ({
        id: item.id,
        name: item.name || t('browse.unnamed'),
      })),
    [environmentId, result.visible, environmentResult.visible, t],
  );
  const total = (environmentId ? flows.data?.flows : environments.data?.environments)?.length ?? 0;
  const loaded = Boolean(environmentId ? environment && flows.data : environments.data);
  const busy = refreshing || environments.isFetching || Boolean(environment && flows.isFetching);
  const error =
    environmentId && environment && !environments.error ? flows.error : environments.error;
  const retryFailedSummaries = useTriggerSummaries(list, result.visible, environment?.id, owner);
  const formats = useMemo(
    () => ({
      date: new Intl.DateTimeFormat(i18n.language, { calendar: 'gregory', dateStyle: 'medium' }),
      number: new Intl.NumberFormat(i18n.language),
    }),
    [i18n.language],
  );
  const formatDate = (value: string | undefined) => {
    const date = new Date(value ?? '');
    return value && Number.isFinite(date.getTime()) ? formats.date.format(date) : '—';
  };
  const number = (value: number | null) => (value === null ? '—' : formats.number.format(value));
  const solutionNames = new Map<string, number>();
  for (const item of result.facets.solutions)
    solutionNames.set(
      item.name.toLocaleLowerCase(i18n.language),
      (solutionNames.get(item.name.toLocaleLowerCase(i18n.language)) ?? 0) + 1,
    );
  const solutionLabel = (item: (typeof result.facets.solutions)[number]) =>
    item.value === 'all'
      ? t('browse.allSolutions')
      : (solutionNames.get(item.name.toLocaleLowerCase(i18n.language)) ?? 0) > 1
        ? `${item.name || t('browse.unnamed')} (${item.uniqueName || item.value})`
        : item.name || item.uniqueName || item.value;
  const setFilter = shell.setQueryParam;
  function favorite(id: string) {
    // Another tab may have saved since this one read. Apply only this change,
    // unless this tab holds stars that storage refused.
    const stored = readFavorites(favoriteKey, () => localStorage);
    const next = new Set((stored.saved && favorites.saved ? stored : favorites).values);
    if (favorites.values.has(id)) next.delete(id);
    else next.add(id);
    setFavorites({ values: next, saved: writeFavorites(favoriteKey, next, () => localStorage) });
  }
  const mine = (flow: Flow) =>
    flow.owned === true ||
    (flow.owned === null &&
      Boolean(
        details?.currentUserId &&
          flow.ownerId.toLowerCase() === details.currentUserId.toLowerCase(),
      ));
  useLayoutEffect(() => {
    const element = list.current;
    if (!loaded || !element) return;
    if (restored.current !== location.pathname) {
      element.scrollTop = shell.scrollTop(location.pathname);
      restored.current = location.pathname;
    }
    // A queued scroll event may not arrive before navigation removes the list.
    return () => {
      shell.scrollTop(location.pathname, element.scrollTop);
    };
  }, [loaded, location.pathname, shell.scrollTop]);
  async function refresh() {
    setRefreshing(true);
    try {
      await queryClient.invalidateQueries({ queryKey: ['session'] });
      void queryClient.invalidateQueries({ queryKey: ['profile', owner] });
      const environmentKey = ['environments', owner];
      await queryClient.invalidateQueries({ queryKey: environmentKey });
      void queryClient.invalidateQueries({ queryKey: ['creators', owner] });
      const latest = queryClient.getQueryState<typeof environments.data>(environmentKey);
      if (
        latest?.status !== 'success' ||
        !latest.data?.environments.some((item) => item.id === environmentId)
      )
        return;
      await queryClient.invalidateQueries({ queryKey: ['flows', owner, environmentId] });
      retryFailedSummaries();
      await queryClient.invalidateQueries({ queryKey: ['metadata', owner, environmentId] });
    } finally {
      setRefreshing(false);
    }
  }
  const activeFilters = environmentId
    ? Number(ownership !== 'automatic') +
      Number(state !== 'all') +
      Number(solution !== 'all') +
      Number(sort !== 'modified-desc')
    : Number(Boolean(type)) + Number(Boolean(region)) + Number(environmentSort !== 'name-asc');
  const metadataPending = metadata.isPending || (metadata.isFetching && !details);
  const parent = { pathname: location.pathname, search: location.search, owner };
  return (
    <main className="browse">
      <h1 className="visually-hidden">
        {t(environmentId ? 'browse.flows' : 'browse.environments')}
      </h1>
      {!favorites.saved && (
        <p role="status" className="notice">
          {t('browse.favoriteNotSaved')}
        </p>
      )}
      {error && <ErrorNotice error={error} />}
      {environmentId && !environment && !busy && !environments.isPending && !error && (
        <p role="alert">{t('error.ENVIRONMENT_UNKNOWN')}</p>
      )}
      {!environmentId && Boolean(environments.data?.excluded) && (
        <p role="status" className="notice">
          {t('browse.excluded', { count: environments.data?.excluded ?? 0 })}
        </p>
      )}
      {environment && Boolean(flows.data?.quarantined) && (
        <p role="status" className="notice">
          {t('browse.quarantined', { count: flows.data?.quarantined ?? 0 })}
        </p>
      )}
      {environment && flows.data?.flowRpAvailable === false && (
        <p role="status" className="notice">
          {t('browse.flowRpAccessDenied')}
        </p>
      )}
      <div className="browse-tools">
        <Button
          appearance="subtle"
          className="browse-favorites"
          title={t('browse.favoritesOnly')}
          aria-label={t('browse.favoritesOnly')}
          aria-pressed={favoriteOnly}
          icon={<Icon name={favoriteOnly ? 'starFilled' : 'starRegular'} />}
          onClick={() => setFilter('favorites', favoriteOnly ? '' : '1')}
        />
        {!environmentId && (
          <FilterOptions
            key={location.pathname}
            active={activeFilters}
            label={t('browse.environmentFilters')}
          >
            <BrowseFacet
              label={t('browse.environmentType')}
              icon="cloud"
              value={environmentResult.type}
              onChange={(value) => setFilter('type', value)}
              active={Boolean(type)}
              loading={!loaded && busy}
            >
              {environmentResult.types.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.value ? option.label || t('browse.unknown') : t('browse.all')}
                  {' ('}
                  {loaded ? formats.number.format(option.count) : '—'}
                  {')'}
                </option>
              ))}
            </BrowseFacet>
            <BrowseFacet
              label={t('browse.region')}
              icon="globe"
              value={environmentResult.region}
              onChange={(value) => setFilter('region', value)}
              active={Boolean(region)}
              loading={!loaded && busy}
            >
              {environmentResult.regions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.value ? option.label || t('browse.unknown') : t('browse.all')}
                  {' ('}
                  {loaded ? formats.number.format(option.count) : '—'}
                  {')'}
                </option>
              ))}
            </BrowseFacet>
            <BrowseFacet
              label={t('browse.sort')}
              icon={environmentSort.endsWith('asc') ? 'arrowUp' : 'arrowDown'}
              value={environmentSort}
              onChange={(value) => setFilter('sort', value === 'name-asc' ? '' : value)}
              active={environmentSort !== 'name-asc'}
            >
              {ENVIRONMENT_SORTS.map((value) => (
                <option key={value} value={value}>
                  {t(`browse.sort.${value}`)}
                </option>
              ))}
            </BrowseFacet>
          </FilterOptions>
        )}
        {environmentId && (
          <FilterOptions key={location.pathname} active={activeFilters}>
            <BrowseFacet
              label={t('browse.ownership')}
              icon="person"
              value={ownership}
              onChange={(value) => setFilter('ownership', value === 'automatic' ? '' : value)}
              active={ownership !== 'automatic'}
              loading={Boolean(!loaded || (metadataPending && !result.ownershipKnown))}
              unavailable={Boolean(loaded && !metadataPending && !result.ownershipKnown)}
              title={
                loaded && !result.ownershipKnown
                  ? t(metadataPending ? 'browse.ownershipLoading' : 'browse.ownershipUnavailable')
                  : t('browse.ownership')
              }
            >
              <option value="automatic">
                {t('browse.automatic')}:{' '}
                {t(result.facets.ownership.owned ? 'browse.mine' : 'browse.allVisible')}
              </option>
              <option value="owned">
                {t('browse.mine')} ({loaded ? number(result.facets.ownership.owned) : '—'})
              </option>
              <option value="all">
                {t('browse.allVisible')} ({loaded ? number(result.facets.ownership.all) : '—'})
              </option>
            </BrowseFacet>
            <BrowseFacet
              label={t('browse.state')}
              icon="flow"
              value={state}
              onChange={(value) => setFilter('state', value === 'all' ? '' : value)}
              active={state !== 'all'}
              loading={!loaded && busy}
            >
              {(['all', 'draft', 'active', 'inactive', 'unknown'] as const).map((value) => (
                <option value={value} key={value}>
                  {t(value === 'inactive' ? 'browse.inactiveFilter' : `browse.${value}`)} (
                  {loaded ? number(result.facets.state[value]) : '—'})
                </option>
              ))}
            </BrowseFacet>
            <BrowseFacet
              label={t('browse.solution')}
              icon="cloud"
              value={details?.solutionsAvailable ? solution : 'all'}
              disabled={!details?.solutionsAvailable}
              onChange={(value) => setFilter('solution', value === 'all' ? '' : value)}
              active={Boolean(details?.solutionsAvailable && solution !== 'all')}
              loading={Boolean(!loaded || (metadataPending && !details?.solutionsAvailable))}
              unavailable={Boolean(loaded && !metadataPending && !details?.solutionsAvailable)}
              title={
                !details?.solutionsAvailable
                  ? t(metadataPending ? 'browse.solutionsLoading' : 'browse.solutionsUnavailable')
                  : t('browse.solution')
              }
            >
              {result.facets.solutions.map((item) => (
                <option key={item.value} value={item.value}>
                  {solutionLabel(item)} (
                  {loaded && details?.solutionsAvailable ? number(item.count) : '—'})
                </option>
              ))}
              {details?.solutionsAvailable &&
                solution !== 'all' &&
                !result.facets.solutions.some((item) => item.value === solution) && (
                  <option value={solution}>{t('browse.selectedSolutionMissing')} (0)</option>
                )}
            </BrowseFacet>
            <BrowseFacet
              label={t('browse.sort')}
              icon={sort.endsWith('asc') ? 'arrowUp' : 'arrowDown'}
              value={sort}
              onChange={(value) => setFilter('sort', value === 'modified-desc' ? '' : value)}
              active={sort !== 'modified-desc'}
            >
              {FLOW_SORTS.map((value) => (
                <option key={value} value={value}>
                  {t(`browse.sort.${value}`)}
                </option>
              ))}
            </BrowseFacet>
          </FilterOptions>
        )}
        <span className="browse-count" role="status">
          {loaded ? (
            t('browse.resultCount', { visible: number(items.length), total: number(total) })
          ) : busy ? (
            <span className="browse-count-skeleton skeleton" aria-hidden="true" />
          ) : (
            ''
          )}
        </span>
        <Button
          appearance="subtle"
          className="browse-refresh"
          data-busy={busy || undefined}
          disabled={busy}
          title={t(busy ? 'browse.refreshing' : 'browse.refresh')}
          aria-label={t('browse.refresh')}
          icon={<Icon name="refresh" />}
          onClick={() => {
            void refresh();
          }}
        />
      </div>
      {environment && loaded && !metadataPending && !details?.solutionsAvailable && (
        <p role="status" className="notice browse-metadata-notice">
          {t('browse.solutionsUnavailable')}
        </p>
      )}
      {busy && (
        <progress
          className="visually-hidden"
          aria-label={t(loaded ? 'browse.refreshing' : 'browse.loading')}
        />
      )}
      {!loaded && busy && (
        <div className="browse-content" aria-hidden="true">
          <BrowseSkeletonRows />
        </div>
      )}
      {loaded && (
        <div className="browse-content">
          <QuickJump items={items} total={total} list={list} />
          <div
            ref={list}
            className="table-scroll"
            onScroll={(event) => {
              shell.scrollTop(location.pathname, event.currentTarget.scrollTop);
            }}
          >
            {items.length > 0 && (
              <ul className="browse-list">
                {environment
                  ? result.visible.map((flow, index) => {
                      const target = `/environments/${encodeURIComponent(environment.id)}/flows/${encodeURIComponent(flow.id)}`;
                      const ownerDisplay =
                        flow.owner ||
                        (mine(flow) ? profile.data?.displayName || account.name : '—');
                      return (
                        <li className="browse-row" key={flow.id} data-browse-id={flow.id}>
                          <Button
                            appearance="subtle"
                            className="row-favorite"
                            aria-label={`${t('browse.favorite')}: ${flow.name}`}
                            aria-pressed={favorites.values.has(`${environmentId}/${flow.id}`)}
                            onClick={() => favorite(`${environmentId}/${flow.id}`)}
                          >
                            <Icon
                              name={
                                favorites.values.has(`${environmentId}/${flow.id}`)
                                  ? 'starFilled'
                                  : 'starRegular'
                              }
                            />
                          </Button>
                          <Link
                            className="browse-row-main"
                            viewTransition={shell.viewTransition}
                            aria-labelledby={[
                              `${rowIds}-flow-${index}-title`,
                              // Absent until the label arrives. Missing IDs are skipped.
                              `${rowIds}-flow-${index}-trigger`,
                              `${rowIds}-flow-${index}-owner`,
                              `${rowIds}-flow-${index}-modified`,
                              flow.modifiedBy ? `${rowIds}-flow-${index}-modified-by` : '',
                              `${rowIds}-flow-${index}-state`,
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            aria-describedby={`${rowIds}-flow-${index}-details`}
                            to={target}
                            state={{ parent }}
                            onClick={(event) => {
                              if (
                                !shell.viewTransition ||
                                event.defaultPrevented ||
                                event.button !== 0 ||
                                event.metaKey ||
                                event.altKey ||
                                event.ctrlKey ||
                                event.shiftKey
                              )
                                return;
                              event.preventDefault();
                              shell.navigate(target, { state: { parent } });
                            }}
                            title={[
                              flow.createdOn
                                ? `${t('browse.created')}: ${formatDate(flow.createdOn)}`
                                : '',
                              flow.createdBy ? `${t('browse.createdBy')}: ${flow.createdBy}` : '',
                            ]
                              .filter(Boolean)
                              .join('\n')}
                          >
                            <div className="browse-row-title" id={`${rowIds}-flow-${index}-title`}>
                              <strong>
                                {highlight(flow.name || t('browse.unnamed'), searchPattern)}
                              </strong>{' '}
                              <StateLamp
                                state={flow.state}
                                label={flowStatePresentation(flow, i18n.language).label}
                                visuallyHidden={false}
                              />{' '}
                              <span className="row-context">
                                {flow.workflowId
                                  ? solutionByWorkflow.get(flow.workflowId)
                                  : undefined}
                              </span>{' '}
                              <span className="row-detail">
                                {flow.provider === 'flowrp'
                                  ? flow.owned === true
                                    ? ''
                                    : t('browse.localOnly')
                                  : flow.componentState !== 0
                                    ? t('browse.protected')
                                    : flow.managed
                                      ? t('browse.managed')
                                      : ''}
                              </span>
                            </div>{' '}
                            <dl
                              className="browse-row-meta flow-meta"
                              id={`${rowIds}-flow-${index}-details`}
                            >
                              <TriggerMetadata
                                account={owner}
                                environmentId={environment.id}
                                flow={flow}
                                valueId={`${rowIds}-flow-${index}-trigger`}
                              />{' '}
                              <div>
                                <dt>
                                  <Icon name="person" />
                                  <span className="visually-hidden">{t('browse.owner')}</span>
                                </dt>
                                <dd
                                  id={`${rowIds}-flow-${index}-owner`}
                                  title={ownerDisplay !== '—' ? ownerDisplay : undefined}
                                >
                                  {highlight(ownerDisplay, searchPattern)}
                                </dd>
                              </div>{' '}
                              <div>
                                <dt>
                                  <Icon name="clock" />
                                  <span className="visually-hidden">{t('browse.modified')}</span>
                                </dt>
                                <dd id={`${rowIds}-flow-${index}-modified`}>
                                  {formatDate(flow.modifiedOn)}
                                </dd>
                              </div>{' '}
                              {flow.modifiedBy && (
                                <div>
                                  <dt>
                                    <Icon name="personEdit" />
                                    <span className="visually-hidden">
                                      {t('browse.modifiedBy')}
                                    </span>
                                  </dt>
                                  <dd
                                    id={`${rowIds}-flow-${index}-modified-by`}
                                    title={flow.modifiedBy}
                                  >
                                    {highlight(flow.modifiedBy, searchPattern)}
                                  </dd>
                                </div>
                              )}
                            </dl>
                            <span className="row-next">
                              <Icon name="chevronRight" />
                            </span>
                            <span className="visually-hidden" id={`${rowIds}-flow-${index}-state`}>
                              {flowStatePresentation(flow, i18n.language).label}
                            </span>
                          </Link>
                          <PortalLink
                            href={flowPortalUrl(environment.id, flow.id, { shared: flow.shared })}
                            name={flow.name || t('browse.unnamed')}
                          />
                        </li>
                      );
                    })
                  : environmentResult.visible.map((item, index) => {
                      const display = environmentResult.presentation.get(item.id);
                      const creator = creators.data?.get(item.id);
                      const target = shell.destination(
                        `/environments/${encodeURIComponent(item.id)}`,
                      );
                      return (
                        <li className="browse-row" key={item.id} data-browse-id={item.id}>
                          <Button
                            appearance="subtle"
                            className="row-favorite"
                            aria-label={`${t('browse.favorite')}: ${item.name}`}
                            aria-pressed={favorites.values.has(item.id)}
                            onClick={() => favorite(item.id)}
                          >
                            <Icon
                              name={favorites.values.has(item.id) ? 'starFilled' : 'starRegular'}
                            />
                          </Button>
                          <Link
                            className="browse-row-main"
                            viewTransition={shell.viewTransition}
                            aria-labelledby={[
                              `${rowIds}-environment-${index}-title`,
                              `${rowIds}-environment-${index}-region`,
                              `${rowIds}-environment-${index}-created`,
                              creator ? `${rowIds}-environment-${index}-creator` : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            aria-describedby={`${rowIds}-environment-${index}-details`}
                            to={target}
                            state={{ parent }}
                            onClick={(event) => {
                              if (
                                !shell.viewTransition ||
                                event.defaultPrevented ||
                                event.button !== 0 ||
                                event.metaKey ||
                                event.altKey ||
                                event.ctrlKey ||
                                event.shiftKey
                              )
                                return;
                              event.preventDefault();
                              shell.navigate(target, { state: { parent } });
                            }}
                            title={item.url}
                          >
                            <div
                              className="browse-row-title"
                              id={`${rowIds}-environment-${index}-title`}
                            >
                              <strong>{highlight(item.name, searchPattern)}</strong>{' '}
                              {display?.type.label && display.type.label !== item.name && (
                                <span className="type-tag">
                                  {highlight(display.type.label, searchPattern)}
                                </span>
                              )}
                            </div>{' '}
                            <dl
                              className="browse-row-meta environment-meta"
                              id={`${rowIds}-environment-${index}-details`}
                            >
                              <div>
                                <dt>
                                  <Icon name="globe" />
                                  <span className="visually-hidden">{t('browse.region')}</span>
                                </dt>
                                <dd id={`${rowIds}-environment-${index}-region`}>
                                  {highlight(display?.region.label || '—', searchPattern)}
                                </dd>
                              </div>{' '}
                              <div>
                                <dt>
                                  <Icon name="clock" />
                                  <span className="visually-hidden">{t('browse.created')}</span>
                                </dt>
                                <dd id={`${rowIds}-environment-${index}-created`}>
                                  {formatDate(item.createdDateTime)}
                                </dd>
                              </div>{' '}
                              {creator && (
                                <div title={`${t('browse.createdBy')} · ${creator}`}>
                                  <dt>
                                    <Icon name="person" />
                                    <span className="visually-hidden">{t('browse.createdBy')}</span>
                                  </dt>
                                  <dd id={`${rowIds}-environment-${index}-creator`}>{creator}</dd>
                                </div>
                              )}
                            </dl>
                            <span className="row-next">
                              <Icon name="chevronRight" />
                            </span>
                          </Link>
                          <PortalLink href={environmentFlowsUrl(item.id)} name={item.name} />
                        </li>
                      );
                    })}
              </ul>
            )}
            {items.length === 0 &&
              (environment && ownership === 'owned' && !result.ownershipKnown && metadataPending ? (
                <BrowseSkeletonRows count={3} />
              ) : (
                <p className="browse-empty">
                  {t(
                    total === 0
                      ? environmentId
                        ? 'browse.noFlows'
                        : 'browse.noEnvironments'
                      : environment && ownership === 'owned' && !result.ownershipKnown
                        ? 'browse.ownershipUnavailable'
                        : 'browse.empty',
                  )}
                </p>
              ))}
          </div>
        </div>
      )}
    </main>
  );
}

function TriggerMetadata({
  account,
  environmentId,
  flow,
  valueId,
}: {
  account: string;
  environmentId: string;
  flow: Flow;
  valueId: string;
}) {
  const { t } = useTranslation();
  const facts = useTriggerSummary(account, environmentId, flow);
  const kinds = facts?.map((fact) => fact.kind).filter((kind) => kind !== 'unknown') ?? [];
  const ready = kinds.length > 0;
  const names = [...new Set(kinds.map((kind) => t(`browse.trigger.${kind}`)))];
  const details = facts?.flatMap((fact) => [fact.connector, fact.operationId]).filter(Boolean);
  return (
    <div
      className="browse-trigger-fact"
      data-trigger-state={ready ? 'ready' : 'empty'}
      aria-hidden={!ready || undefined}
    >
      {ready ? (
        <>
          <dt>
            <Icon
              name={
                kinds.every((kind) => kind === 'recurrence' || kind === 'slidingWindow')
                  ? 'clock'
                  : 'flash'
              }
            />
            <span className="visually-hidden">{t('browse.trigger')}</span>
          </dt>
          <dd id={valueId} title={details?.length ? [...new Set(details)].join(' · ') : undefined}>
            {names.join(' · ')}
          </dd>
        </>
      ) : (
        <span className="browse-trigger-placeholder" aria-hidden="true" />
      )}
    </div>
  );
}
