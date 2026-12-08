import { useCallback, useEffect, useRef, useState } from 'react';

import { useViewsContext } from '@/contexts/ViewsContext';
import { StaleViewError } from '@/queries/viewQueries';
import type { View, ViewUpdateRequest } from '@/queries/viewQueries';
import type { NeuroglancerBridge } from '@/hooks/useNeuroglancerViewer';
import type { ViewEditState } from '@/hooks/useViewEditState';
import { buildUrl, errorText } from '@/utils';

export type AutosaveStatus = 'idle' | 'saving' | 'saved' | 'error' | 'stale';

export type ViewAutosave = {
  status: AutosaveStatus;
  error: string | null;
  /** Writes now if anything is pending; resolves when stored. Rejects if stale or failed. */
  flush: () => Promise<void>;
  /** After a server-side change this tab started (relink, restore). */
  adoptVersion: (stateVersion: number) => void;
  /** adoptVersion, when only the refetched Views list has the new version. */
  refreshVersion: () => Promise<void>;
};

const AUTOSAVE_DELAY_MS = 2000;
// Browsers refuse keepalive bodies past 64 KiB (all pending ones together).
const KEEPALIVE_MAX_BYTES = 60 * 1024;

/**
 * Writes the owner's edits to the View about 2 s after the last change.
 * Writes run one at a time, in order, each with the state on screen when it
 * starts and the state_version the last one returned; a 409 (the View
 * changed elsewhere) stops autosave for good.
 */
export function useViewAutosave({
  view,
  bridge,
  editState
}: {
  view: View | undefined;
  bridge: NeuroglancerBridge;
  editState: ViewEditState;
}): ViewAutosave {
  const { updateViewMutation, allViewsQuery } = useViewsContext();
  const [status, setStatus] = useState<AutosaveStatus>('idle');
  const [error, setError] = useState<string | null>(null);

  // Read at write time, so a queued write sends what is current then.
  const latest = useRef({ view, bridge, editState, updateViewMutation });
  latest.current = { view, bridge, editState, updateViewMutation };
  // Captured once: a later Views-list refetch may carry another tab's
  // version, and adopting it would defeat the staleness check. Not while the
  // list is fetching: it may predate a change this tab made on the server.
  const version = useRef<number | null>(null);
  if (version.current === null && view && !allViewsQuery.isFetching) {
    version.current = view.state_version;
  }
  const active =
    view !== undefined && bridge.status === 'ready' && version.current !== null;
  // A change no write has picked up yet.
  const pending = useRef(false);
  const stale = useRef(false);
  const inFlight = useRef<Promise<void> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const payload = useCallback((): ViewUpdateRequest & {
    short_key: string;
  } => {
    const { view, bridge, editState } = latest.current;
    return {
      short_key: view!.short_key,
      // Throws if Neuroglancer is mid-reload.
      ng_state: bridge.getState(),
      state_version: version.current!,
      ...(editState.pendingSources.length > 0 && {
        unsupported_sharing_keys: editState.pendingSources
      }),
      ...(editState.removedSources.length > 0 && {
        removed_unsupported_sharing_keys: editState.removedSources
      })
    };
  }, []);

  const writeOnce = useCallback(async () => {
    if (stale.current) {
      throw new StaleViewError();
    }
    if (!pending.current) {
      return;
    }
    pending.current = false;
    setStatus('saving');
    try {
      const body = payload();
      const saved = await latest.current.updateViewMutation.mutateAsync(body);
      version.current = saved.state_version;
      latest.current.editState.markSaved(body.ng_state!, {
        pendingSources: body.unsupported_sharing_keys ?? [],
        removedSources: body.removed_unsupported_sharing_keys ?? []
      });
      setStatus('saved');
      setError(null);
    } catch (err) {
      if (err instanceof StaleViewError) {
        stale.current = true;
        setStatus('stale');
      } else {
        // Keep it pending so flush and the next change retry it.
        pending.current = true;
        setStatus('error');
        setError(errorText(err));
      }
      throw err;
    }
  }, [payload]);

  // Queued behind any write in flight: writes never overlap or reorder.
  const write = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const prev = inFlight.current;
    const next = prev ? prev.catch(() => {}).then(writeOnce) : writeOnce();
    inFlight.current = next;
    void next
      .finally(() => {
        if (inFlight.current === next) {
          inFlight.current = null;
        }
      })
      .catch(() => {});
    return next;
  }, [writeOnce]);

  const { dirty, pendingSources, removedSources } = editState;
  const { subscribe } = bridge;
  useEffect(() => {
    if (!active || !dirty || stale.current) {
      return;
    }
    const schedule = () => {
      pending.current = true;
      clearTimeout(timer.current);
      timer.current = setTimeout(
        () => void write().catch(() => {}),
        AUTOSAVE_DELAY_MS
      );
    };
    schedule();
    const off = subscribe(schedule);
    return () => {
      off();
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [active, dirty, pendingSources, removedSources, subscribe, write]);

  useEffect(() => {
    if (!active) {
      return;
    }
    const onPageHide = () => {
      if (stale.current || !pending.current) {
        return;
      }
      try {
        const { short_key, ...body } = payload();
        // shortcut: best effort; keepalive bodies cap near 64 KB and a write
        // still in flight makes this one 409 (onBeforeUnload asks the user
        // to stay in both cases). No retry: the page is leaving.
        void fetch(buildUrl('/api/neuroglancer/views/', short_key, null), {
          method: 'PUT',
          keepalive: true,
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        })
          .then(async response => {
            // Only runs if the page comes back (back/forward cache): without
            // the new version its next write would 409.
            if (response.ok) {
              version.current = ((await response.json()) as View).state_version;
            }
          })
          .catch(() => {});
      } catch {
        // Neuroglancer is mid-reload: nothing to read.
      }
    };
    // Prompts only when the pagehide write can't store the pending change.
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (stale.current || !pending.current) {
        return;
      }
      try {
        const bytes = new TextEncoder().encode(
          JSON.stringify(payload())
        ).length;
        if (inFlight.current || bytes > KEEPALIVE_MAX_BYTES) {
          event.preventDefault();
        }
      } catch {
        // Neuroglancer is mid-reload: nothing to read.
      }
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [active, payload]);

  // In-app navigation fires no pagehide: store what the wait still holds.
  useEffect(
    () => () => {
      const { view, bridge } = latest.current;
      if (
        view &&
        bridge.status === 'ready' &&
        version.current !== null &&
        !stale.current
      ) {
        void write().catch(() => {});
      }
    },
    [write]
  );

  const flush = useCallback(async () => {
    if (stale.current) {
      throw new StaleViewError();
    }
    if (!active) {
      return;
    }
    await write();
  }, [active, write]);

  const adoptVersion = useCallback((stateVersion: number) => {
    version.current = stateVersion;
  }, []);

  const refreshVersion = useCallback(async () => {
    const { data } = await allViewsQuery.refetch();
    const key = latest.current.view?.short_key;
    const fresh = data?.find(v => v.short_key === key);
    if (fresh) {
      version.current = fresh.state_version;
    }
  }, [allViewsQuery]);

  return { status, error, flush, adoptVersion, refreshVersion };
}
