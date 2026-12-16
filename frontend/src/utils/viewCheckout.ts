import {
  getOmeZarrMetadata,
  getOmeZarrThumbnail,
  determineLayerType,
  generateNeuroglancerStateForOmeZarr,
  generateNeuroglancerStateForDataURL,
  generateStateForPlainZarr
} from '@/omezarr-helper';
import type { LayerType, Metadata } from '@/omezarr-helper';
import { fetchPrecomputedInfo, precomputedState } from '@/utils/precomputed';
import type { PrecomputedInfo } from '@/utils/precomputed';
import type { ViewLayer, ViewLayerInput } from '@/queries/viewQueries';
import { default as log } from '@/logger';

export type DatasetKind = 'ome' | 'array' | 'precomputed' | 'unsupported';

// A dataset that produced no Neuroglancer layer is still recorded as a
// ViewLayer (so the Views table can list it as a source), flagged via opts.
export const UNSUPPORTED_LAYER_OPTS = { unsupported: true } as const;
export function isUnsupportedLayer(layer: Pick<ViewLayer, 'opts'>): boolean {
  return layer.opts?.unsupported === true;
}
export type DatasetProbe =
  | { kind: 'ome'; metadata: Metadata }
  | { kind: 'array'; state: string }
  | { kind: 'precomputed'; precomputed: PrecomputedInfo }
  | { kind: 'unsupported'; errors: unknown[] };

// Single source of truth for "what will this dataset become in Neuroglancer":
// the cart indicator and checkout both call this, so they cannot disagree.
export async function probeDataset(url: string): Promise<DatasetProbe> {
  try {
    return { kind: 'ome', metadata: await getOmeZarrMetadata(url) };
  } catch (omeError) {
    try {
      const state = await generateStateForPlainZarr(url);
      return { kind: 'array', state };
    } catch (plainError) {
      try {
        return {
          kind: 'precomputed',
          precomputed: await fetchPrecomputedInfo(url)
        };
      } catch (precomputedError) {
        return {
          kind: 'unsupported',
          errors: [omeError, plainError, precomputedError]
        };
      }
    }
  }
}

export type ResolvedCheckoutDataset = {
  url: string;
  /** Null for a dataset in a public bucket, which has no Data Link. */
  sharing_key: string | null;
  url_prefix: string;
  fsp_name: string;
  path: string;
  channel?: string;
  channelIndex?: number;
  label: string;
};

/** The Neuroglancer state-generation preferences, named as in Preferences. */
export type ViewStatePrefs = {
  disableHeuristicalLayerTypeDetection: boolean;
  useLegacyMultichannelApproach: boolean;
  disableNeuroglancerStateGeneration: boolean;
};

export type NgLayer = Record<string, unknown> & { name?: string };
export type NgState = Record<string, unknown> & { layers?: NgLayer[] };

function decodeState(encoded: string | null): NgState | null {
  if (!encoded) {
    return null;
  }
  try {
    return JSON.parse(decodeURIComponent(encoded)) as NgState;
  } catch (error) {
    log.error('Failed to decode generated Neuroglancer state', error);
    return null;
  }
}

// Same thumbnail-edge heuristic the single-dataset preview uses, so the
// metadata panel and the View agree on image vs segmentation.
// ponytail: renders a fresh thumbnail per dataset (not the preview's cached
// one, whose URL differs); cache by dataset if checkout of big carts drags.
async function inferLayerType(url: string): Promise<LayerType> {
  const [thumbnail, error] = await getOmeZarrThumbnail(url);
  if (error) {
    log.debug(`No thumbnail for ${url}, using image layer type: ${error}`);
  }
  return determineLayerType(true, thumbnail);
}

