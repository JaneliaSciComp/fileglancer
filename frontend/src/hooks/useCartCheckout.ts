import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import {
  useAllProxiedPathsQuery,
  useCreateProxiedPathMutation
} from '@/queries/proxiedPathQueries';
import {
  externalBucketQueryKeys,
  fetchExternalBucket,
  transformBucketToDataUrl
} from '@/queries/externalBucketQueries';
import { usePreferencesContext } from '@/contexts/PreferencesContext';
import { useViewsContext } from '@/contexts/ViewsContext';
import { useZoneAndFspMapContext } from '@/contexts/ZonesAndFspMapContext';
import { buildViewState } from '@/utils/viewCheckout';
import type { ResolvedCheckoutDataset } from '@/utils/viewCheckout';
import {
  bucketDatasetUrl,
  datasetKey,
  normalizeFspRootPath
} from '@/utils/pathHandling';
import { isReadOnlyFsp } from '@/utils/cloudStorage';
import { defaultUrlPrefix, validateUrlPrefix } from '@/hooks/useDataToolLinks';
import { default as log } from '@/logger';
import { makeMapKey } from '@/utils';
import type { CartItem } from '@/queries/preferencesQueries';
import type { View } from '@/queries/viewQueries';
import type { ProxiedPath } from '@/contexts/ProxiedPathContext';
import type { FileSharePath } from '@/shared.types';

/** What a dataset's layers are built from: a Data Link, or a bucket's own URL. */
type ResolvedLink = Pick<ProxiedPath, 'url' | 'url_prefix'> & {
  sharing_key: string | null;
};

/** Custom url_prefix per new Data Link, keyed by datasetKey. */
export type UrlPrefixes = Record<string, string>;

// A dataset can hold both a base (channel-less) CartItem and channel-specific
// CartItems at once. Drop the base entry when channel entries exist for the
// same dataset, so buildViewState doesn't run the dataset twice (once for
// the base entry's full layer set, once more for the duplicate channel).
function dropShadowedBaseEntries(datasets: CartItem[]): CartItem[] {
  const hasChannelByKey = new Map<string, boolean>();
  for (const ds of datasets) {
    const key = datasetKey(ds.fsp_name, ds.path);
    if (ds.channel) {
      hasChannelByKey.set(key, true);
    } else if (!hasChannelByKey.has(key)) {
      hasChannelByKey.set(key, false);
    }
  }
  return datasets.filter(ds => {
    if (ds.channel) {
      return true;
    }
    return !hasChannelByKey.get(datasetKey(ds.fsp_name, ds.path));
  });
}

