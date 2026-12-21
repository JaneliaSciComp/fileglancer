import {
  createContext,
  useContext,
  useRef,
  useCallback,
  useEffect
} from 'react';
import type { ReactNode } from 'react';

import type { FileSharePath, Zone } from '@/shared.types';
import { useZoneAndFspMapContext } from '@/contexts/ZonesAndFspMapContext';
import { useFileBrowserContext } from '@/contexts/FileBrowserContext';
import { makeMapKey, setCreatePolicy } from '@/utils';
import { createSuccess, handleError } from '@/utils/errorHandling';
import type { Result } from '@/shared.types';
import {
  LAYOUT_NAME,
  WITH_PROPERTIES_AND_SIDEBAR,
  ONLY_PROPERTIES
} from '@/constants/layoutConstants';
import {
  usePreferencesQuery,
  useUpdatePreferenceMutation,
  useUpdatePreferenceListMutation
} from '@/queries/preferencesQueries';

export type FolderFavorite = {
  type: 'folder';
  folderPath: string;
  fsp: FileSharePath;
};

// Types for the zone, fsp, and folder information stored to the backend "preferences"
export type ZonePreference = { type: 'zone'; name: string };
export type FileSharePathPreference = { type: 'fsp'; name: string };
export type FolderPreference = {
  type: 'folder';
  folderPath: string;
  fspName: string;
};

/**
 * Which URL to use for a given viewer. Defaults to 'configured' when a viewer
 * is absent from the map.
 *   - 'configured': the deployment default (viewers.config instance_template_url
 *     override, else the manifest default)
 *   - 'manifest': the capability-manifest library's default (e.g. the external
 *     Neuroglancer at appspot)
 *   - { custom }: a user-supplied template URL (reserved for future UI)
 */
export type ViewerUrlSource = 'configured' | 'manifest' | { custom: string };
export type ViewerUrlSources = Record<string, ViewerUrlSource>;

/** Where the metadata panel's Neuroglancer button opens a dataset. */
export type NeuroglancerButtonTarget = 'views' | 'standalone';

type PreferencesContextType = {
  //Full query for accessing loading/error states
  preferenceQuery: ReturnType<typeof usePreferencesQuery>;

  // Simple preferences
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

  // Favorites
  zoneFavorites: Zone[];
  fileSharePathFavorites: FileSharePath[];
  folderFavorites: FolderFavorite[];

  // Recently viewed
  recentlyViewedFolders: FolderPreference[];

  // Preference maps (for mutation logic)
  zonePreferenceMap: Record<string, ZonePreference>;
  fileSharePathPreferenceMap: Record<string, FileSharePathPreference>;
  folderPreferenceMap: Record<string, FolderPreference>;

  // Convenience functions that wrap mutations
  handlePathPreferenceSubmit: (
    localPathPreference: PreferencesContextType['pathPreference']
  ) => Promise<Result<void>>;
  handleUpdateLayout: (layout: string) => Promise<void>;
  setLayoutWithPropertiesOpen: () => Promise<Result<void>>;
  toggleHideDotFiles: () => Promise<Result<void>>;
  toggleAutomaticDataLinks: () => Promise<Result<void>>;
  setDataLinkSubpathMode: (
    mode: 'name' | 'full_path' | 'custom'
  ) => Promise<Result<void>>;
  toggleDisableNeuroglancerStateGeneration: () => Promise<Result<void>>;
  toggleDisableHeuristicalLayerTypeDetection: () => Promise<Result<void>>;
  toggleUseLegacyMultichannelApproach: () => Promise<Result<void>>;
  setViewerUrlSource: (
    viewerKey: string,
    source: ViewerUrlSource
  ) => Promise<Result<void>>;
  setNeuroglancerButtonTarget: (
    target: NeuroglancerButtonTarget
  ) => Promise<Result<void>>;
  toggleFilterByGroups: () => Promise<Result<void>>;
  toggleShowTutorial: () => Promise<Result<void>>;
  updateDefaultExtraArgs: (args: string) => Promise<Result<void>>;
  updateApptainerCacheDir: (dir: string) => Promise<Result<void>>;
  updateCreatePolicy: (
    policy: 'group-writable' | null
  ) => Promise<Result<void>>;
  handleFavoriteChange: (
    item: Zone | FileSharePath | FolderFavorite,
    type: 'zone' | 'fileSharePath' | 'folder'
  ) => Promise<Result<boolean>>;
  handleContextMenuFavorite: () => Promise<Result<boolean>>;
  removeFavoritesForFsp: (fspName: string) => Promise<Result<void>>;
};

