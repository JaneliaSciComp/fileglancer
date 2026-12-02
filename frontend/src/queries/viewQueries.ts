import toast from 'react-hot-toast';
import {
  useQuery,
  useMutation,
  useQueryClient,
  QueryClient,
  UseQueryResult,
  UseMutationResult
} from '@tanstack/react-query';

import { sendFetchRequest, buildUrl } from '@/utils';
import {
  getResponseJsonOrError,
  sendRequestAndThrowForNotOk,
  throwResponseNotOkError
} from './queryUtils';

export type ViewLayer = {
  layer_index: number;
  data_link_id: number | null;
  channel: string | null;
  opts: Record<string, unknown> | null;
  broken: boolean;
  fsp_name: string | null;
  path: string | null;
  sharing_key: string | null;
  url_prefix: string | null;
};

export type ViewSummary = { short_key: string; name: string };

type ViewSummaryResponse = { views?: ViewSummary[] };

/** A broken layer can be relinked once its dead Data Link key and prefix are known. */
export function isRelinkableLayer<
  L extends Pick<ViewLayer, 'broken' | 'sharing_key' | 'url_prefix'>
>(layer: L): layer is L & { sharing_key: string; url_prefix: string } {
  return (
    layer.broken && layer.sharing_key !== null && layer.url_prefix !== null
  );
}

/** Shared by Data Link creation and explicit relink. */
export function toastRelinked(views: ViewSummary[]): void {
  if (views.length === 0) {
    return;
  }
  toast.success(
    `Relinked ${views.length} broken View${views.length === 1 ? '' : 's'}`
  );
}

export type ViewSnapshot = {
  key: string;
  name: string;
  created_at: string;
  broken: boolean;
};

export type View = {
  short_key: string;
  read_key: string;
  name: string;
  ng_state: Record<string, unknown>;
  sharing_mode: 'private' | 'read';
  owner: string;
  created_at: string;
  updated_at: string;
  layers: ViewLayer[];
  snapshots: ViewSnapshot[];
  state_version: number;
};

export const SCRATCH_VIEW_MAX_AGE_DAYS = 30;

/** A scratch View has no snapshots, so the server purges it after a while. */
export function isScratchView(view: Pick<View, 'snapshots'>): boolean {
  return view.snapshots.length === 0;
}

export function scratchExpiry(view: Pick<View, 'updated_at'>): Date {
  // The server sends UTC with no zone, which Date would read as local time.
  const iso = view.updated_at;
  const d = new Date(/Z$|[+-]\d{2}:\d{2}$/.test(iso) ? iso : iso + 'Z');
  d.setUTCDate(d.getUTCDate() + SCRATCH_VIEW_MAX_AGE_DAYS);
  return d;
}

/** 'Snapshot YYYY-MM-DD HH:MM' in local time. */
export function defaultSnapshotName(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `Snapshot ${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}`;
}

/** Thrown when an update carried a stale state_version (HTTP 409). */
export class StaleViewError extends Error {
  constructor() {
    super('View changed elsewhere');
    this.name = 'StaleViewError';
  }
}

export type ViewLayerInput = {
  sharing_key: string | null;
  layer_index: number;
  channel: string | null;
  opts: Record<string, unknown> | null;
};

export type ViewCreateRequest = {
  name: string;
  ng_state: Record<string, unknown>;
  sharing_mode?: 'private' | 'read';
  layers: ViewLayerInput[];
  snapshot_name?: string;
};

export type ViewUpdateRequest = {
  name?: string;
  ng_state?: Record<string, unknown>;
  unsupported_sharing_keys?: string[];
  removed_unsupported_sharing_keys?: string[];
  state_version?: number;
};

/**
 * Raw API envelope from GET /api/neuroglancer/views
 */
type ViewsResponse = {
  views?: View[];
};

// Query key factory for Views
export const viewQueryKeys = {
  all: ['views'] as const,
  list: () => ['views', 'list'] as const,
  forDataLink: (sharingKey: string) =>
    ['views', 'forDataLink', sharingKey] as const,
  forDataLinkAll: () => ['views', 'forDataLink'] as const,
  forDataset: (fspName: string, path: string) =>
    ['views', 'forDataset', fspName, path] as const,
  forDatasetAll: () => ['views', 'forDataset'] as const,
  relinkable: (fspName: string, path: string) =>
    ['views', 'relinkable', fspName, path] as const,
  state: (readKey: string) => ['views', 'state', readKey] as const
};

