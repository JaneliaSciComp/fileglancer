import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQueries } from '@tanstack/react-query';

import {
  dataLinkSegment,
  isLabelLayer,
  isUnsupportedLayer,
  layerUsesSegment
} from '@/utils/viewCheckout';
import { bucketDatasetUrl, datasetKey } from '@/utils/pathHandling';
import { isReadOnlyFsp } from '@/utils/cloudStorage';
import { makeMapKey } from '@/utils';
import useZoneAndFileSharePathMapQuery from '@/queries/zoneAndFileSharePathMapQuery';
import {
  externalBucketQueryKeys,
  fetchExternalBucket,
  transformBucketToDataUrl
} from '@/queries/externalBucketQueries';
import type { NeuroglancerBridge } from '@/hooks/useNeuroglancerViewer';
import type { ViewLayer } from '@/queries/viewQueries';
import type { ExternalBucket } from '@/queries/externalBucketQueries';
import type { FileSharePath } from '@/shared.types';
import type { NgLayer, ResolvedCheckoutDataset } from '@/utils/viewCheckout';

/** A dataset that may appear in the viewer's layer sources. */
export type KnownDataset = {
  fsp_name: string;
  path: string;
  /** Null for a dataset in a public bucket, which has no Data Link. */
  sharing_key: string | null;
  /** What its layers' source URLs contain: a Data Link segment, or the
   *  bucket dataset's public URL. */
  segment: string;
};

/** One row of the Sources tab: a dataset in the viewer, or a stray layer. */
export type LiveSource = {
  key: string;
  /** Null for a layer added in Neuroglancer from outside Fileglancer. */
  fsp_name: string | null;
  path: string | null;
  label: string;
  /** The Neuroglancer layers showing this dataset; none if unsupported. */
  layerNames: string[];
  /** Those of layerNames that are archived: kept in the state, not shown. */
  archivedNames: string[];
  /** Per layerNames entry: its channel index, or null if not one channel. */
  layerChannels: (number | null)[];
  /** Those of layerNames that are the dataset's OME-NGFF label images. */
  labelNames: string[];
  sharing_key: string | null;
  /** Recorded as a source only: it can't load as a Neuroglancer layer. */
  unsupported: boolean;
};

// A per-channel layer pins its one local dimension, the channel axis. So
// does a label image with a c axis, which is not a channel of the dataset.
function channelOf(layer: NgLayer): number | null {
  const pos = layer.localPosition;
  return !isLabelLayer(layer) &&
    Array.isArray(pos) &&
    pos.length === 1 &&
    typeof pos[0] === 'number'
    ? pos[0]
    : null;
}

const basename = (path: string) =>
  path.replace(/\/+$/, '').split('/').pop() || path;

/**
 * Groups the viewer's layers into datasets by the segment in their sources
 * (as the server's reconcile_view_layers does), in first-layer order, then
 * appends the unsupported datasets, which have no layer.
 */
export function groupLayersBySource(
  layers: NgLayer[],
  known: KnownDataset[],
  unsupported: KnownDataset[]
): LiveSource[] {
  const rows = new Map<string, LiveSource>();
  layers.forEach((layer, i) => {
    const name = typeof layer.name === 'string' ? layer.name : `layer ${i}`;
    const ds = known.find(k => layerUsesSegment(layer, k.segment));
    if (!ds) {
      rows.set(`layer:${name}`, {
        key: `layer:${name}`,
        fsp_name: null,
        path: null,
        label: name,
        layerNames: [name],
        archivedNames: layer.archived ? [name] : [],
        layerChannels: [channelOf(layer)],
        labelNames: [],
        sharing_key: null,
        unsupported: false
      });
      return;
    }
    const key = datasetKey(ds.fsp_name, ds.path);
    const row = rows.get(key);
    if (row) {
      row.layerNames.push(name);
      row.layerChannels.push(channelOf(layer));
      if (isLabelLayer(layer)) {
        row.labelNames.push(name);
      }
      if (layer.archived) {
        row.archivedNames.push(name);
      }
    } else {
      rows.set(key, {
        key,
        fsp_name: ds.fsp_name,
        path: ds.path,
        label: basename(ds.path),
        layerNames: [name],
        archivedNames: layer.archived ? [name] : [],
        layerChannels: [channelOf(layer)],
        labelNames: isLabelLayer(layer) ? [name] : [],
        sharing_key: ds.sharing_key,
        unsupported: false
      });
    }
  });
  for (const ds of unsupported) {
    const key = datasetKey(ds.fsp_name, ds.path);
    if (!rows.has(key)) {
      rows.set(key, {
        key,
        fsp_name: ds.fsp_name,
        path: ds.path,
        label: basename(ds.path),
        layerNames: [],
        archivedNames: [],
        layerChannels: [],
        labelNames: [],
        sharing_key: ds.sharing_key,
        unsupported: true
      });
    }
  }
  return [...rows.values()];
}

/** A checkbox in a Sources row; no layerName if not in the View yet. */
export type ChannelRow = { key: string; label: string; layerName?: string };

