import { useMemo } from 'react';
import {
  useQuery,
  useMutation,
  useQueryClient,
  UseQueryResult,
  UseMutationResult
} from '@tanstack/react-query';

import { sendFetchRequest, buildUrl, makeMapKey } from '@/utils';
import type {
  FileSharePath,
  Zone,
  ZonesAndFileSharePathsMap
} from '@/shared.types';
import type {
  ZonePreference,
  FileSharePathPreference,
  FolderPreference,
  FolderFavorite,
  NeuroglancerButtonTarget,
  ViewerUrlSources
} from '@/contexts/PreferencesContext';
import {
  getResponseJsonOrError,
  sendRequestAndThrowForNotOk,
  throwResponseNotOkError
} from './queryUtils';

/**
 * A single Neuroglancer layer-cart entry (identity: fsp_name + path + channel).
 */
export type CartItem = {
  fsp_name: string;
  path: string;
  channel?: string;
  channelIndex?: number;
  label: string;
};

/**
 * Raw API response structure from /api/preference endpoint
 */
type PreferencesApiResponse = {
  path?: { value: ['linux_path'] | ['windows_path'] | ['mac_path'] };
  layout?: { value: string };
  hideDotFiles?: { value: boolean };
  areDataLinksAutomatic?: { value: boolean };
  dataLinkSubpathMode?: { value: string };
  disableNeuroglancerStateGeneration?: { value: boolean };
  disableHeuristicalLayerTypeDetection?: { value: boolean };
  useLegacyMultichannelApproach?: { value: boolean };
  viewerUrlSources?: { value: ViewerUrlSources };
  neuroglancerButtonTarget?: { value: NeuroglancerButtonTarget };
  isFilteredByGroups?: { value: boolean };
  showTutorial?: { value: boolean };
  createPolicy?: { value: 'group-writable' | null };
  defaultExtraArgs?: { value: string };
  apptainerCacheDir?: { value: string };
  zone?: { value: ZonePreference[] };
  fileSharePath?: { value: FileSharePathPreference[] };
  folder?: { value: FolderPreference[] };
  recentlyViewedFolders?: { value: FolderPreference[] };
  neuroglancerCart?: { value: CartItem[] };
};

/**
 * Transformed query data - what components consume
 */
export type PreferencesQueryData = {
  // Raw preference maps (used for mutation logic)
  zonePreferenceMap: Record<string, ZonePreference>;
  fileSharePathPreferenceMap: Record<string, FileSharePathPreference>;
  folderPreferenceMap: Record<string, FolderPreference>;

  // Transformed favorites (ready to use - no derivation needed in context)
  zoneFavorites: Zone[];
  fileSharePathFavorites: FileSharePath[];
  folderFavorites: FolderFavorite[];

  recentlyViewedFolders: FolderPreference[];
  pathPreference: ['linux_path'] | ['windows_path'] | ['mac_path'];
  layout: string;
  hideDotFiles: boolean;
  areDataLinksAutomatic: boolean;
  dataLinkSubpathMode: 'name' | 'full_path' | 'custom';
  disableNeuroglancerStateGeneration: boolean;
  disableHeuristicalLayerTypeDetection: boolean;
  useLegacyMultichannelApproach: boolean;
  viewerUrlSources: ViewerUrlSources;
  neuroglancerButtonTarget: NeuroglancerButtonTarget;
  isFilteredByGroups: boolean;
  showTutorial: boolean;
  defaultExtraArgs: string;
  apptainerCacheDir: string;
  createPolicy: 'group-writable' | null;
  neuroglancerCart: CartItem[];
};

/**
 * Payload for updating a single preference
 */
type UpdatePreferencePayload<T = unknown> = {
  key: string;
  value: T;
};

/**
 * Generic payload for updating list-based preferences
 * Handles both map-based (zone, fileSharePath, folder) and array-based (recentlyViewedFolders)
 */
type PreferenceListUpdatePayload =
  | {
      preferenceKey: 'zone' | 'fileSharePath' | 'folder';
      updatedMap: Record<
        string,
        ZonePreference | FileSharePathPreference | FolderPreference
      >;
    }
  | {
      preferenceKey: 'recentlyViewedFolders';
      updatedArray: FolderPreference[];
    };

// Query key factory for preferences
export const preferencesQueryKeys = {
  all: ['preferences'] as const,
  detail: (key: string) => [...preferencesQueryKeys.all, key] as const
};

/**
 * Fetches all preferences from the backend
 * Returns empty object if no preferences exist (404)
 */
const fetchPreferences = async (
  signal?: AbortSignal
): Promise<PreferencesApiResponse> => {
  const response = await sendFetchRequest('/api/preference', 'GET', undefined, {
    signal
  });
  const data = await getResponseJsonOrError(response);
  if (response.ok) {
    return data as PreferencesApiResponse;
  }
  if (response.status === 404) {
    return {}; // No preferences found, return empty object
  } else {
    throwResponseNotOkError(response, data);
  }
};