async function generateStateForDataset(
  ds: ResolvedCheckoutDataset,
  prefs: ViewStatePrefs
): Promise<NgState | null> {
  // A channel entry needs the generated per-channel layers to pick from, so
  // it generates state even when "Generate Neuroglancer state" is off.
  const sourceOnly =
    prefs.disableNeuroglancerStateGeneration && ds.channel === undefined;
  const probe = await probeDataset(ds.url);
  if (probe.kind === 'unsupported') {
    log.error(
      `Failed to generate Neuroglancer state for ${ds.url}`,
      ...probe.errors
    );
    return null;
  }
  if (probe.kind === 'precomputed') {
    return precomputedState(ds.url, probe.precomputed, sourceOnly);
  }
  try {
    if (probe.kind === 'array') {
      const state = decodeState(probe.state);
      // Same layer the standalone button builds with generation disabled.
      return state && sourceOnly
        ? {
            ...state,
            layers: state.layers?.map(({ name, source }) => ({
              name,
              source,
              type: 'new'
            }))
          }
        : state;
    }
    const { metadata } = probe;
    const pasteUrlState = () =>
      decodeState(
        generateNeuroglancerStateForDataURL(ds.url, metadata.zarrVersion)
      );
    const multiscale = sourceOnly ? undefined : metadata.multiscales?.[0];
    if (!multiscale) {
      return pasteUrlState();
    }
    try {
      const layerType = prefs.disableHeuristicalLayerTypeDetection
        ? 'image'
        : await inferLayerType(ds.url);
      return decodeState(
        generateNeuroglancerStateForOmeZarr(
          ds.url,
          metadata.zarrVersion,
          layerType,
          multiscale,
          metadata.arr,
          metadata.labels,
          metadata.omero,
          prefs.useLegacyMultichannelApproach || ds.channel !== undefined
        )
      );
    } catch (error) {
      // Same fallback as the standalone button: the layer Neuroglancer makes
      // from a pasted URL, so the dataset still gets a layer to try.
      log.error(`Failed to generate Neuroglancer state for ${ds.url}`, error);
      return pasteUrlState();
    }
  } catch (error) {
    log.error(`Failed to generate Neuroglancer state for ${ds.url}`, error);
    return null;
  }
}

// The generator appends a dataset's OME-NGFF label images after its channel
// layers. Channel layers can be segmentations too, so match on the source:
// `/labels/` after the zarr scheme, not in the dataset's own path.
export function isLabelLayer(layer: NgLayer): boolean {
  return (
    layer.type === 'segmentation' &&
    /\|zarr[23]:\/labels\//.test(JSON.stringify(layer.source) ?? '')
  );
}

// With a channel selection, checkout forces the per-channel layer path, so
// layers are in c-axis index order; pick the selected channel's layer by
// index. `withLabels` adds the dataset's label layers after it; the caller
// sets it for one channel entry per dataset. No channel → keep every layer
// the dataset produced.
function selectLayers(
  state: NgState,
  channelIndex: number | undefined,
  withLabels: boolean
): NgLayer[] {
  const layers = state.layers ?? [];
  if (channelIndex === undefined) {
    return layers;
  }
  const picked = layers[channelIndex];
  if (!picked) {
    return layers;
  }
  const labels = withLabels
    ? layers.filter(l => l !== picked && isLabelLayer(l))
    : [];
  return [picked, ...labels];
}

// ponytail: merge per-dataset generated states instead of refactoring the
// generator to emit objects. Ceiling: cross-dataset coordinate spaces aren't
// reconciled (the first dataset with dimensions wins) — fine for curated read-only
// carts; revisit if mixed-resolution overlays misalign.