const PreferencesContext = createContext<PreferencesContextType | null>(null);

export const usePreferencesContext = () => {
  const context = useContext(PreferencesContext);
  if (!context) {
    throw new Error(
      'usePreferencesContext must be used within a PreferencesProvider'
    );
  }
  return context;
};

export const PreferencesProvider = ({
  children
}: {
  readonly children: ReactNode;
}) => {
  const { zonesAndFspQuery } = useZoneAndFspMapContext();
  const { fileQuery, fileBrowserState, fspName, filePath } =
    useFileBrowserContext();

  const preferencesQuery = usePreferencesQuery(zonesAndFspQuery.data);
  const updatePreferenceMutation = useUpdatePreferenceMutation();
  const updatePreferenceListMutation = useUpdatePreferenceListMutation();

  // Store last viewed folder path and FSP name to avoid duplicate updates
  const lastFolderPathRef = useRef<string | null>(null);
  const lastFspNameRef = useRef<string | null>(null);

  const handleUpdateLayout = async (newLayout: string): Promise<void> => {
    // Don't update if layout hasn't changed
    if (newLayout === preferencesQuery.data?.layout) {
      return;
    }
    await updatePreferenceMutation.mutateAsync({
      key: 'layout',
      value: newLayout
    });
  };

  const setLayoutWithPropertiesOpen = async (): Promise<Result<void>> => {
    try {
      const currentLayout = preferencesQuery.data?.layout || '';
      // Keep sidebar in new layout if it is currently present
      const hasSidebar = currentLayout.includes('sidebar');

      const layoutKey = hasSidebar
        ? WITH_PROPERTIES_AND_SIDEBAR
        : ONLY_PROPERTIES;

      const layoutSizes = hasSidebar ? [24, 50, 26] : [75, 25];

      const newLayout = {
        [LAYOUT_NAME]: {
          [layoutKey]: {
            expandToSizes: {},
            layout: layoutSizes
          }
        }
      };
      const newLayoutString = JSON.stringify(newLayout);
      await updatePreferenceMutation.mutateAsync({
        key: 'layout',
        value: newLayoutString
      });
      return createSuccess(undefined);
    } catch (error) {
      return handleError(error);
    }
  };

  const handlePathPreferenceSubmit = async (
    localPathPreference: ['linux_path'] | ['windows_path'] | ['mac_path']
  ): Promise<Result<void>> => {
    try {
      await updatePreferenceMutation.mutateAsync({
        key: 'path',
        value: localPathPreference
      });
      return createSuccess(undefined);
    } catch (error) {
      return handleError(error);
    }
  };

  const togglePreference = async (
    key: string,
    currentValue: boolean
  ): Promise<Result<void>> => {
    try {
      await updatePreferenceMutation.mutateAsync({
        key,
        value: !currentValue
      });
      return createSuccess(undefined);
    } catch (error) {
      return handleError(error);
    }
  };

  const toggleFilterByGroups = async (): Promise<Result<void>> => {
    return await togglePreference(
      'isFilteredByGroups',
      preferencesQuery.data?.isFilteredByGroups ?? true
    );
  };

  const toggleHideDotFiles = async (): Promise<Result<void>> => {
    return togglePreference(
      'hideDotFiles',
      preferencesQuery.data?.hideDotFiles || false
    );
  };

  const toggleAutomaticDataLinks = async (): Promise<Result<void>> => {
    return togglePreference(
      'areDataLinksAutomatic',
      preferencesQuery.data?.areDataLinksAutomatic ?? true
    );
  };

  const setDataLinkSubpathMode = async (
    mode: 'name' | 'full_path' | 'custom'
  ): Promise<Result<void>> => {
    try {
      await updatePreferenceMutation.mutateAsync({
        key: 'dataLinkSubpathMode',
        value: mode
      });
      return createSuccess(undefined);
    } catch (error) {
      return handleError(error);
    }
  };

  const toggleDisableNeuroglancerStateGeneration = async (): Promise<
    Result<void>
  > => {
    return togglePreference(
      'disableNeuroglancerStateGeneration',
      preferencesQuery.data?.disableNeuroglancerStateGeneration || false
    );
  };

  const toggleDisableHeuristicalLayerTypeDetection = async (): Promise<
    Result<void>
  > => {
    return togglePreference(
      'disableHeuristicalLayerTypeDetection',
      preferencesQuery.data?.disableHeuristicalLayerTypeDetection || false
    );
  };

  const toggleUseLegacyMultichannelApproach = async (): Promise<
    Result<void>
  > => {
    return togglePreference(
      'useLegacyMultichannelApproach',
      preferencesQuery.data?.useLegacyMultichannelApproach || false
    );
  };

  const setViewerUrlSource = async (
    viewerKey: string,
    source: ViewerUrlSource
  ): Promise<Result<void>> => {
    try {
      const updated: ViewerUrlSources = {
        ...(preferencesQuery.data?.viewerUrlSources || {}),
        [viewerKey]: source
      };
      await updatePreferenceMutation.mutateAsync({
        key: 'viewerUrlSources',
        value: updated
      });
      return createSuccess(undefined);
    } catch (error) {
      return handleError(error);
    }
  };

  const setNeuroglancerButtonTarget = async (
    target: NeuroglancerButtonTarget
  ): Promise<Result<void>> => {
    try {
      await updatePreferenceMutation.mutateAsync({
        key: 'neuroglancerButtonTarget',
        value: target
      });
      return createSuccess(undefined);
    } catch (error) {
      return handleError(error);
    }
  };

  const toggleShowTutorial = async (): Promise<Result<void>> => {
    return togglePreference(
      'showTutorial',
      preferencesQuery.data?.showTutorial ?? true
    );
  };

  const updateDefaultExtraArgs = async (
    args: string
  ): Promise<Result<void>> => {
    try {
      await updatePreferenceMutation.mutateAsync({
        key: 'defaultExtraArgs',
        value: args
      });
      return createSuccess(undefined);
    } catch (error) {
      return handleError(error);
    }
  };

  const updateCreatePolicy = async (
    policy: 'group-writable' | null
  ): Promise<Result<void>> => {
    try {
      await updatePreferenceMutation.mutateAsync({
        key: 'createPolicy',
        value: policy
      });
      return createSuccess(undefined);
    } catch (error) {
      return handleError(error);
    }
  };

  // sendFetchRequest reads the policy from module state, outside React.
  const createPolicy = preferencesQuery.data?.createPolicy ?? null;
  useEffect(() => {
    setCreatePolicy(createPolicy);
  }, [createPolicy]);

  const updateApptainerCacheDir = async (
    dir: string
  ): Promise<Result<void>> => {
    try {
      await updatePreferenceMutation.mutateAsync({
        key: 'apptainerCacheDir',
        value: dir
      });
      return createSuccess(undefined);
    } catch (error) {
      return handleError(error);
    }
  };

  function updatePreferenceList<T>(
    key: string,
    itemToUpdate: T,
    favoritesList: Record<string, T>
  ): { updatedFavorites: Record<string, T>; favoriteAdded: boolean } {
    const updatedFavorites = { ...favoritesList };
    const match = updatedFavorites[key];
    let favoriteAdded = false;
    if (match) {
      delete updatedFavorites[key];
      favoriteAdded = false;
    } else if (!match) {
      updatedFavorites[key] = itemToUpdate;
      favoriteAdded = true;
    }
    return { updatedFavorites, favoriteAdded };
  }

  const handleZoneFavoriteChange = async (item: Zone): Promise<boolean> => {
    const key = makeMapKey('zone', item.name);
    const { updatedFavorites, favoriteAdded } = updatePreferenceList(
      key,
      { type: 'zone', name: item.name },
      preferencesQuery.data?.zonePreferenceMap || {}
    ) as {
      updatedFavorites: Record<string, ZonePreference>;
      favoriteAdded: boolean;
    };
    await updatePreferenceListMutation.mutateAsync({
      preferenceKey: 'zone',
      updatedMap: updatedFavorites
    });
    return favoriteAdded;
  };

  const handleFileSharePathFavoriteChange = async (
    item: FileSharePath
  ): Promise<boolean> => {
    const key = makeMapKey('fsp', item.name);
    const { updatedFavorites, favoriteAdded } = updatePreferenceList(
      key,
      { type: 'fsp', name: item.name },
      preferencesQuery.data?.fileSharePathPreferenceMap || {}
    ) as {
      updatedFavorites: Record<string, FileSharePathPreference>;
      favoriteAdded: boolean;
    };
    await updatePreferenceListMutation.mutateAsync({
      preferenceKey: 'fileSharePath',
      updatedMap: updatedFavorites
    });
    return favoriteAdded;
  };

  const handleFolderFavoriteChange = async (
    item: FolderFavorite
  ): Promise<boolean> => {
    const folderPrefKey = makeMapKey(
      'folder',
      `${item.fsp.name}_${item.folderPath}`
    );
    const { updatedFavorites, favoriteAdded } = updatePreferenceList(
      folderPrefKey,
      {
        type: 'folder',
        folderPath: item.folderPath,
        fspName: item.fsp.name
      },
      preferencesQuery.data?.folderPreferenceMap || {}
    ) as {
      updatedFavorites: Record<string, FolderPreference>;
      favoriteAdded: boolean;
    };
    await updatePreferenceListMutation.mutateAsync({
      preferenceKey: 'folder',
      updatedMap: updatedFavorites
    });
    return favoriteAdded;
  };

  const handleFavoriteChange = async (
    item: Zone | FileSharePath | FolderFavorite,
    type: 'zone' | 'fileSharePath' | 'folder'
  ): Promise<Result<boolean>> => {
    let favoriteAdded = false;
    try {
      switch (type) {
        case 'zone':
          favoriteAdded = await handleZoneFavoriteChange(item as Zone);
          break;
        case 'fileSharePath':
          favoriteAdded = await handleFileSharePathFavoriteChange(
            item as FileSharePath
          );
          break;
        case 'folder':
          favoriteAdded = await handleFolderFavoriteChange(
            item as FolderFavorite
          );
          break;
        default:
          return handleError(new Error(`Invalid favorite type: ${type}`));
      }
    } catch (error) {
      return handleError(error);
    }
    return createSuccess(favoriteAdded);
  };

  // One write per list: sequential toggles would each start from the same stale map
  const removeFavoritesForFsp = async (
    fspName: string
  ): Promise<Result<void>> => {
    try {
      const fspMap = preferencesQuery.data?.fileSharePathPreferenceMap || {};
      const fspKey = makeMapKey('fsp', fspName);
      if (fspKey in fspMap) {
        await updatePreferenceListMutation.mutateAsync({
          preferenceKey: 'fileSharePath',
          updatedMap: Object.fromEntries(
            Object.entries(fspMap).filter(([key]) => key !== fspKey)
          )
        });
      }
      const folderMap = preferencesQuery.data?.folderPreferenceMap || {};
      const updatedFolders = Object.fromEntries(
        Object.entries(folderMap).filter(([, pref]) => pref.fspName !== fspName)
      );
      if (
        Object.keys(updatedFolders).length !== Object.keys(folderMap).length
      ) {
        await updatePreferenceListMutation.mutateAsync({
          preferenceKey: 'folder',
          updatedMap: updatedFolders
        });
      }
    } catch (error) {
      return handleError(error);
    }
    return createSuccess(undefined);
  };

  const handleContextMenuFavorite = async (): Promise<Result<boolean>> => {
    if (fileQuery.data?.currentFileSharePath) {
      return await handleFavoriteChange(
        {
          type: 'folder',
          folderPath: fileBrowserState.selectedFiles[0].path,
          fsp: fileQuery.data.currentFileSharePath
        },
        'folder'
      );
    } else {
      return handleError(new Error('No file share path selected'));
    }
  };

  const updateRecentlyViewedFolders = useCallback(
    ({
      folderPath,
      fspName,
      currentRecentlyViewedFolders
    }: {
      folderPath: string;
      fspName: string;
      currentRecentlyViewedFolders: FolderPreference[];
    }): FolderPreference[] => {
      const updatedFolders = [...currentRecentlyViewedFolders];

      // Do not save file share paths in the recently viewed folders
      if (folderPath === '.') {
        return updatedFolders;
      }

      const newItem = {
        type: 'folder',
        folderPath: folderPath,
        fspName: fspName
      } as FolderPreference;

      // First, if length is 0, just add the new item
      if (updatedFolders.length === 0) {
        updatedFolders.push(newItem);
        return updatedFolders;
      }
      // Check if folderPath is a descendant path of the most recently viewed folder path
      // Or if it is a direct ancestor of the most recently viewed folder path
      // If it is, replace the most recent item
      if (
        (updatedFolders.length > 0 &&
          folderPath.startsWith(updatedFolders[0].folderPath)) ||
        updatedFolders[0].folderPath.startsWith(folderPath)
      ) {
        updatedFolders[0] = newItem;
        return updatedFolders;
      } else {
        const index = updatedFolders.findIndex(
          folder =>
            folder.folderPath === newItem.folderPath &&
            folder.fspName === newItem.fspName
        );
        if (index === -1) {
          updatedFolders.unshift(newItem);
          if (updatedFolders.length > 10) {
            updatedFolders.pop(); // Remove the oldest entry if we exceed the 10 item limit
          }
        } else if (index > 0) {
          // If the folder is already in the list, move it to the front
          updatedFolders.splice(index, 1);
          updatedFolders.unshift(newItem);
        }
        return updatedFolders;
      }
    },
    []
  );

  // useEffect that runs when the current folder in fileBrowserState changes,
  // to update the recently viewed folder
  useEffect(() => {
    if (
      fileQuery.isPending ||
      !fileQuery.data ||
      !fileQuery.data.currentFileSharePath ||
      !fileQuery.data.currentFileOrFolder
    ) {
      return;
    }

    if (preferencesQuery.isPending) {
      return;
    }

    // Ensure fspName and filePath are defined
    if (!fspName || !filePath) {
      return;
    }

    // Skip if this is the same folder we just processed
    if (
      lastFspNameRef.current === fspName &&
      lastFolderPathRef.current === filePath
    ) {
      return;
    }

    // Update references
    lastFspNameRef.current = fspName;
    lastFolderPathRef.current = filePath;

    // Calculate updated folders and trigger mutation
    const updatedFolders = updateRecentlyViewedFolders({
      folderPath: filePath,
      fspName,
      currentRecentlyViewedFolders:
        preferencesQuery.data?.recentlyViewedFolders || []
    });

    updatePreferenceListMutation.mutate({
      preferenceKey: 'recentlyViewedFolders',
      updatedArray: updatedFolders
    });
  }, [
    updateRecentlyViewedFolders,
    updatePreferenceListMutation,
    preferencesQuery.data?.recentlyViewedFolders,
    preferencesQuery.isPending,
    fileQuery.isPending,
    fileQuery,
    fspName,
    filePath
  ]);

  const value: PreferencesContextType = {
    // Full query for accessing loading/error states
    preferenceQuery: preferencesQuery,

    // Simple preferences
    pathPreference: preferencesQuery.data?.pathPreference || ['linux_path'],
    layout: preferencesQuery.data?.layout || '',
    hideDotFiles: preferencesQuery.data?.hideDotFiles || false,
    areDataLinksAutomatic:
      preferencesQuery.data?.areDataLinksAutomatic ?? false,
    dataLinkSubpathMode:
      preferencesQuery.data?.dataLinkSubpathMode ?? 'full_path',
    disableNeuroglancerStateGeneration:
      preferencesQuery.data?.disableNeuroglancerStateGeneration || false,
    disableHeuristicalLayerTypeDetection:
      preferencesQuery.data?.disableHeuristicalLayerTypeDetection || false,
    useLegacyMultichannelApproach:
      preferencesQuery.data?.useLegacyMultichannelApproach || false,
    viewerUrlSources: preferencesQuery.data?.viewerUrlSources || {},
    neuroglancerButtonTarget:
      preferencesQuery.data?.neuroglancerButtonTarget ?? 'views',
    isFilteredByGroups: preferencesQuery.data?.isFilteredByGroups ?? true,
    showTutorial: preferencesQuery.data?.showTutorial ?? true,
    defaultExtraArgs: preferencesQuery.data?.defaultExtraArgs || '',
    apptainerCacheDir: preferencesQuery.data?.apptainerCacheDir || '',
    createPolicy,

    // Favorites
    zoneFavorites: preferencesQuery.data?.zoneFavorites || [],
    fileSharePathFavorites: preferencesQuery.data?.fileSharePathFavorites || [],
    folderFavorites: preferencesQuery.data?.folderFavorites || [],

    // Recently viewed
    recentlyViewedFolders: preferencesQuery.data?.recentlyViewedFolders || [],

    // Preference maps (for mutation logic)
    zonePreferenceMap: preferencesQuery.data?.zonePreferenceMap || {},
    fileSharePathPreferenceMap:
      preferencesQuery.data?.fileSharePathPreferenceMap || {},
    folderPreferenceMap: preferencesQuery.data?.folderPreferenceMap || {},

    // Convenience functions that wrap mutations
    handlePathPreferenceSubmit,
    handleUpdateLayout,
    setLayoutWithPropertiesOpen,
    toggleHideDotFiles,
    toggleAutomaticDataLinks,
    setDataLinkSubpathMode,
    toggleDisableNeuroglancerStateGeneration,
    toggleDisableHeuristicalLayerTypeDetection,
    toggleUseLegacyMultichannelApproach,
    setViewerUrlSource,
    setNeuroglancerButtonTarget,
    toggleFilterByGroups,
    toggleShowTutorial,
    updateDefaultExtraArgs,
    updateApptainerCacheDir,
    updateCreatePolicy,
    handleFavoriteChange,
    handleContextMenuFavorite,
    removeFavoritesForFsp
  };

  return (
    <PreferencesContext.Provider value={value}>
      {children}
    </PreferencesContext.Provider>
  );
};