const createTransformPreferences = (
  zonesAndFspMap: ZonesAndFileSharePathsMap | undefined
) => {
  return (rawData: PreferencesApiResponse): PreferencesQueryData => {
    // Convert array of preferences to keyed map for efficient lookups
    const createPreferenceMap = <
      T extends {
        type: string;
        name?: string;
        fspName?: string;
        folderPath?: string;
      }
    >(
      items: T[] | undefined
    ): Record<string, T> => {
      if (!items) {
        return {};
      }
      return items.reduce(
        (acc, item) => {
          let key: string;
          if (item.type === 'zone' && item.name) {
            key = makeMapKey('zone', item.name);
          } else if (item.type === 'fsp' && item.name) {
            key = makeMapKey('fsp', item.name);
          } else if (
            item.type === 'folder' &&
            item.fspName &&
            item.folderPath
          ) {
            key = makeMapKey('folder', `${item.fspName}_${item.folderPath}`);
          } else {
            return acc;
          }
          acc[key] = item;
          return acc;
        },
        {} as Record<string, T>
      );
    };

    // Create preference maps
    const zonePreferenceMap = createPreferenceMap(rawData.zone?.value);
    const fileSharePathPreferenceMap = createPreferenceMap(
      rawData.fileSharePath?.value
    );
    const folderPreferenceMap = createPreferenceMap(rawData.folder?.value);

    // Transform zone preferences to Zone objects
    const zoneFavorites = zonesAndFspMap
      ? Object.keys(zonePreferenceMap)
          .map(key => zonesAndFspMap[key] as Zone)
          .filter(Boolean)
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];

    // Transform FSP preferences to FileSharePath objects
    const fileSharePathFavorites = zonesAndFspMap
      ? Object.keys(fileSharePathPreferenceMap)
          .map(key => zonesAndFspMap[key] as FileSharePath)
          .filter(Boolean)
          .sort((a, b) => a.storage.localeCompare(b.storage))
      : [];

    // Transform folder preferences to FolderFavorite objects
    const folderFavorites = zonesAndFspMap
      ? Object.values(folderPreferenceMap)
          .map(pref => {
            const fspKey = makeMapKey('fsp', pref.fspName);
            const fsp = zonesAndFspMap[fspKey] as FileSharePath;
            if (!fsp) {
              return null;
            }
            return {
              type: 'folder' as const,
              folderPath: pref.folderPath,
              fsp
            };
          })
          .filter((item): item is FolderFavorite => item !== null)
          .sort((a, b) => {
            const aLastSegment = a.folderPath.split('/').pop() || '';
            const bLastSegment = b.folderPath.split('/').pop() || '';
            return aLastSegment.localeCompare(bLastSegment);
          })
      : [];

    return {
      // Raw maps (for mutation logic)
      zonePreferenceMap,
      fileSharePathPreferenceMap,
      folderPreferenceMap,

      // Transformed favorites (ready to use)
      zoneFavorites,
      fileSharePathFavorites,
      folderFavorites,

      recentlyViewedFolders: rawData.recentlyViewedFolders?.value || [],
      pathPreference: rawData.path?.value || ['linux_path'],
      layout: rawData.layout?.value || '',
      hideDotFiles: rawData.hideDotFiles?.value || false,
      areDataLinksAutomatic: rawData.areDataLinksAutomatic?.value ?? false,
      dataLinkSubpathMode:
        (rawData.dataLinkSubpathMode?.value as
          | 'name'
          | 'full_path'
          | 'custom') ?? 'full_path',
      disableNeuroglancerStateGeneration:
        rawData.disableNeuroglancerStateGeneration?.value || false,
      disableHeuristicalLayerTypeDetection:
        rawData.disableHeuristicalLayerTypeDetection?.value || false,
      useLegacyMultichannelApproach:
        rawData.useLegacyMultichannelApproach?.value || false,
      viewerUrlSources: rawData.viewerUrlSources?.value || {},
      neuroglancerButtonTarget:
        rawData.neuroglancerButtonTarget?.value ?? 'views',
      isFilteredByGroups: rawData.isFilteredByGroups?.value ?? true,
      showTutorial: rawData.showTutorial?.value ?? true,
      defaultExtraArgs: rawData.defaultExtraArgs?.value || '',
      apptainerCacheDir: rawData.apptainerCacheDir?.value || '',
      // Any other stored value would be sent as a header the server rejects.
      createPolicy:
        rawData.createPolicy?.value === 'group-writable'
          ? 'group-writable'
          : null,
      // ponytail: cart lives in the generic preference blob (no new table/endpoint);
      // a table only if it ever needs indexing or cross-user sharing.
      neuroglancerCart: rawData.neuroglancerCart?.value ?? []
    };
  };
};

/**
 * Main query hook for fetching and transforming preferences
 *
 * @param zonesAndFspMap - Map of zones and file share paths (required for favorites transformation)
 * @returns Query result with transformed preferences data
 */