/**
 * Sort Views by date (newest updated first)
 */
function sortViewsByDate(views: View[]): View[] {
  return views.sort(
    (a, b) =>
      new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
  );
}

/**
 * Fetches all Views for the current user from the backend
 * Returns empty array if no views exist (404)
 */
const fetchViews = async (signal?: AbortSignal): Promise<View[]> => {
  const response = await sendFetchRequest(
    '/api/neuroglancer/views',
    'GET',
    undefined,
    { signal }
  );
  const data = (await getResponseJsonOrError(response)) as ViewsResponse;

  if (response.ok) {
    if (data?.views) {
      return sortViewsByDate(data.views);
    } else {
      return [];
    }
  }

  // Handle error responses
  if (response.status === 404) {
    // Not an error, just no views available
    return [];
  } else {
    throwResponseNotOkError(response, data);
  }
};

/**
 * Fetches the Views (owned by the current user) that depend on a Data Link.
 * Returns [] on 404. Mirrors fetchViews: manual status branch so a 404 is not
 * an error and the {error} envelope is not required.
 */
const fetchViewsForDataLink = async (
  sharingKey: string,
  signal?: AbortSignal
): Promise<View[]> => {
  const url = buildUrl('/api/proxied-path', `${sharingKey}/views`);
  const response = await sendFetchRequest(url, 'GET', undefined, { signal });
  const data = (await getResponseJsonOrError(response)) as ViewsResponse;

  if (response.ok) {
    return data?.views ?? [];
  }
  if (response.status === 404) {
    return [];
  }
  throwResponseNotOkError(response, data);
};

/**
 * Fetches a View's raw Neuroglancer state by its public read key.
 * Mirrors fetchViews' manual status branch: 404 (unknown/removed key) → null,
 * not an error, so the embedded viewer can render a "View not found" state.
 * The endpoint (GET /ngview/{key}) returns the bare ng_state object, unwrapped.
 */
const fetchViewState = async (
  readKey: string,
  signal?: AbortSignal
): Promise<Record<string, unknown> | null> => {
  const url = buildUrl('/ngview/', readKey, null);
  const response = await sendFetchRequest(url, 'GET', undefined, { signal });
  if (response.status === 404) {
    return null;
  }
  const data = await getResponseJsonOrError(response);
  if (!response.ok) {
    throwResponseNotOkError(response, data);
  }
  return data as Record<string, unknown>;
};

/**
 * Query hook for fetching all Views belonging to the current user
 *
 * @returns Query result with all Views
 */
export function useViewsQuery(): UseQueryResult<View[], Error> {
  return useQuery<View[], Error>({
    queryKey: viewQueryKeys.list(),
    queryFn: ({ signal }) => fetchViews(signal)
  });
}

/**
 * Query hook for the Views that depend on a given Data Link (by sharing key).
 * Disabled until a sharing key is provided.
 */
export function useViewsForDataLinkQuery(
  sharingKey?: string
): UseQueryResult<View[], Error> {
  return useQuery<View[], Error>({
    queryKey: viewQueryKeys.forDataLink(sharingKey ?? ''),
    queryFn: ({ signal }) => fetchViewsForDataLink(sharingKey!, signal),
    enabled: !!sharingKey
  });
}

/**
 * Query hook for the Views with a working layer on a dataset, matched by
 * (fspName, path), so datasets without a Data Link are covered. Disabled
 * until both are provided.
 */
export function useViewsForDatasetQuery(
  fspName?: string,
  path?: string
): UseQueryResult<View[], Error> {
  return useQuery<View[], Error>({
    queryKey: viewQueryKeys.forDataset(fspName ?? '', path ?? ''),
    queryFn: async ({ signal }) => {
      const url = buildUrl('/api/neuroglancer/views/for-dataset', null, {
        fsp_name: fspName!,
        path: path!
      });
      const data = (await sendRequestAndThrowForNotOk(url, 'GET', undefined, {
        signal
      })) as ViewsResponse;
      return data.views ?? [];
    },
    // path '' is the FSP root, so test for undefined, not falsiness
    enabled: fspName !== undefined && path !== undefined
  });
}

