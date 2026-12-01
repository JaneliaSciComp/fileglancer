import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { useViewEditState } from '@/hooks/useViewEditState';
import { makeFakeBridge } from '@/__tests__/mocks/fakeNeuroglancer';
import type { BridgeStatus } from '@/hooks/useNeuroglancerViewer';

const settle = () =>
  act(() => {
    vi.advanceTimersByTime(400);
  });

describe('useViewEditState', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('starts clean', () => {
    const { bridge } = makeFakeBridge({ layout: 'xy' });
    const { result } = renderHook(() => useViewEditState(bridge));
    expect(result.current.dirty).toBe(false);
  });

  it("ignores Neuroglancer's own changes before the first interaction", () => {
    const fake = makeFakeBridge({ layout: 'xy' });
    const { result } = renderHook(() => useViewEditState(fake.bridge));
    fake.change({ layout: 'xy', position: [1, 2, 3] }); // NG sets position as data loads
    settle();
    expect(result.current.dirty).toBe(false);
    // That change became the baseline: interacting without editing stays clean.
    act(() => fake.interact());
    fake.change({ layout: 'xy', position: [1, 2, 3] });
    settle();
    expect(result.current.dirty).toBe(false);
  });

  it('is dirty after the user changes the state, clean again if reverted', () => {
    const fake = makeFakeBridge({ layout: 'xy' });
    const { result } = renderHook(() => useViewEditState(fake.bridge));
    act(() => fake.interact());
    fake.change({ layout: '4panel' });
    settle();
    expect(result.current.dirty).toBe(true);
    fake.change({ layout: 'xy' });
    settle();
    expect(result.current.dirty).toBe(false);
  });

  it('undoSession returns the viewer to the state the tab loaded', () => {
    const fake = makeFakeBridge({ layout: 'xy' });
    const { result } = renderHook(() => useViewEditState(fake.bridge));
    // NG's own load-time change belongs to the loaded state.
    fake.change({ layout: 'xy', position: [1] });
    settle();
    act(() => fake.interact());
    fake.change({ layout: '4panel' });
    settle();
    act(() => result.current.markSaved({ layout: '4panel' }));
    fake.change({ layout: '3d' });
    settle();
    act(() => result.current.undoSession());
    expect(fake.bridge.getState()).toEqual({ layout: 'xy', position: [1] });
    // It differs from the saved state, so autosave writes it.
    expect(result.current.dirty).toBe(true);
    settle();
    expect(result.current.dirty).toBe(true);
  });

  it('changedThisSession stays true across saves', () => {
    const fake = makeFakeBridge({ layout: 'xy' });
    const { result } = renderHook(() => useViewEditState(fake.bridge));
    expect(result.current.changedThisSession).toBe(false);
    act(() => fake.interact());
    fake.change({ layout: '4panel' });
    settle();
    expect(result.current.changedThisSession).toBe(true);
    act(() => result.current.markSaved({ layout: '4panel' }));
    expect(result.current.dirty).toBe(false);
    expect(result.current.changedThisSession).toBe(true);
    act(() => result.current.rebaseline());
    expect(result.current.changedThisSession).toBe(true);
    act(() => result.current.undoSession());
    expect(result.current.changedThisSession).toBe(false);
  });

  it('markSaved makes the sent state the baseline', () => {
    const fake = makeFakeBridge({ layout: 'xy' });
    const { result } = renderHook(() => useViewEditState(fake.bridge));
    act(() => fake.interact());
    fake.change({ layout: '4panel' });
    settle();
    act(() => result.current.markSaved({ layout: '4panel' }));
    expect(result.current.dirty).toBe(false);
    fake.change({ layout: 'xy' });
    settle();
    expect(result.current.dirty).toBe(true);
  });

  it('markSaved keeps dirty when the state moved on after sending', () => {
    const fake = makeFakeBridge({ layout: 'xy' });
    const { result } = renderHook(() => useViewEditState(fake.bridge));
    act(() => fake.interact());
    fake.change({ layout: '4panel' });
    settle();
    const sent = fake.bridge.getState();
    fake.change({ layout: '3d' }); // camera kept moving during the PUT
    act(() => result.current.markSaved(sent));
    expect(result.current.dirty).toBe(true);
  });

  it('does nothing while the bridge is not ready', () => {
    const fake = makeFakeBridge({ layout: 'xy' });
    const subscribe = vi.spyOn(fake.bridge, 'subscribe');
    renderHook(() =>
      useViewEditState({ ...fake.bridge, status: 'unavailable' })
    );
    expect(subscribe).not.toHaveBeenCalled();
  });

  describe('when Neuroglancer reloads in the iframe', () => {
    function dirtyThenReload() {
      const fake = makeFakeBridge({ layout: 'xy' });
      const onChangesLost = vi.fn();
      const { result, rerender } = renderHook(
        ({ status }) =>
          useViewEditState({ ...fake.bridge, status }, onChangesLost),
        { initialProps: { status: 'ready' as BridgeStatus } }
      );
      act(() => fake.interact());
      fake.change({ layout: '4panel' });
      settle();
      expect(result.current.dirty).toBe(true);
      rerender({ status: 'loading' });
      return { fake, onChangesLost, result, rerender };
    }

    it('reports possibly lost changes and hides them while reloading', () => {
      const { onChangesLost, result } = dirtyThenReload();
      expect(onChangesLost).toHaveBeenCalledTimes(1);
      expect(result.current.dirty).toBe(false);
    });

    it('keeps edits that survived the reload unsaved', () => {
      const { result, rerender } = dirtyThenReload();
      // NG restores its own URL hash on reload, so the edit can survive.
      rerender({ status: 'ready' });
      expect(result.current.dirty).toBe(true);
    });

    it('is clean when the reload restored the saved state', () => {
      const { fake, result, rerender } = dirtyThenReload();
      fake.change({ layout: 'xy' });
      rerender({ status: 'ready' });
      expect(result.current.dirty).toBe(false);
    });

    it('says nothing when there were no unsaved changes', () => {
      const fake = makeFakeBridge({ layout: 'xy' });
      const onChangesLost = vi.fn();
      const { rerender } = renderHook(
        ({ status }) =>
          useViewEditState({ ...fake.bridge, status }, onChangesLost),
        { initialProps: { status: 'ready' as BridgeStatus } }
      );
      rerender({ status: 'loading' });
      expect(onChangesLost).not.toHaveBeenCalled();
    });
  });

  it('markEdited marks dirty without an in-viewer interaction', () => {
    const fake = makeFakeBridge({ layers: [] });
    const { result } = renderHook(() => useViewEditState(fake.bridge));
    act(() => {
      fake.bridge.setState({ layers: [{ name: 'added' }] });
      result.current.markEdited();
    });
    expect(result.current.dirty).toBe(true);
    // The throttled compare from setState's `changed` must not re-baseline it.
    settle();
    expect(result.current.dirty).toBe(true);
  });

  it('pending sources mark dirty until saved', () => {
    const fake = makeFakeBridge({ layers: [] });
    const { result } = renderHook(() => useViewEditState(fake.bridge));
    act(() => result.current.addSources(['k1', 'k1']));
    expect(result.current.pendingSources).toEqual(['k1']);
    expect(result.current.dirty).toBe(true);
    act(() => result.current.markSaved(fake.bridge.getState()));
    expect(result.current.pendingSources).toEqual([]);
    expect(result.current.dirty).toBe(false);
  });

  it('markSaved keeps sources the write did not carry', () => {
    const fake = makeFakeBridge({ layers: [] });
    const { result } = renderHook(() => useViewEditState(fake.bridge));
    act(() => result.current.addSources(['sent', 'later']));
    act(() => result.current.removeSource('gone'));
    act(() =>
      result.current.markSaved(fake.bridge.getState(), {
        pendingSources: ['sent'],
        removedSources: []
      })
    );
    expect(result.current.pendingSources).toEqual(['later']);
    expect(result.current.removedSources).toEqual(['gone']);
    expect(result.current.dirty).toBe(true);
  });

  it('removing a pending source drops it; removing a saved one waits for a write', () => {
    const fake = makeFakeBridge({ layers: [] });
    const { result } = renderHook(() => useViewEditState(fake.bridge));
    act(() => result.current.addSources(['new']));
    act(() => result.current.removeSource('new'));
    expect(result.current.pendingSources).toEqual([]);
    expect(result.current.removedSources).toEqual([]);
    expect(result.current.dirty).toBe(false);

    act(() => result.current.removeSource('saved'));
    expect(result.current.removedSources).toEqual(['saved']);
    expect(result.current.dirty).toBe(true);
    act(() => result.current.markSaved(fake.bridge.getState()));
    expect(result.current.removedSources).toEqual([]);
    expect(result.current.dirty).toBe(false);
  });
});
