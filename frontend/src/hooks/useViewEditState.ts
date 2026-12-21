import { useCallback, useEffect, useRef, useState } from 'react';

import type { NeuroglancerBridge } from '@/hooks/useNeuroglancerViewer';
import type { ResolvedCheckoutDataset } from '@/utils/viewCheckout';

type NgState = Record<string, unknown>;

export type ViewEditState = {
  dirty: boolean;
  /** Data Links of added datasets with no NG layer, recorded on Save. */
  pendingSources: string[];
  addSources: (sharingKeys: string[]) => void;
  /** Data Links of saved unsupported sources to drop, sent on Save. */
  removedSources: string[];
  /** Drops an unsupported source: a pending one now, a saved one on Save. */
  removeSource: (sharingKey: string) => void;
  /** Datasets added this session, to map their layers before they're saved. */
  added: ResolvedCheckoutDataset[];
  recordAdded: (datasets: ResolvedCheckoutDataset[]) => void;
  /** Viewer state differs from the one the tab first loaded. */
  changedThisSession: boolean;
  /** Loads the state the tab first loaded into the viewer, as an edit. */
  undoSession: () => void;
  /**
   * `sent` is now stored. Pass the sources the write carried to keep ones
   * added or removed while it was in flight; omitted, all are cleared.
   */
  markSaved: (
    sent: NgState,
    sources?: { pendingSources: string[]; removedSources: string[] }
  ) => void;
  markEdited: () => void;
  rebaseline: () => void;
};

// NG fires `changed` on every camera frame.
const COMPARE_THROTTLE_MS = 300;

/**
 * Tracks whether the embedded viewer's state differs from the last saved one.
 * The baseline is the viewer's own toJSON() (NG normalizes the saved state on
 * load), and until the user first interacts every change re-baselines, so
 * NG's own load-time changes (e.g. setting the position) don't count.
 * ponytail: the interaction gate is a heuristic; an NG-internal change after
 * the first click shows as dirty.
 *
 * If Neuroglancer reloads inside the iframe while dirty, `onChangesLost` fires
 * and the edits are compared against the saved baseline again once it is
 * ready: NG restores its own URL hash, so they may have survived.
 */
export function useViewEditState(
  bridge: NeuroglancerBridge,
  onChangesLost?: () => void
): ViewEditState {
  const { status, getState, setState, subscribe, onInteraction } = bridge;
  const [dirty, setDirtyState] = useState(false);
  const [changedThisSession, setChangedThisSession] = useState(false);
  const [pendingSources, setPendingSources] = useState<string[]>([]);
  const [removedSources, setRemovedSources] = useState<string[]>([]);
  const [added, setAdded] = useState<ResolvedCheckoutDataset[]>([]);
  const dirtyRef = useRef(false);
  const baseline = useRef('');
  // The state the tab loaded. Follows NG's load-time changes until the first
  // edit, like `baseline`; saves and rebaselines never move it.
  const session = useRef('');
  const sessionOpen = useRef(true);
  const interacted = useRef(false);

  const setDirty = useCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirtyState(next);
  }, []);

  /** Compares `current` (the viewer's state as JSON) with both baselines. */
  const compareWith = useCallback(
    (current: string) => {
      setDirty(current !== baseline.current);
      setChangedThisSession(current !== session.current);
    },
    [setDirty]
  );

  const markInteracted = useCallback(() => {
    interacted.current = true;
    sessionOpen.current = false;
  }, []);

  const rebaseline = useCallback(() => {
    baseline.current = JSON.stringify(getState());
    interacted.current = false;
    compareWith(baseline.current);
  }, [getState, compareWith]);

  const markSaved = useCallback(
    (
      sent: NgState,
      sources?: { pendingSources: string[]; removedSources: string[] }
    ) => {
      baseline.current = JSON.stringify(sent);
      setPendingSources(prev =>
        sources ? prev.filter(k => !sources.pendingSources.includes(k)) : []
      );
      setRemovedSources(prev =>
        sources ? prev.filter(k => !sources.removedSources.includes(k)) : []
      );
      compareWith(JSON.stringify(getState()));
    },
    [getState, compareWith]
  );

  // A change made from outside the viewer (adding layers from the sidebar)
  // is the user's edit, the same as an in-viewer interaction.
  const markEdited = useCallback(() => {
    markInteracted();
    compareWith(JSON.stringify(getState()));
  }, [getState, compareWith, markInteracted]);

  // They aren't in NG's state, so they survive an NG reload.
  const addSources = useCallback((sharingKeys: string[]) => {
    setPendingSources(prev => [...new Set([...prev, ...sharingKeys])]);
  }, []);

  const removeSource = useCallback(
    (sharingKey: string) => {
      if (pendingSources.includes(sharingKey)) {
        setPendingSources(prev => prev.filter(k => k !== sharingKey));
      } else {
        setRemovedSources(prev => [...new Set([...prev, sharingKey])]);
      }
    },
    [pendingSources]
  );

  const recordAdded = useCallback(
    (datasets: ResolvedCheckoutDataset[]) =>
      setAdded(prev => [...prev, ...datasets]),
    []
  );

  const undoSession = useCallback(() => {
    if (session.current === '') {
      return;
    }
    setState(JSON.parse(session.current) as NgState);
    markEdited();
  }, [setState, markEdited]);

  useEffect(() => {
    if (status === 'ready') {
      return;
    }
    setChangedThisSession(false);
    if (dirtyRef.current) {
      setDirty(false);
      onChangesLost?.();
    }
  }, [status, setDirty, onChangesLost]);

  useEffect(() => {
    if (status !== 'ready') {
      return;
    }
    if (baseline.current === '') {
      session.current = JSON.stringify(getState());
      rebaseline();
    } else {
      // Ready again after a reload: compare with the saved baseline, and
      // skip the gate so the gate can't absorb surviving edits.
      markInteracted();
      compareWith(JSON.stringify(getState()));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const compare = () => {
      timer = undefined;
      const current = JSON.stringify(getState());
      if (!interacted.current) {
        baseline.current = current;
        if (sessionOpen.current) {
          session.current = current;
        }
        return;
      }
      compareWith(current);
    };
    const offChanged = subscribe(() => {
      timer ??= setTimeout(compare, COMPARE_THROTTLE_MS);
    });
    const offInput = onInteraction(markInteracted);
    return () => {
      offChanged();
      offInput();
      clearTimeout(timer);
    };
  }, [
    status,
    getState,
    subscribe,
    onInteraction,
    rebaseline,
    compareWith,
    markInteracted
  ]);

  return {
    dirty: dirty || pendingSources.length > 0 || removedSources.length > 0,
    pendingSources,
    addSources,
    removedSources,
    removeSource,
    added,
    recordAdded,
    changedThisSession,
    undoSession,
    markSaved,
    markEdited,
    rebaseline
  };
}