export function useRelinkableViewsQuery(
  fspName?: string,
  path?: string
): UseQueryResult<ViewSummary[], Error> {
  return useQuery<ViewSummary[], Error>({
    queryKey: viewQueryKeys.relinkable(fspName ?? '', path ?? ''),
    queryFn: async () => {
      const url = buildUrl('/api/neuroglancer/views/relinkable', null, {
        fsp_name: fspName!,
        path: path!
      });
      const data = (await sendRequestAndThrowForNotOk(
        url,
        'GET'
      )) as ViewSummaryResponse;
      return data.views ?? [];
    },
    // path '' is the FSP root, so test for undefined, not falsiness
    enabled: fspName !== undefined && path !== undefined
  });
}

export function useRelinkViewsMutation(): UseMutationResult<
  ViewSummary[],
  Error,
  string
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (sharingKey: string) => {
      const data = (await sendRequestAndThrowForNotOk(
        '/api/neuroglancer/views/relink',
        'POST',
        { sharing_key: sharingKey }
      )) as ViewSummaryResponse;
      return data.views ?? [];
    },
    onSuccess: views => {
      toastRelinked(views);
      queryClient.invalidateQueries({ queryKey: viewQueryKeys.all });
    }
  });
}

/**
 * Query hook for a View's Neuroglancer state by read key. Disabled until a
 * read key is provided. Data is `null` when the key resolves to no View.
 */
export function useViewStateByReadKey(
  readKey?: string
): UseQueryResult<Record<string, unknown> | null, Error> {
  return useQuery<Record<string, unknown> | null, Error>({
    queryKey: viewQueryKeys.state(readKey ?? ''),
    queryFn: ({ signal }) => fetchViewState(readKey!, signal),
    enabled: !!readKey
  });
}

/**
 * Mutation hook for creating a View
 *
 * @returns Mutation result
 * @example
 * const mutation = useCreateViewMutation();
 * mutation.mutate({ name: 'my-view', ng_state: {...}, layers: [] });
 */
export function useCreateViewMutation(): UseMutationResult<
  View,
  Error,
  ViewCreateRequest
> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: ViewCreateRequest) => {
      const view = await sendRequestAndThrowForNotOk(
        '/api/neuroglancer/views',
        'POST',
        payload
      );
      return view as View;
    },
    onSuccess: view => {
      // Seed the new View's state so the viewer opens it without a fetch.
      queryClient.setQueryData(
        viewQueryKeys.state(view.read_key),
        view.ng_state
      );
      queryClient.invalidateQueries({
        queryKey: viewQueryKeys.all
      });
    }
  });
}

/**
 * Mutation hook for updating a View
 *
 * @returns Mutation result
 * @example
 * const mutation = useUpdateViewMutation();
 * mutation.mutate({ short_key: 'abc123', name: 'New Name' });
 */
export function useUpdateViewMutation(): UseMutationResult<
  View,
  Error,
  { short_key: string } & ViewUpdateRequest
> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      short_key,
      ...body
    }: { short_key: string } & ViewUpdateRequest) => {
      const url = buildUrl('/api/neuroglancer/views/', short_key, null);
      const response = await sendFetchRequest(url, 'PUT', body);
      const data = await getResponseJsonOrError(response);
      if (response.status === 409) {
        throw new StaleViewError();
      }
      if (!response.ok) {
        throwResponseNotOkError(response, data);
      }
      return data as View;
    },
    onSuccess: (view, variables) => {
      // Show the saved rows now: the viewer's Sources tab maps layers to
      // datasets through them, and Save just cleared the pending edits.
      // Set, don't refetch the state: under autosave a refetch is wasted
      // work, and unchanged data keeps the embedded viewer's iframe src stable.
      setCachedView(queryClient, view);
      // Prefix-matches every sharing key's forDataLink query, so AppearsInViews
      // and the Data Link delete dialog's dependentViewsQuery pick up the new
      // name or datasets too.
      // An autosave write (it carries state_version) runs every few seconds;
      // refetching every View with its full state each time is too costly.
      invalidateViewLists(queryClient, variables.state_version === undefined);
    }
  });
}

