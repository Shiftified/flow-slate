import { useQueryClient } from '@tanstack/react-query';
import { type RefObject, useCallback, useEffect, useSyncExternalStore } from 'react';
import type { Flow } from '../../../contracts/browsing.js';
import { api } from '../../api/client.js';

const concurrentReads = 2;
let running = 0;
const schedulers = new Set<() => void>();
// Each row watches its own label, so one arriving label redraws one row.
const watchers = new Map<string, Set<() => void>>();

export function useTriggerSummary(account: string, environmentId: string, flow: Flow) {
  const client = useQueryClient();
  const key = summaryKey(account, environmentId, flow);
  const id = JSON.stringify(key);
  const subscribe = useCallback(
    (notify: () => void) => {
      const watching = watchers.get(id) ?? new Set();
      watchers.set(id, watching.add(notify));
      return () => {
        watching.delete(notify);
        if (!watching.size && watchers.get(id) === watching) watchers.delete(id);
      };
    },
    [id],
  );
  return useSyncExternalStore(
    subscribe,
    () => client.getQueryData<Awaited<ReturnType<typeof api.triggerSummary>>>(key)?.triggers,
  );
}

export function useTriggerSummaries(
  list: RefObject<HTMLDivElement | null>,
  flows: readonly Flow[],
  environmentId: string | undefined,
  account: string,
) {
  const client = useQueryClient();

  useEffect(() => {
    const root = list.current;
    if (!environmentId || !root || flows.length === 0 || !('IntersectionObserver' in window))
      return;
    const targets = new Map(flows.map((flow) => [flow.id, flow]));
    const nearby = new Set<Flow>();
    let active = true;
    function pump() {
      if (!active) return;
      for (const flow of nearby) {
        if (running >= concurrentReads) return;
        if (!environmentId) continue;
        const key = summaryKey(account, environmentId, flow);
        const state = client.getQueryState(key);
        if (
          state?.status === 'success' ||
          state?.status === 'error' ||
          state?.fetchStatus === 'fetching'
        )
          continue;
        const row = { account, environmentId, flowId: flow.id };
        running += 1;
        // Retain the slot until the read settles, even when the row leaves the viewport.
        const request = api.triggerSummary(row);
        const cached = client.fetchQuery({
          queryKey: key,
          queryFn: () => request,
          staleTime: Infinity,
          networkMode: 'always',
          retry: false,
        });
        void Promise.allSettled([request, cached]).then(() => {
          running -= 1;
          for (const notify of watchers.get(JSON.stringify(key)) ?? []) notify();
          for (const schedule of schedulers) schedule();
        });
      }
    }
    schedulers.add(pump);
    const observer = new IntersectionObserver(
      (entries) => {
        if (!active) return;
        for (const entry of entries) {
          const flow = targets.get(entry.target.getAttribute('data-browse-id') ?? '');
          if (!flow) continue;
          if (entry.isIntersecting) nearby.add(flow);
          else nearby.delete(flow);
        }
        pump();
      },
      { root, rootMargin: '120px 0px' },
    );
    for (const row of root.querySelectorAll('[data-browse-id]')) {
      const flow = targets.get(row.getAttribute('data-browse-id') ?? '');
      if (flow) observer.observe(row);
    }
    return () => {
      active = false;
      observer.disconnect();
      schedulers.delete(pump);
    };
  }, [account, client, environmentId, flows, list]);

  return function retryFailed() {
    client.removeQueries({
      queryKey: ['triggerSummary', account, environmentId],
      predicate: (query) => query.state.status === 'error',
    });
    for (const schedule of schedulers) schedule();
  };
}

function summaryKey(account: string, environmentId: string, flow: Flow) {
  return ['triggerSummary', account, environmentId, flow.id, flow.modifiedOn] as const;
}
