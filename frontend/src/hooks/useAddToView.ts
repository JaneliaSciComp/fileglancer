import { useCallback, useEffect, useRef } from 'react';
import toast from 'react-hot-toast';

import { useCartCheckout } from '@/hooks/useCartCheckout';
import { usePreferencesContext } from '@/contexts/PreferencesContext';
import { isRelinkableLayer } from '@/queries/viewQueries';
import {
  appendLayers,
  buildViewState,
  dataLinkSegment,
  isUnsupportedLayer,
  rewriteDataLinkSegment
} from '@/utils/viewCheckout';
import { datasetKey } from '@/utils/pathHandling';
import type { CartItem } from '@/contexts/CartContext';
import type { UrlPrefixes } from '@/hooks/useCartCheckout';
import type { NeuroglancerBridge } from '@/hooks/useNeuroglancerViewer';
import type { ViewLayer } from '@/queries/viewQueries';
import type { NgLayer, ResolvedCheckoutDataset } from '@/utils/viewCheckout';

/**
 * Adds datasets as layers to the View open in the embedded viewer. The
 * change stays local until the owner Saves; the server then records the new
 * view_layers. Datasets that won't load as a layer go to `onAddSources`, so
 * Save records them as unsupported sources. `onAdded` gets every resolved
 * dataset, so their layers can be told apart before they are saved.
 */
export function useAddToView(
  bridge: NeuroglancerBridge,
  {
    viewLayers,
    onEdited,
    onAddSources,
    onAdded,
    onRelinked
  }: {
    /** The View's saved layer rows, to find its broken sources. */
    readonly viewLayers: ViewLayer[];
    readonly onEdited: () => void;
    readonly onAddSources: (sharingKeys: string[]) => void;
    readonly onAdded: (datasets: ResolvedCheckoutDataset[]) => void;
    /** A new Data Link relinked this View server-side, bumping its state_version. */
    readonly onRelinked: () => Promise<void>;
  }
): (
  items: CartItem[],
  options?: { shown?: boolean; urlPrefixes?: UrlPrefixes }
) => Promise<void> {
  const { resolveCartDatasets } = useCartCheckout();
  const {
    disableHeuristicalLayerTypeDetection,
    useLegacyMultichannelApproach,
    disableNeuroglancerStateGeneration
  } = usePreferencesContext();
  // The sidebar unmounts when NG reloads (the bridge leaves `ready`). An add
  // still in flight then holds the dead viewer, so it must stop.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  return useCallback(
    async (
      items: CartItem[],
      options?: { shown?: boolean; urlPrefixes?: UrlPrefixes }
    ) => {
      // Snapshot before resolving: creating a Data Link relinks this View's
      // broken layers on that dataset server-side and refetches the rows.
      const broken = viewLayers.filter(isRelinkableLayer);
      const resolved = await resolveCartDatasets(items, options?.urlPrefixes);
      const { ng_state, layers } = await buildViewState(resolved, {
        disableHeuristicalLayerTypeDetection,
        useLegacyMultichannelApproach,
        disableNeuroglancerStateGeneration
      });
      const added = (ng_state.layers ?? []) as NgLayer[];
      const unsupportedKeys = [
        ...new Set(
          layers
            .filter(isUnsupportedLayer)
            .map(l => l.sharing_key)
            .filter((k): k is string => !!k)
        )
      ];

      // Save sends this local state, so it must carry the server's relink:
      // point the View's broken layers on an added dataset at its live
      // Data Link, or the Save re-breaks them.
      const repairs = broken.flatMap(row => {
        const ds = resolved.find(
          d =>
            row.fsp_name !== null &&
            row.path !== null &&
            datasetKey(d.fsp_name, d.path) ===
              datasetKey(row.fsp_name, row.path)
        );
        return ds && ds.sharing_key && ds.sharing_key !== row.sharing_key
          ? [{ row, sharing_key: ds.sharing_key, url_prefix: ds.url_prefix }]
          : [];
      });
      if (repairs.length > 0) {
        // Before the edit below schedules a write: with the old version it 409s.
        await onRelinked();
      }
      if (!mounted.current) {
        throw new Error(
          'The viewer closed or reloaded while adding. Nothing was added.'
        );
      }
      // Read the state after the slow probing, so camera moves made while
      // waiting are kept.
      let current = bridge.getState();
      for (const { row, sharing_key, url_prefix } of repairs) {
        current = rewriteDataLinkSegment(
          current,
          dataLinkSegment(row.sharing_key, row.url_prefix),
          dataLinkSegment(sharing_key, url_prefix)
        );
      }
      const relinked = repairs.length > 0;
      onAdded(resolved);
      if (added.length > 0 || relinked) {
        bridge.setState(appendLayers(current, added, options?.shown));
        onEdited();
      }
      if (unsupportedKeys.length > 0) {
        onAddSources(unsupportedKeys);
      }

      // Picking channels of a dataset in the View adds channels, not datasets.
      const channelsOnly = resolved.every(ds => ds.channel !== undefined);
      const noun = channelsOnly ? 'channel' : 'dataset';
      const count = channelsOnly
        ? resolved.length
        : new Set(resolved.map(ds => datasetKey(ds.fsp_name, ds.path))).size;
      const skipped = unsupportedKeys.length
        ? ` ${unsupportedKeys.length} can't display in Neuroglancer and will be listed as ${unsupportedKeys.length === 1 ? 'a source' : 'sources'} only.`
        : '';
      toast.success(
        `Added ${count} ${noun}${count === 1 ? '' : 's'}.${skipped}`
      );
    },
    [
      resolveCartDatasets,
      disableHeuristicalLayerTypeDetection,
      useLegacyMultichannelApproach,
      disableNeuroglancerStateGeneration,
      bridge,
      viewLayers,
      onEdited,
      onAddSources,
      onAdded,
      onRelinked
    ]
  );
}