export function usePreferencesQuery(
  zonesAndFspMap: ZonesAndFileSharePathsMap | undefined
): UseQueryResult<PreferencesQueryData, Error> {
  const transformPreferences = useMemo(
    () => createTransformPreferences(zonesAndFspMap),
    [zonesAndFspMap]
  );

  return useQuery<PreferencesApiResponse, Error, PreferencesQueryData>({
    queryKey: preferencesQueryKeys.all,
    queryFn: ({ signal }) => fetchPreferences(signal),
    select: transformPreferences,
    enabled: !!zonesAndFspMap // Don't fetch until zones/FSPs are loaded
  });
}

/**
 * Generic mutation hook for updating any preference (other than "favorites"
 * and "recently viewed folders") in the backend
 *
 * @example
 * const mutation = useUpdatePreferenceMutation();
 * mutation.mutate({ key: 'hideDotFiles', value: true });
 */
export function useUpdatePreferenceMutation(): UseMutationResult<
  void,
  Error,
  UpdatePreferencePayload,
  { previousData?: PreferencesApiResponse }
> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async <T>({ key, value }: UpdatePreferencePayload<T>) => {
      const url = buildUrl('/api/preference/', key, null);
      await sendRequestAndThrowForNotOk(url, 'PUT', { value });
    },
    // Optimistic update for immediate UI feedback
    onMutate: async ({ key, value }) => {
      // Skip optimistic updates for layout - it doesn't need immediate cache update
      // since the panels library provides the visual feedback
      if (key === 'layout') {
        return { previousData: undefined };
      }

      // Cancel any outgoing refetches
      await queryClient.cancelQueries({ queryKey: preferencesQueryKeys.all });

      // Get the raw API response data (before transformation)
      const previousData = queryClient.getQueryData<PreferencesApiResponse>(
        preferencesQueryKeys.all
      );

      // Optimistically update the raw API response cache
      // Note: We're updating PreferencesApiResponse (raw), not PreferencesQueryData (transformed)
      queryClient.setQueryData<PreferencesApiResponse>(
        preferencesQueryKeys.all,
        old => {
          if (!old) {
            return old;
          }
          // Update the raw API response format which has { value: T } structure
          return {
            ...old,
            [key]: { value }
          };
        }
      );

      return { previousData };
    },
    // On error, rollback
    onError: (_err, _variables, context) => {
      if (context?.previousData) {
        queryClient.setQueryData(
          preferencesQueryKeys.all,
          context.previousData
        );
      }
    },
    // Mark as stale but don't force refetch - respect staleTime
    onSettled: () => {
      queryClient.invalidateQueries({
        queryKey: preferencesQueryKeys.all,
        refetchType: 'none'
      });
    }
  });
}

/**
 * Generic mutation hook for updating list-based preferences
 * Handles both map-based preferences (zone, fileSharePath, folder) and
 * array-based preferences (recentlyViewedFolders)
 *
 * @example
 * // For favorites (map-based)
 * const mutation = useUpdatePreferenceListMutation();
 * mutation.mutate({ preferenceKey: 'zone', updatedMap: { ... } });
 *
 * @example
 * // For recently viewed folders (array-based)
 * const mutation = useUpdatePreferenceListMutation();
 * mutation.mutate({ preferenceKey: 'recentlyViewedFolders', updatedArray: [...] });
 */
export function useUpdatePreferenceListMutation(): UseMutationResult<
  void,
  Error,
  PreferenceListUpdatePayload,
  { previousData?: PreferencesApiResponse }
> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: PreferenceListUpdatePayload) => {
      const { preferenceKey } = payload;

      // Determine the value to send based on payload type
      let value: unknown;
      if ('updatedMap' in payload) {
        // Map-based preference (zone, fileSharePath, folder)
        value = Object.values(payload.updatedMap);
      } else {
        // Array-based preference (recentlyViewedFolders)
        value = payload.updatedArray;
      }

      const url = buildUrl('/api/preference/', preferenceKey, null);
      await sendRequestAndThrowForNotOk(url, 'PUT', { value });
      return;
    },
    // Optimistic update for immediate UI feedback
    onMutate: async (payload: PreferenceListUpdatePayload) => {
      const { preferenceKey } = payload;

      // Cancel any outgoing refetches
      await queryClient.cancelQueries({ queryKey: preferencesQueryKeys.all });

      // Get the raw API response data (before transformation)
      const previousData = queryClient.getQueryData<PreferencesApiResponse>(
        preferencesQueryKeys.all
      );

      // Determine the value for cache update
      let value: unknown;
      if ('updatedMap' in payload) {
        value = Object.values(payload.updatedMap);
      } else {
        value = payload.updatedArray;
      }

      // Optimistically update the raw API response cache
      queryClient.setQueryData<PreferencesApiResponse>(
        preferencesQueryKeys.all,
        old => {
          if (!old) {
            return old;
          }
          return {
            ...old,
            [preferenceKey]: { value }
          };
        }
      );

      return { previousData };
    },
    // On error, rollback
    onError: (_err, _variables, context) => {
      if (context?.previousData) {
        queryClient.setQueryData(
          preferencesQueryKeys.all,
          context.previousData
        );
      }
    },
    // Mark as stale but don't force refetch - respect staleTime
    onSettled: () => {
      queryClient.invalidateQueries({
        queryKey: preferencesQueryKeys.all,
        refetchType: 'none'
      });
    }
  });
}