// When every layer of the dataset is one channel, list all of its channels,
// so channels never added to the View can be added here, then its label
// layers by name. Otherwise list the layers NG split the dataset into.
export function channelRows(
  source: LiveSource,
  channels: string[]
): ChannelRow[] | null {
  const imageChannels = source.layerChannels.filter(
    (_, i) => !source.labelNames.includes(source.layerNames[i])
  );
  const perChannel =
    channels.length > 0 &&
    imageChannels.length > 0 &&
    imageChannels.every(c => c !== null);
  if (perChannel) {
    return [
      ...channels.map((label, index) => {
        const i = source.layerChannels.indexOf(index);
        return {
          key: `channel:${index}`,
          label,
          layerName: i >= 0 ? source.layerNames[i] : undefined
        };
      }),
      ...source.labelNames.map(name => ({
        key: name,
        label: name,
        layerName: name
      }))
    ];
  }
  if (source.layerNames.length > 1) {
    return source.layerNames.map(name => ({
      key: name,
      label: name,
      layerName: name
    }));
  }
  return null;
}

// NG fires `changed` on every camera frame.
const THROTTLE_MS = 300;

/**
 * The datasets in the viewer right now, kept in sync with Neuroglancer's own
 * state: removing a layer in Neuroglancer drops it here too. Layers map to
 * datasets through the View's saved rows plus the datasets added this
 * session (not saved yet, so not in the rows).
 */
export function useViewSources(
  bridge: NeuroglancerBridge,
  {
    viewLayers,
    added,
    pendingSources,
    removedSources
  }: {
    readonly viewLayers: ViewLayer[];
    readonly added: ResolvedCheckoutDataset[];
    /** Data Links of added, unsupported datasets, recorded on Save. */
    readonly pendingSources: string[];
    /** Data Links of saved, unsupported sources removed until Save. */
    readonly removedSources: string[];
  }
): LiveSource[] {
  const { status, getState, subscribe } = bridge;
  const [layers, setLayers] = useState<NgLayer[]>([]);

  useEffect(() => {
    if (status !== 'ready') {
      return;
    }
    let shown = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      timer = undefined;
      const next = (getState().layers ?? []) as NgLayer[];
      // Only names, sources and archiving decide the rows; skip camera-only
      // changes.
      const key = JSON.stringify(
        next.map(l => [l.name, l.source, !!l.archived])
      );
      if (key !== shown) {
        shown = key;
        setLayers(next);
      }
    };
    read();
    const off = subscribe(() => {
      timer ??= setTimeout(read, THROTTLE_MS);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [status, getState, subscribe]);

  // A saved layer without a Data Link is in a public bucket or an externally
  // mapped path; its segment is the dataset's public URL, built the same way
  // checkout built the layer's source.
  const fspMap = useZoneAndFileSharePathMapQuery().data;
  const fspOf = useCallback(
    (fspName: string) =>
      fspMap?.[makeMapKey('fsp', fspName)] as FileSharePath | undefined,
    [fspMap]
  );
  const externalFspNames = [
    ...new Set(
      viewLayers
        .filter(
          l =>
            l.sharing_key === null &&
            l.fsp_name !== null &&
            !isReadOnlyFsp(fspOf(l.fsp_name))
        )
        .map(l => l.fsp_name!)
    )
  ].sort();
  // A stable combine keeps the Map, and so the rows below, from changing on
  // every render.
  const externalKey = externalFspNames.join('\n');
  const combineBuckets = useCallback(
    (results: { data?: ExternalBucket | null }[]) =>
      new Map(
        (externalKey ? externalKey.split('\n') : []).map((name, i) => [
          name,
          results[i]?.data ?? null
        ])
      ),
    [externalKey]
  );
  const externalBuckets = useQueries({
    queries: externalFspNames.map(fspName => ({
      queryKey: externalBucketQueryKeys.byFsp(fspName),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        fetchExternalBucket(fspName, signal),
      staleTime: 5 * 60 * 1000
    })),
    combine: combineBuckets
  });
  const { known, unsupported } = useMemo(() => {
    const saved: KnownDataset[] = [];
    const unsupported: KnownDataset[] = [];
    for (const l of viewLayers) {
      if (l.fsp_name === null || l.path === null) {
        continue;
      }
      let segment: string | null = null;
      if (l.sharing_key !== null && l.url_prefix !== null) {
        segment = dataLinkSegment(l.sharing_key, l.url_prefix);
      } else if (l.sharing_key === null && !l.broken) {
        const fsp = fspOf(l.fsp_name);
        segment = isReadOnlyFsp(fsp)
          ? bucketDatasetUrl(fsp!, l.path)
          : transformBucketToDataUrl(
              externalBuckets.get(l.fsp_name) ?? null,
              l.path,
              l.fsp_name
            );
      }
      if (segment === null) {
        continue;
      }
      const ds = {
        fsp_name: l.fsp_name,
        path: l.path,
        sharing_key: l.sharing_key,
        segment
      };
      if (!isUnsupportedLayer(l)) {
        saved.push(ds);
      } else if (!removedSources.includes(l.sharing_key ?? '')) {
        unsupported.push(ds);
      }
    }
    // ponytail: added datasets are never forgotten this session; once their
    // layers are gone (Discard) they simply match nothing.
    const linked = added.map(ds => ({
      ...ds,
      segment:
        ds.sharing_key !== null
          ? dataLinkSegment(ds.sharing_key, ds.url_prefix)
          : ds.url
    }));
    const pending = linked.filter(
      ds => ds.sharing_key !== null && pendingSources.includes(ds.sharing_key)
    );
    return {
      known: [...saved, ...linked],
      unsupported: [...unsupported, ...pending]
    };
  }, [
    viewLayers,
    added,
    pendingSources,
    removedSources,
    fspOf,
    externalBuckets
  ]);

  return useMemo(
    () => groupLayersBySource(layers, known, unsupported),
    [layers, known, unsupported]
  );
}