export function useCartCheckout() {
  const allProxiedPathsQuery = useAllProxiedPathsQuery();
  const createProxiedPath = useCreateProxiedPathMutation();
  const { createViewMutation } = useViewsContext();
  const { zonesAndFspQuery } = useZoneAndFspMapContext();
  const {
    disableHeuristicalLayerTypeDetection,
    useLegacyMultichannelApproach,
    disableNeuroglancerStateGeneration,
    dataLinkSubpathMode
  } = usePreferencesContext();
  const queryClient = useQueryClient();

  const fspFor = useCallback(
    (ds: Pick<CartItem, 'fsp_name'>): FileSharePath | undefined =>
      zonesAndFspQuery.data?.[makeMapKey('fsp', ds.fsp_name)] as
        | FileSharePath
        | undefined,
    [zonesAndFspQuery.data]
  );

  const bucketFor = useCallback(
    (ds: Pick<CartItem, 'fsp_name'>): FileSharePath | null => {
      const fsp = fspFor(ds);
      return isReadOnlyFsp(fsp) ? fsp! : null;
    },
    [fspFor]
  );

  /** The URL an external bucket mapping serves this dataset at, if any. */
  const externalUrlFor = useCallback(
    async (ds: Pick<CartItem, 'fsp_name' | 'path'>): Promise<string | null> => {
      try {
        const bucket = await queryClient.fetchQuery({
          queryKey: externalBucketQueryKeys.byFsp(ds.fsp_name),
          queryFn: ({ signal }) => fetchExternalBucket(ds.fsp_name, signal),
          staleTime: 5 * 60 * 1000
        });
        return transformBucketToDataUrl(bucket, ds.path, ds.fsp_name);
      } catch (error) {
        // Like the file browser, a failed lookup means "no mapping": fall
        // back to a Data Link rather than failing the whole checkout.
        log.warn(`External bucket lookup failed for ${ds.fsp_name}`, error);
        return null;
      }
    },
    [queryClient]
  );

  /**
   * Public buckets and externally mapped paths need no Data Link; they are
   * served at their own URL.
   */
  const isServedWithoutLink = useCallback(
    async (ds: Pick<CartItem, 'fsp_name' | 'path'>): Promise<boolean> =>
      bucketFor(ds) !== null || (await externalUrlFor(ds)) !== null,
    [bucketFor, externalUrlFor]
  );

  // Finds or creates one Data Link per dataset. Shared by checkout and
  // "Add to this View".
  const resolveCartDatasets = useCallback(
    async (
      rawDatasets: CartItem[],
      urlPrefixes?: UrlPrefixes
    ): Promise<ResolvedCheckoutDataset[]> => {
      const datasets = dropShadowedBaseEntries(rawDatasets);
      const existing = new Map<string, ProxiedPath>(
        (allProxiedPathsQuery.data ?? []).map(p => [
          datasetKey(p.fsp_name, p.path),
          p
        ])
      );

      // Resolve one Data Link per unique (fsp_name, path); create if missing.
      const linkByKey = new Map<string, ResolvedLink>();
      for (const ds of datasets) {
        const key = datasetKey(ds.fsp_name, ds.path);
        if (linkByKey.has(key)) {
          continue;
        }
        const bucket = bucketFor(ds);
        // Like the file browser's data tools, an external URL wins over a
        // Data Link.
        const ownUrl = bucket
          ? bucketDatasetUrl(bucket, ds.path)
          : await externalUrlFor(ds);
        if (ownUrl) {
          linkByKey.set(key, {
            url: ownUrl,
            sharing_key: null,
            url_prefix: ''
          });
          continue;
        }
        const path = normalizeFspRootPath(ds.path);
        let link = existing.get(key);
        if (!link) {
          const url_prefix =
            urlPrefixes?.[key] ??
            defaultUrlPrefix(
              dataLinkSubpathMode,
              path,
              ds.fsp_name,
              fspFor(ds)?.linux_path
            );
          const prefixError = validateUrlPrefix(url_prefix);
          if (prefixError) {
            throw new Error(prefixError);
          }
          link = await createProxiedPath.mutateAsync({
            fsp_name: ds.fsp_name,
            path,
            url_prefix
          });
        }
        linkByKey.set(key, link);
      }

      return datasets.map(ds => {
        const link = linkByKey.get(datasetKey(ds.fsp_name, ds.path));
        if (!link) {
          throw new Error(
            `No resolved Data Link for ${ds.fsp_name}:${ds.path}`
          );
        }
        return {
          url: link.url,
          sharing_key: link.sharing_key,
          url_prefix: link.url_prefix,
          fsp_name: ds.fsp_name,
          path: ds.path,
          channel: ds.channel,
          channelIndex: ds.channelIndex,
          label: ds.label
        };
      });
    },
    [
      allProxiedPathsQuery.data,
      createProxiedPath,
      bucketFor,
      externalUrlFor,
      fspFor,
      dataLinkSubpathMode
    ]
  );

  const checkout = useCallback(
    async (
      rawDatasets: CartItem[],
      name: string,
      urlPrefixes?: UrlPrefixes,
      // snapshot: false makes a scratch View, with no initial snapshot.
      options: { snapshot?: boolean } = {}
    ): Promise<View> => {
      const { snapshot = true } = options;
      const resolved = await resolveCartDatasets(rawDatasets, urlPrefixes);
      const { ng_state, layers } = await buildViewState(resolved, {
        disableHeuristicalLayerTypeDetection,
        useLegacyMultichannelApproach,
        disableNeuroglancerStateGeneration
      });
      const d = new Date();
      const p = (n: number) => String(n).padStart(2, '0');
      const snapshot_name = `Created ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
      return createViewMutation.mutateAsync({
        name,
        ng_state,
        layers,
        ...(snapshot && { snapshot_name })
      });
    },
    [
      resolveCartDatasets,
      createViewMutation,
      disableHeuristicalLayerTypeDetection,
      useLegacyMultichannelApproach,
      disableNeuroglancerStateGeneration
    ]
  );

  return { checkout, resolveCartDatasets, isServedWithoutLink };
}