// Fileglancer's own rule, not a Neuroglancer default (Neuroglancer never
// archives a layer on its own): image layers from index 4 on start archived,
// mirroring `archived: i >= 4` in the standalone generator's channel loop
// (omezarr-helper.ts, generateFullNeuroglancerStateForOmeZarr). That loop
// never touches label layers, so segmentation layers always stay shown and a
// one-dataset View matches the standalone Neuroglancer button. Keep the two
// in sync. Annotation layers stay shown too: they are overlays, and cheap.
function startsArchived(layer: NgLayer, index: number): boolean {
  return (
    layer.type !== 'segmentation' && layer.type !== 'annotation' && index >= 4
  );
}
export async function buildViewState(
  datasets: ResolvedCheckoutDataset[],
  prefs: ViewStatePrefs
): Promise<{ ng_state: Record<string, unknown>; layers: ViewLayerInput[] }> {
  const combinedLayers: NgLayer[] = [];
  const viewLayers: ViewLayerInput[] = [];
  const unsupported: ResolvedCheckoutDataset[] = [];
  let base: NgState | null = null;
  const taken = new Set<string>();
  // Entries of one dataset share its cached state. When an entry falls back
  // to every layer (the paste-URL state has one), add each layer only once.
  const emitted = new Set<NgLayer>();
  // Labels go after a dataset's last channel entry, as in the no-channel order.
  const lastEntry = new Map(datasets.map(ds => [ds.url, ds]));

  // Every channel entry of a dataset generates the same state; generate it
  // once per dataset and layer path, then slice it per entry. All datasets
  // start up front: each one probes metadata and renders a thumbnail, so
  // awaiting them one at a time would make checkout time grow with cart size.
  const stateCache = new Map<string, Promise<NgState | null>>();
  const cacheKeyFor = (ds: ResolvedCheckoutDataset) =>
    `${ds.url}::${ds.channel !== undefined}`;
  for (const ds of datasets) {
    if (!stateCache.has(cacheKeyFor(ds))) {
      stateCache.set(cacheKeyFor(ds), generateStateForDataset(ds, prefs));
    }
  }

  for (const ds of datasets) {
    const state = await stateCache.get(cacheKeyFor(ds))!;
    if (!state) {
      unsupported.push(ds);
      continue;
    }
    // A precomputed state has no dimensions; take them from the first that does.
    if (!base || (!base.dimensions && state.dimensions)) {
      base = state;
    }
    const withLabels = lastEntry.get(ds.url) === ds;
    for (const layer of selectLayers(state, ds.channelIndex, withLabels)) {
      if (emitted.has(layer)) {
        continue;
      }
      emitted.add(layer);
      const layer_index = combinedLayers.length;
      // Datasets can share layer names (e.g. two with a "DAPI" channel).
      const name = uniqueName(layer.name ?? 'layer', taken);
      taken.add(name);
      combinedLayers.push({
        ...layer,
        name,
        archived: startsArchived(layer, layer_index)
      });
      viewLayers.push({
        sharing_key: ds.sharing_key,
        layer_index,
        channel: isLabelLayer(layer) ? null : (ds.channel ?? null),
        opts: null
      });
    }
  }

  // Unsupported datasets get indices past the real layers: unique, and they
  // never point into ng_state.layers.
  for (const ds of unsupported) {
    viewLayers.push({
      sharing_key: ds.sharing_key,
      layer_index: viewLayers.length,
      channel: ds.channel ?? null,
      opts: { ...UNSUPPORTED_LAYER_OPTS }
    });
  }

  const first = combinedLayers[0];
  const ng_state: Record<string, unknown> = {
    ...(base ?? {}),
    layers: combinedLayers,
    selectedLayer: first ? { visible: true, layer: first.name } : undefined,
    layout: (base?.layout as string) ?? '4panel-alt'
  };
  return { ng_state, layers: viewLayers };
}

// NG requires unique layer names: `name`, else `name (2)`, `name (3)`, …
// NG splits a multichannel OME-Zarr layer `name` into `name <channel>`
// layers, so a name is also taken when one of its split layers exists.
// ponytail: a different dataset named `name <something>` also counts as
// taken; that only costs an unneeded ` (2)`.
function uniqueName(name: string, taken: Set<string>): string {
  const isTaken = (n: string) =>
    [...taken].some(t => t === n || t.startsWith(`${n} `));
  if (!isTaken(name)) {
    return name;
  }
  let n = 2;
  while (isTaken(`${name} (${n})`)) {
    n++;
  }
  return `${name} (${n})`;
}