/**
 * Mutation hook for deleting a View
 *
 * @returns Mutation result
 * @example
 * const mutation = useDeleteViewMutation();
 * mutation.mutate('abc123');
 */
export function useDeleteViewMutation(): UseMutationResult<
  void,
  Error,
  string
> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (shortKey: string) => {
      const url = buildUrl('/api/neuroglancer/views/', shortKey, null);
      await sendRequestAndThrowForNotOk(url, 'DELETE');
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: viewQueryKeys.all
      });
    }
  });
}

/** Mutation hook for removing datasets (all their layers) from a View */
export function useRemoveViewSourcesMutation(): UseMutationResult<
  View,
  Error,
  { short_key: string; sources: { fsp_name: string; path: string }[] }
> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ short_key, sources }) => {
      const viewUrl = buildUrl('/api/neuroglancer/views/', short_key, null);
      const view = await sendRequestAndThrowForNotOk(
        viewUrl + '/remove-sources',
        'POST',
        { sources }
      );
      return view as View;
    },
    onSuccess: view => {
      setCachedView(queryClient, view);
      queryClient.invalidateQueries({
        queryKey: viewQueryKeys.all
      });
    }
  });
}

/**
 * Puts a View the server just returned into the cached list and state, so
 * the list never holds a state_version older than a response this tab has.
 */
function setCachedView(queryClient: QueryClient, view: View) {
  queryClient.setQueryData<View[]>(viewQueryKeys.list(), old =>
    // Re-sort: the write bumped updated_at, and the list is newest first
    old
      ? sortViewsByDate(
          old.map(v => (v.short_key === view.short_key ? view : v))
        )
      : old
  );
  queryClient.setQueryData(viewQueryKeys.state(view.read_key), view.ng_state);
}

function invalidateViewLists(queryClient: QueryClient, withList = true) {
  for (const queryKey of [
    ...(withList ? [viewQueryKeys.list()] : []),
    viewQueryKeys.forDataLinkAll(),
    viewQueryKeys.forDatasetAll()
  ]) {
    queryClient.invalidateQueries({ queryKey });
  }
}

function snapshotsUrl(shortKey: string, key?: string): string {
  const base = buildUrl('/api/neuroglancer/views/', shortKey, null);
  return `${base}/snapshots${key ? `/${key}` : ''}`;
}

export function useCreateViewSnapshotMutation(): UseMutationResult<
  ViewSnapshot,
  Error,
  {
    short_key: string;
    name: string;
    ng_state?: Record<string, unknown>;
    source_key?: string;
  }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ short_key, ...body }) =>
      (await sendRequestAndThrowForNotOk(
        snapshotsUrl(short_key),
        'POST',
        body
      )) as ViewSnapshot,
    onSuccess: () => invalidateViewLists(queryClient)
  });
}

export function useRenameViewSnapshotMutation(): UseMutationResult<
  ViewSnapshot,
  Error,
  { short_key: string; key: string; name: string }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ short_key, key, name }) =>
      (await sendRequestAndThrowForNotOk(snapshotsUrl(short_key, key), 'PUT', {
        name
      })) as ViewSnapshot,
    onSuccess: () => invalidateViewLists(queryClient)
  });
}

export function useDeleteViewSnapshotMutation(): UseMutationResult<
  void,
  Error,
  { short_key: string; key: string }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ short_key, key }) => {
      await sendRequestAndThrowForNotOk(snapshotsUrl(short_key, key), 'DELETE');
    },
    onSuccess: () => invalidateViewLists(queryClient)
  });
}

export function useRestoreViewSnapshotMutation(): UseMutationResult<
  View,
  Error,
  { short_key: string; key: string }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ short_key, key }) =>
      (await sendRequestAndThrowForNotOk(
        snapshotsUrl(short_key, key) + '/restore',
        'POST'
      )) as View,
    onSuccess: view => {
      setCachedView(queryClient, view);
      invalidateViewLists(queryClient);
    }
  });
}
