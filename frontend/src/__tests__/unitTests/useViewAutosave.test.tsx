import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { StaleViewError } from '@/queries/viewQueries';
import type { View } from '@/queries/viewQueries';
import { useViewEditState } from '@/hooks/useViewEditState';
import { useViewAutosave } from '@/hooks/useViewAutosave';
import { makeFakeBridge } from '@/__tests__/mocks/fakeNeuroglancer';
import type { NeuroglancerBridge } from '@/hooks/useNeuroglancerViewer';

const put = vi.hoisted(() => vi.fn());
const list = vi.hoisted(() => ({ isFetching: false, refetch: vi.fn() }));
vi.mock('@/contexts/ViewsContext', () => ({
  useViewsContext: () => ({
    updateViewMutation: { mutateAsync: put },
    allViewsQuery: { isFetching: list.isFetching, refetch: list.refetch }
  })
}));

const VIEW = { short_key: 'sk', state_version: 0 } as View;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(
  options: { view?: View; status?: NeuroglancerBridge['status'] } = {}
) {
  const fake = makeFakeBridge({ layout: 'xy' });
  const bridge = { ...fake.bridge, status: options.status ?? 'ready' };
  const view = 'view' in options ? options.view : VIEW;
  const { result, unmount } = renderHook(() => {
    const editState = useViewEditState(bridge);
    return {
      editState,
      autosave: useViewAutosave({ view, bridge, editState })
    };
  });
  /** A user edit, then the edit-state compare throttle. */
  const edit = (layout: string) => {
    act(() => fake.interact());
    act(() => fake.change({ layout }));
    act(() => {
      vi.advanceTimersByTime(300);
    });
  };
  return { fake, bridge, result, edit, unmount };
}

/** Lets awaited promises settle under fake timers. */
const flushPromises = () => act(async () => {});

