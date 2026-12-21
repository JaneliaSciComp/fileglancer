import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

// Stub the low-level fetch/url utils so the queries never hit the network.
const sendFetchRequest = vi.fn();
const buildUrl = vi.fn(
  (base: string, seg: string | null) => `${base}${seg ?? ''}`
);
vi.mock('@/utils', () => ({
  sendFetchRequest: (...args: unknown[]) => sendFetchRequest(...args),
  buildUrl: (...args: Parameters<typeof buildUrl>) => buildUrl(...args)
}));

import {
  useViewsQuery,
  useCreateViewMutation,
  useUpdateViewMutation,
  useCreateViewSnapshotMutation,
  useRenameViewSnapshotMutation,
  useDeleteViewSnapshotMutation,
  useRestoreViewSnapshotMutation,
  useRemoveViewSourcesMutation,
  StaleViewError,
  isScratchView,
  scratchExpiry,
  defaultSnapshotName,
  viewQueryKeys
} from '@/queries/viewQueries';

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe('viewQueries', () => {
  beforeEach(() => {
    sendFetchRequest.mockReset();
  });

  it('has a stable query-key factory', () => {
    expect(viewQueryKeys.list()).toEqual(['views', 'list']);
  });

  it('unwraps the { views } envelope from the list endpoint', async () => {
    sendFetchRequest.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        views: [{ short_key: 'k1', name: 'A', layers: [] }]
      })
    });
    const { result } = renderHook(() => useViewsQuery(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toHaveLength(1);
    expect(result.current.data?.[0].short_key).toBe('k1');
    expect(sendFetchRequest).toHaveBeenCalledWith(
      '/api/neuroglancer/views',
      'GET',
      undefined,
      expect.objectContaining({ signal: expect.anything() })
    );
  });

  it('treats a 404 list as an empty array (no error)', async () => {
    sendFetchRequest.mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({})
    });
    const { result } = renderHook(() => useViewsQuery(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });

  it("seeds the new View's state query on create, so the draft viewer never shows Loading", async () => {
    const ng_state = { layers: [{ name: 'L0' }] };
    sendFetchRequest.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ short_key: 'k1', read_key: 'r1', ng_state })
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } }
    });
    const { result } = renderHook(() => useCreateViewMutation(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      )
    });
    await result.current.mutateAsync({ name: 'A', ng_state, layers: [] });
    expect(client.getQueryData(viewQueryKeys.state('r1'))).toEqual(ng_state);
  });

  describe('useUpdateViewMutation invalidation', () => {
    // A name-only rename must not invalidate the state query: the embedded
    // viewer's active viewQueryKeys.state(readKey) query would refetch,
    // changing the iframe src and reloading Neuroglancer.
    it('invalidates only the list on a name-only rename', async () => {
      sendFetchRequest.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ short_key: 'k1', read_key: 'r1', name: 'New' })
      });
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } }
      });
      const invalidateQueries = vi.spyOn(client, 'invalidateQueries');
      const { result } = renderHook(() => useUpdateViewMutation(), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        )
      });
      await result.current.mutateAsync({ short_key: 'k1', name: 'New' });
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: viewQueryKeys.list()
      });
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: viewQueryKeys.forDataLinkAll()
      });
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: viewQueryKeys.forDatasetAll()
      });
      expect(invalidateQueries).not.toHaveBeenCalledWith({
        queryKey: viewQueryKeys.state('r1')
      });
    });

    it('sets the state query data instead of refetching when ng_state changes', async () => {
      const ng_state = { layers: [] };
      sendFetchRequest.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ short_key: 'k1', read_key: 'r1', ng_state })
      });
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } }
      });
      const invalidateQueries = vi.spyOn(client, 'invalidateQueries');
      const { result } = renderHook(() => useUpdateViewMutation(), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        )
      });
      await result.current.mutateAsync({
        short_key: 'k1',
        ng_state: {},
        state_version: 3
      });
      expect(sendFetchRequest).toHaveBeenCalledWith(expect.any(String), 'PUT', {
        ng_state: {},
        state_version: 3
      });
      expect(invalidateQueries).not.toHaveBeenCalledWith({
        queryKey: viewQueryKeys.state('r1')
      });
      expect(client.getQueryData(viewQueryKeys.state('r1'))).toEqual(ng_state);
    });

    it('an autosave write refetches no View list and puts the returned View in the list', async () => {
      const saved = { short_key: 'k1', read_key: 'r1', state_version: 4 };
      sendFetchRequest.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => saved
      });
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } }
      });
      client.setQueryData(viewQueryKeys.list(), [
        { short_key: 'k1', state_version: 3 },
        { short_key: 'k2', state_version: 0 }
      ]);
      const invalidateQueries = vi.spyOn(client, 'invalidateQueries');
      const { result } = renderHook(() => useUpdateViewMutation(), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        )
      });
      await result.current.mutateAsync({
        short_key: 'k1',
        ng_state: {},
        state_version: 3
      });
      // "Appears in Views" must follow datasets the write added or removed.
      expect(invalidateQueries.mock.calls.map(([f]) => f?.queryKey)).toEqual([
        viewQueryKeys.forDataLinkAll(),
        viewQueryKeys.forDatasetAll()
      ]);
      expect(client.getQueryData(viewQueryKeys.list())).toEqual([
        saved,
        { short_key: 'k2', state_version: 0 }
      ]);
    });

    it('moves the written View to the top of the cached list', async () => {
      const saved = {
        short_key: 'k1',
        read_key: 'r1',
        updated_at: '2026-12-02T00:00:00'
      };
      sendFetchRequest.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => saved
      });
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } }
      });
      const k2 = { short_key: 'k2', updated_at: '2026-12-01T00:00:00' };
      client.setQueryData(viewQueryKeys.list(), [
        k2,
        { short_key: 'k1', updated_at: '2026-11-01T00:00:00' }
      ]);
      const { result } = renderHook(() => useUpdateViewMutation(), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        )
      });
      await result.current.mutateAsync({
        short_key: 'k1',
        ng_state: {},
        state_version: 3
      });
      expect(client.getQueryData(viewQueryKeys.list())).toEqual([saved, k2]);
    });

    it('throws StaleViewError on 409', async () => {
      sendFetchRequest.mockResolvedValue({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        json: async () => ({ error: 'View changed elsewhere' })
      });
      const { result } = renderHook(() => useUpdateViewMutation(), {
        wrapper
      });
      await expect(
        result.current.mutateAsync({ short_key: 'k1', state_version: 1 })
      ).rejects.toBeInstanceOf(StaleViewError);
    });
  });

  describe('snapshot helpers', () => {
    const snap = {
      key: 's1',
      name: 'S',
      created_at: '2026-11-28T00:00:00Z',
      broken: false
    };
    it('isScratchView is true only without snapshots', () => {
      expect(isScratchView({ snapshots: [] })).toBe(true);
      expect(isScratchView({ snapshots: [snap] })).toBe(false);
    });
    it('scratchExpiry is updated_at plus 30 days', () => {
      expect(
        scratchExpiry({ updated_at: '2026-11-28T00:00:00Z' }).toISOString()
      ).toBe('2026-12-28T00:00:00.000Z');
    });
    it('scratchExpiry reads a timestamp with no zone as UTC', () => {
      expect(
        scratchExpiry({
          updated_at: '2026-12-02T20:18:43.439127'
        }).toISOString()
      ).toBe('2027-01-01T20:18:43.439Z');
    });
    it('defaultSnapshotName formats local time', () => {
      expect(defaultSnapshotName(new Date(2026, 10, 12, 14, 32))).toBe(
        'Snapshot 2026-11-12 14:32'
      );
    });
  });

  describe('snapshot mutations', () => {
    function setup(json: unknown) {
      sendFetchRequest.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => json
      });
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } }
      });
      const invalidateQueries = vi.spyOn(client, 'invalidateQueries');
      const w = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
      return { client, invalidateQueries, w };
    }
    function expectInvalidated(
      spy: ReturnType<typeof setup>['invalidateQueries']
    ) {
      for (const queryKey of [
        viewQueryKeys.list(),
        viewQueryKeys.forDataLinkAll(),
        viewQueryKeys.forDatasetAll()
      ]) {
        expect(spy).toHaveBeenCalledWith({ queryKey });
      }
      expect(spy).not.toHaveBeenCalledWith({
        queryKey: viewQueryKeys.state('r1')
      });
    }

    it('creates a snapshot', async () => {
      const { invalidateQueries, w } = setup({ key: 's1' });
      const { result } = renderHook(() => useCreateViewSnapshotMutation(), {
        wrapper: w
      });
      await result.current.mutateAsync({
        short_key: 'k1',
        name: 'N',
        ng_state: { a: 1 },
        source_key: 'src'
      });
      expect(sendFetchRequest).toHaveBeenCalledWith(
        '/api/neuroglancer/views/k1/snapshots',
        'POST',
        { name: 'N', ng_state: { a: 1 }, source_key: 'src' },
        undefined
      );
      expectInvalidated(invalidateQueries);
    });

    it('renames a snapshot', async () => {
      const { invalidateQueries, w } = setup({ key: 's1' });
      const { result } = renderHook(() => useRenameViewSnapshotMutation(), {
        wrapper: w
      });
      await result.current.mutateAsync({
        short_key: 'k1',
        key: 's1',
        name: 'N'
      });
      expect(sendFetchRequest).toHaveBeenCalledWith(
        '/api/neuroglancer/views/k1/snapshots/s1',
        'PUT',
        { name: 'N' },
        undefined
      );
      expectInvalidated(invalidateQueries);
    });

    it('deletes a snapshot', async () => {
      const { invalidateQueries, w } = setup({});
      const { result } = renderHook(() => useDeleteViewSnapshotMutation(), {
        wrapper: w
      });
      await result.current.mutateAsync({ short_key: 'k1', key: 's1' });
      expect(sendFetchRequest).toHaveBeenCalledWith(
        '/api/neuroglancer/views/k1/snapshots/s1',
        'DELETE',
        undefined,
        undefined
      );
      expectInvalidated(invalidateQueries);
    });

    it('restores a snapshot', async () => {
      const { invalidateQueries, w } = setup({ short_key: 'k1' });
      const { result } = renderHook(() => useRestoreViewSnapshotMutation(), {
        wrapper: w
      });
      await result.current.mutateAsync({ short_key: 'k1', key: 's1' });
      expect(sendFetchRequest).toHaveBeenCalledWith(
        '/api/neuroglancer/views/k1/snapshots/s1/restore',
        'POST',
        undefined,
        undefined
      );
      expectInvalidated(invalidateQueries);
    });

    // The viewer opened next takes its version from this list.
    it('puts the restored View in the cached list and state', async () => {
      const restored = {
        short_key: 'k1',
        read_key: 'r1',
        ng_state: { restored: true },
        state_version: 6
      };
      const { client, w } = setup(restored);
      client.setQueryData(viewQueryKeys.list(), [
        { short_key: 'k1', state_version: 5 }
      ]);
      const { result } = renderHook(() => useRestoreViewSnapshotMutation(), {
        wrapper: w
      });
      await result.current.mutateAsync({ short_key: 'k1', key: 's1' });
      expect(client.getQueryData(viewQueryKeys.list())).toEqual([restored]);
      expect(client.getQueryData(viewQueryKeys.state('r1'))).toEqual({
        restored: true
      });
    });

    it('remove-sources puts the updated View in the cached list', async () => {
      const updated = {
        short_key: 'k1',
        read_key: 'r1',
        ng_state: { layers: [] },
        state_version: 2
      };
      const { client, w } = setup(updated);
      client.setQueryData(viewQueryKeys.list(), [
        { short_key: 'k1', state_version: 1 }
      ]);
      const { result } = renderHook(() => useRemoveViewSourcesMutation(), {
        wrapper: w
      });
      await result.current.mutateAsync({
        short_key: 'k1',
        sources: [{ fsp_name: 'fsp', path: 'a.zarr' }]
      });
      expect(client.getQueryData(viewQueryKeys.list())).toEqual([updated]);
    });
  });
});