// Adds layers to an existing View's state. The View keeps its dimensions,
// layout and selected layer. Added layers start archived by the same rule
// as checkout, unless `shown` asks for them to stay visible. Adding a channel
// regenerates its dataset's label layers; those already in the View are
// skipped.
export function appendLayers(
  current: NgState,
  added: NgLayer[],
  shown = false
): NgState {
  const layers = [...(current.layers ?? [])];
  const taken = new Set(
    layers.map(l => l.name).filter((n): n is string => typeof n === 'string')
  );
  const labelUrls = new Set(layers.filter(isLabelLayer).flatMap(sourceUrls));
  for (const layer of added) {
    if (isLabelLayer(layer) && sourceUrls(layer).some(u => labelUrls.has(u))) {
      continue;
    }
    const name = uniqueName(layer.name ?? 'layer', taken);
    taken.add(name);
    layers.push({
      ...layer,
      name,
      archived: !shown && startsArchived(layer, layers.length)
    });
  }
  return { ...current, layers };
}

// Lenient like Python's unquote: a malformed escape stays as it is.
function unquote(text: string): string {
  return text.replace(/(%[0-9A-Fa-f]{2})+/g, run => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

// The server's ngstate.quote_url_prefix: a stored prefix may already be
// percent-encoded, so decode first to encode exactly once.
function quotePrefix(prefix: string): string {
  return encodeURIComponent(unquote(prefix))
    .replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%2F/g, '/');
}

/** A Data Link's part of a source URL: `/{sharing_key}/{url_prefix}`. */
export function dataLinkSegment(sharingKey: string, urlPrefix: string): string {
  return `/${sharingKey}/${quotePrefix(urlPrefix)}`;
}

// A segment ends at `/`, `|`, `?`, `#` or the end, so `/K/img.zarr` never
// matches `/K/img.zarr2` (ngstate._SEGMENT_END on the server).
function segmentPattern(segment: string, flags?: string): RegExp {
  // Links saved before prefixes were encoded once carry %25XX for %XX.
  const escaped = segment
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/%/g, '%(?:25)?');
  return new RegExp(`${escaped}(?=[/|?#]|$)`, flags);
}

// Applies `fix` to each URL in a layer source: a string, a {url} object, or
// an array of either.
function mapSourceUrls(source: unknown, fix: (url: string) => string): unknown {
  if (typeof source === 'string') {
    return fix(source);
  }
  if (Array.isArray(source)) {
    return source.map(s => mapSourceUrls(s, fix));
  }
  if (
    source &&
    typeof source === 'object' &&
    typeof (source as { url?: unknown }).url === 'string'
  ) {
    return { ...source, url: fix((source as { url: string }).url) };
  }
  return source;
}

function sourceUrls(layer: NgLayer): string[] {
  const urls: string[] = [];
  mapSourceUrls(layer.source, url => {
    urls.push(url);
    return url;
  });
  return urls;
}

/** Whether any of the layer's sources uses `segment` (ngstate.layer_uses_segment). */
export function layerUsesSegment(layer: NgLayer, segment: string): boolean {
  const pattern = segmentPattern(segment);
  let found = false;
  mapSourceUrls(layer.source, url => {
    found ||= pattern.test(url);
    return url;
  });
  return found;
}

/**
 * Points every layer source that uses `oldSegment` at `newSegment`, like the
 * server's relink (ngstate.rewrite_layer_segment).
 */
export function rewriteDataLinkSegment(
  state: NgState,
  oldSegment: string,
  newSegment: string
): NgState {
  const pattern = segmentPattern(oldSegment, 'g');
  if (!state.layers) {
    return state;
  }
  return {
    ...state,
    layers: state.layers.map(l =>
      'source' in l
        ? {
            ...l,
            source: mapSourceUrls(l.source, url =>
              url.replace(pattern, () => newSegment)
            )
          }
        : l
    )
  };
}
