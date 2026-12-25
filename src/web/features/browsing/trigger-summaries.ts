import { useQueryClient } from '@tanstack/react-query';
import { type RefObject, useCallback, useEffect, useSyncExternalStore } from 'react';
import type { Flow, TriggerFact } from '../../../contracts/browsing.js';
import { HTTP_LIMITS } from '../../../contracts/protocol.js';
import { api } from '../../api/client.js';

// One batch per environment, so rows that scroll into view meanwhile share the next one.
// The second slot keeps a slow environment from holding back the one opened after it.
const concurrentBatches = 2;
const running = new Set<string>();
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
  return useSyncExternalStore(subscribe, () => client.getQueryData<TriggerFact[]>(key));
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
    const slot = JSON.stringify([account, environmentId]);
    let active = true;
    function pump() {
      if (!active || !environmentId) return;
      if (running.has(slot) || running.size >= concurrentBatches) return;
      const batch = [...nearby]
        .filter((flow) => {
          const state = client.getQueryState(summaryKey(account, environmentId, flow));
          return !state || (state.status === 'pending' && state.fetchStatus !== 'fetching');
        })
        .slice(0, HTTP_LIMITS.triggerSummaryFlows);
      if (!batch.length) return;
      running.add(slot);
      // Retain the slot until the batch settles, even when its rows leave the viewport.
      const request = api.triggerSummaries(
        account,
        environmentId,
        batch.map((flow) => flow.id),
      );
      const cached = batch.map((flow) =>
        client.fetchQuery({
          queryKey: summaryKey(account, environmentId, flow),
          queryFn: async () => {
            const { summaries } = await request;
            const triggers = summaries.find((summary) => summary.flowId === flow.id)?.triggers;
            if (!triggers) throw new Error('This flow could not be read');
            return triggers;
          },
          staleTime: Infinity,
          networkMode: 'always',
          retry: false,
        }),
      );
      void Promise.allSettled([request, ...cached]).then(() => {
        running.delete(slot);
        for (const flow of batch) {
          const id = JSON.stringify(summaryKey(account, environmentId, flow));
          for (const notify of watchers.get(id) ?? []) notify();
        }
        for (const schedule of schedulers) schedule();
      });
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