describe('useViewAutosave', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    list.isFetching = false;
    put.mockReset();
    put.mockImplementation(async () => ({ state_version: 1 }));
  });
  afterEach(() => vi.useRealTimers());

  it('writes 2000 ms after the last change with the current version', async () => {
    const { edit } = setup();
    edit('4panel');
    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(put).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(put).toHaveBeenCalledWith({
      short_key: 'sk',
      ng_state: { layout: '4panel' },
      state_version: 0
    });
  });

  it('restarts the wait on every change', () => {
    const { fake, edit } = setup();
    edit('4panel');
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    act(() => fake.change({ layout: '3d' }));
    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(put).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({ ng_state: { layout: '3d' } })
    );
  });

  it('uses the returned version on the next write', async () => {
    const { edit, result } = setup();
    edit('4panel');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    await flushPromises();
    expect(result.current.autosave.status).toBe('saved');
    expect(result.current.editState.dirty).toBe(false);
    put.mockImplementation(async () => ({ state_version: 2 }));
    edit('3d');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[1][0]).toMatchObject({
      ng_state: { layout: '3d' },
      state_version: 1
    });
  });

  it('never overlaps writes and stores the latest state', async () => {
    const first = deferred<Partial<View>>();
    put.mockImplementationOnce(() => first.promise);
    const { fake, edit, result } = setup();
    edit('A');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(put).toHaveBeenCalledTimes(1);
    expect(result.current.autosave.status).toBe('saving');

    // Change B lands while A is still in flight.
    act(() => fake.change({ layout: 'B' }));
    act(() => {
      vi.advanceTimersByTime(2300);
    });
    await flushPromises();
    expect(put).toHaveBeenCalledTimes(1);

    put.mockImplementationOnce(async () => ({ state_version: 2 }));
    await act(async () => first.resolve({ state_version: 1 }));
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[1][0]).toMatchObject({
      ng_state: { layout: 'B' },
      state_version: 1
    });
    await flushPromises();
    expect(result.current.autosave.status).toBe('saved');
    expect(result.current.editState.dirty).toBe(false);
    expect(fake.bridge.getState()).toEqual({ layout: 'B' });
  });

  it('keeps an unsupported source added during a write for the next write', async () => {
    const first = deferred<Partial<View>>();
    put.mockImplementationOnce(() => first.promise);
    const { edit, result } = setup();
    edit('A');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    act(() => result.current.editState.addSources(['k1']));
    await act(async () => first.resolve({ state_version: 1 }));
    expect(result.current.editState.pendingSources).toEqual(['k1']);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    await flushPromises();
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[1][0]).toMatchObject({
      unsupported_sharing_keys: ['k1'],
      state_version: 1
    });
  });

  it('retries with the latest state after a failed write', async () => {
    put.mockImplementationOnce(async () => {
      throw new Error('offline');
    });
    const { edit, result } = setup();
    edit('A');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    await flushPromises();
    expect(result.current.autosave.status).toBe('error');
    expect(result.current.autosave.error).toBe('offline');
    // Nothing is lost locally: the change is still unsaved.
    expect(result.current.editState.dirty).toBe(true);

    edit('B');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[1][0]).toMatchObject({
      ng_state: { layout: 'B' },
      state_version: 0
    });
    await flushPromises();
    expect(result.current.autosave.status).toBe('saved');
    expect(result.current.autosave.error).toBeNull();
  });

  it('stops for good on StaleViewError', async () => {
    put.mockImplementationOnce(async () => {
      throw new StaleViewError();
    });
    const { edit, result } = setup();
    edit('A');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    await flushPromises();
    expect(result.current.autosave.status).toBe('stale');
    edit('B');
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    await expect(result.current.autosave.flush()).rejects.toBeInstanceOf(
      StaleViewError
    );
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a non-owner or an unavailable bridge', async () => {
    for (const options of [
      { view: undefined },
      { status: 'unavailable' as const }
    ]) {
      const { edit, result } = setup(options);
      edit('A');
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      await act(() => result.current.autosave.flush());
      expect(result.current.autosave.status).toBe('idle');
    }
    expect(put).not.toHaveBeenCalled();
  });

  it('flush writes immediately and resolves when stored', async () => {
    const write = deferred<Partial<View>>();
    put.mockImplementationOnce(() => write.promise);
    const { edit, result } = setup();
    edit('A');
    let done = false;
    let flushed!: Promise<void>;
    act(() => {
      flushed = result.current.autosave.flush().then(() => {
        done = true;
      });
    });
    await flushPromises();
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({ ng_state: { layout: 'A' } })
    );
    expect(done).toBe(false);
    await act(async () => write.resolve({ state_version: 1 }));
    await act(() => flushed);
    expect(done).toBe(true);
    // The debounce timer it replaced does not write again.
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('flush rejects when the write fails', async () => {
    put.mockImplementationOnce(async () => {
      throw new Error('offline');
    });
    const { edit, result } = setup();
    edit('A');
    await act(() =>
      expect(result.current.autosave.flush()).rejects.toThrow('offline')
    );
  });

  it('adoptVersion sends the adopted version on the next write', async () => {
    const { edit, result } = setup();
    act(() => result.current.autosave.adoptVersion(7));
    edit('A');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({ state_version: 7 })
    );
  });

  it('refreshVersion adopts the version in the refetched Views list', async () => {
    list.refetch.mockResolvedValue({
      data: [
        { short_key: 'other', state_version: 9 },
        { ...VIEW, state_version: 5 }
      ]
    });
    const { edit, result } = setup();
    await act(() => result.current.autosave.refreshVersion());
    edit('A');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({ state_version: 5 })
    );
  });

  it('takes its version only once the Views list is not fetching', async () => {
    // A list mid-refetch can still hold a version from before a change
    // this tab made (a restore, a remove) on the server.
    list.isFetching = true;
    const fake = makeFakeBridge({ layout: 'xy' });
    const { rerender, unmount } = renderHook(
      ({ view }: { view: View }) => {
        const editState = useViewEditState(fake.bridge);
        return useViewAutosave({ view, bridge: fake.bridge, editState });
      },
      { initialProps: { view: VIEW } }
    );
    act(() => fake.interact());
    act(() => fake.change({ layout: 'A' }));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(put).not.toHaveBeenCalled();
    list.isFetching = false;
    rerender({ view: { ...VIEW, state_version: 4 } });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({ ng_state: { layout: 'A' }, state_version: 4 })
    );
    await flushPromises();
    unmount();
  });

  it('writes nothing on unmount before it has a version', () => {
    list.isFetching = true;
    const { edit, unmount } = setup();
    edit('A');
    unmount();
    expect(put).not.toHaveBeenCalled();
  });

  it('sends the pending state with a keepalive PUT on pagehide', () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}'));
    const { edit } = setup();
    edit('A');
    window.dispatchEvent(new Event('pagehide'));
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/neuroglancer/views/sk',
      expect.objectContaining({ method: 'PUT', keepalive: true })
    );
    const body = JSON.parse(fetchSpy.mock.calls[0][1]!.body as string);
    expect(body).toEqual({ ng_state: { layout: 'A' }, state_version: 0 });
    fetchSpy.mockRestore();
  });

  it('adopts the version the pagehide write returns, for a page that comes back', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{"state_version": 6}'));
    const { fake, edit } = setup();
    edit('A');
    window.dispatchEvent(new Event('pagehide'));
    await flushPromises();
    act(() => fake.change({ layout: 'B' }));
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({ ng_state: { layout: 'B' }, state_version: 6 })
    );
    fetchSpy.mockRestore();
  });

  const leaves = () => {
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    return !leave.defaultPrevented;
  };

  it('lets the page close when the pagehide write can store the change', () => {
    const { edit } = setup();
    expect(leaves()).toBe(true);
    edit('A');
    expect(leaves()).toBe(true);
  });

  it('asks to stay when the pending change is too big for a keepalive write', () => {
    const { edit } = setup();
    edit('x'.repeat(70 * 1024));
    expect(leaves()).toBe(false);
  });

  it('asks to stay when a change is pending behind a write in flight', async () => {
    const first = deferred<{ state_version: number }>();
    put.mockReturnValueOnce(first.promise);
    const { fake, edit } = setup();
    edit('A');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    // The write in flight carries everything: closing loses nothing.
    expect(leaves()).toBe(true);
    act(() => fake.change({ layout: 'B' }));
    expect(leaves()).toBe(false);
    first.resolve({ state_version: 1 });
    await flushPromises();
  });

  it('writes the pending state when the viewer unmounts', () => {
    const { edit, unmount } = setup();
    edit('A');
    unmount();
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({ ng_state: { layout: 'A' }, state_version: 0 })
    );
  });

  it('writes nothing on unmount when nothing is pending', () => {
    const { unmount } = setup();
    unmount();
    expect(put).not.toHaveBeenCalled();
  });

  it('sends nothing on pagehide when nothing is pending', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    setup();
    window.dispatchEvent(new Event('pagehide'));
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
