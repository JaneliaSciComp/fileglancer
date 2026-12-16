import { describe, it, expect, vi, beforeEach } from 'vitest';

const encoded = (state: unknown) => encodeURIComponent(JSON.stringify(state));

vi.mock('@/omezarr-helper', () => ({
  getOmeZarrMetadata: vi.fn(),
  getOmeZarrThumbnail: vi.fn(),
  determineLayerType: vi.fn(),
  generateNeuroglancerStateForOmeZarr: vi.fn(),
  generateNeuroglancerStateForDataURL: vi.fn(),
  generateStateForPlainZarr: vi.fn()
}));

// Only the fetch is faked; the state builder is the real one.
vi.mock('@/utils/precomputed', async importOriginal => ({
  ...(await importOriginal<typeof import('@/utils/precomputed')>()),
  fetchPrecomputedInfo: vi.fn()
}));

import { fetchPrecomputedInfo } from '@/utils/precomputed';
import {
  getOmeZarrMetadata,
  getOmeZarrThumbnail,
  determineLayerType,
  generateNeuroglancerStateForOmeZarr,
  generateNeuroglancerStateForDataURL,
  generateStateForPlainZarr
} from '@/omezarr-helper';
import {
  appendLayers,
  buildViewState as buildViewStateImpl,
  dataLinkSegment,
  layerUsesSegment,
  rewriteDataLinkSegment,
  probeDataset
} from '@/utils/viewCheckout';

const md = { multiscales: [{}], arr: {}, zarrVersion: 2 };
const buildViewState = (
  datasets: Parameters<typeof buildViewStateImpl>[0],
  detectLayerType = true,
  prefs: Partial<Parameters<typeof buildViewStateImpl>[1]> = {}
) =>
  buildViewStateImpl(datasets, {
    disableHeuristicalLayerTypeDetection: !detectLayerType,
    useLegacyMultichannelApproach: false,
    disableNeuroglancerStateGeneration: false,
    ...prefs
  });

beforeEach(() => {
  (getOmeZarrMetadata as any).mockReset().mockResolvedValue(md);
  (getOmeZarrThumbnail as any).mockReset().mockResolvedValue(['thumb', null]);
  (determineLayerType as any).mockReset().mockResolvedValue('image');
  (generateStateForPlainZarr as any)
    .mockReset()
    .mockRejectedValue(new Error('not a plain array'));
  (fetchPrecomputedInfo as any)
    .mockReset()
    .mockRejectedValue(new Error('no info file'));
  (generateNeuroglancerStateForOmeZarr as any)
    .mockReset()
    .mockImplementation((url: string) =>
      encoded({
        dimensions: { x: [1, 'm'] },
        layout: '4panel-alt',
        layers: [{ name: `${url}-L0`, type: 'image' }]
      })
    );
});

describe('buildViewState', () => {
  const one = {
    url: 'a',
    sharing_key: 'ka',
    url_prefix: 'a',
    fsp_name: 'f',
    path: '/a',
    label: 'A'
  };

  it('uses the inferred layer type for OME-Zarr layers', async () => {
    (determineLayerType as any).mockResolvedValue('segmentation');
    await buildViewState([one], true);
    expect(determineLayerType).toHaveBeenCalledWith(true, 'thumb');
    expect((generateNeuroglancerStateForOmeZarr as any).mock.calls[0][2]).toBe(
      'segmentation'
    );
  });

  it('skips inference when detection is disabled', async () => {
    await buildViewState([one], false);
    expect(getOmeZarrThumbnail).not.toHaveBeenCalled();
    expect((generateNeuroglancerStateForOmeZarr as any).mock.calls[0][2]).toBe(
      'image'
    );
  });

  it('uses the legacy multichannel generator when the preference is on', async () => {
    await buildViewState([one]);
    await buildViewState([one], true, { useLegacyMultichannelApproach: true });
    const calls = (generateNeuroglancerStateForOmeZarr as any).mock.calls;
    expect(calls.map((c: unknown[]) => c[7])).toEqual([false, true]);
  });

  it('builds source-only layers when state generation is disabled', async () => {
    (generateNeuroglancerStateForDataURL as any).mockReturnValue(
      encoded({ layers: [{ name: 'a', source: 'a|zarr2:', type: 'new' }] })
    );
    const off = { disableNeuroglancerStateGeneration: true };
    const { ng_state } = await buildViewState([one], true, off);
    expect(generateNeuroglancerStateForOmeZarr).not.toHaveBeenCalled();
    expect(getOmeZarrThumbnail).not.toHaveBeenCalled();
    expect((ng_state.layers as any[])[0]).toMatchObject({ type: 'new' });

    // A channel entry still needs the generated per-channel layers.
    await buildViewState(
      [{ ...one, channel: 'c0', channelIndex: 0 }],
      true,
      off
    );
    expect(generateNeuroglancerStateForOmeZarr).toHaveBeenCalledTimes(1);

    // Plain arrays drop to the same source-only layer.
    (getOmeZarrMetadata as any).mockRejectedValue(new Error('not ome'));
    (generateStateForPlainZarr as any).mockResolvedValue(
      encoded({
        layers: [{ name: 'a', source: 's', type: 'image', tab: 'rendering' }]
      })
    );
    const plain = await buildViewState([{ ...one, url: 'plain' }], true, off);
    expect((plain.ng_state.layers as any[])[0]).toEqual({
      name: 'a',
      source: 's',
      type: 'new',
      archived: false
    });
  });

  it('concatenates layers across datasets and maps ViewLayerInput', async () => {
    const { ng_state, layers } = await buildViewState([
      {
        url: 'a',
        sharing_key: 'ka',
        url_prefix: 'a',
        fsp_name: 'f',
        path: '/a',
        label: 'A'
      },
      {
        url: 'b',
        sharing_key: 'kb',
        url_prefix: 'b',
        fsp_name: 'f',
        path: '/b',
        channel: 'GFP',
        label: 'B'
      }
    ]);
    const stateLayers = (ng_state as any).layers;
    expect(stateLayers).toHaveLength(2);
    expect((ng_state as any).dimensions).toEqual({ x: [1, 'm'] }); // first dataset's dims kept
    expect(layers).toEqual([
      { sharing_key: 'ka', layer_index: 0, channel: null, opts: null },
      { sharing_key: 'kb', layer_index: 1, channel: 'GFP', opts: null }
    ]);
  });

  it('falls back to the data-URL generator when there are no multiscales', async () => {
    (getOmeZarrMetadata as any).mockResolvedValue({
      multiscales: undefined,
      arr: {},
      zarrVersion: 2
    });
    (
      (await import('@/omezarr-helper'))
        .generateNeuroglancerStateForDataURL as any
    ).mockReturnValue(encoded({ layers: [{ name: 'fallback' }] }));
    const { ng_state } = await buildViewState([
      {
        url: 'a',
        sharing_key: 'ka',
        url_prefix: 'a',
        fsp_name: 'f',
        path: '/a',
        label: 'A'
      }
    ]);
    expect((ng_state as any).layers).toHaveLength(1);
  });

  it('falls back to a plain-array layer when the dataset is not OME-Zarr', async () => {
    // Both cart entries are bare Zarr arrays: OME metadata throws, plain-array
    // generation succeeds, so each still contributes one layer.
    (getOmeZarrMetadata as any).mockRejectedValue(new Error('not a group'));
    (generateStateForPlainZarr as any).mockImplementation((url: string) =>
      encoded({ layers: [{ name: `${url}-plain` }] })
    );
    const { ng_state, layers } = await buildViewState([
      {
        url: 'a',
        sharing_key: 'ka',
        url_prefix: 'a',
        fsp_name: 'f',
        path: '/a',
        label: 'A'
      },
      {
        url: 'b',
        sharing_key: 'kb',
        url_prefix: 'b',
        fsp_name: 'f',
        path: '/b',
        label: 'B'
      }
    ]);
    expect((ng_state as any).layers).toHaveLength(2);
    expect(layers).toEqual([
      { sharing_key: 'ka', layer_index: 0, channel: null, opts: null },
      { sharing_key: 'kb', layer_index: 1, channel: null, opts: null }
    ]);
  });

  it('adds a Neuroglancer precomputed dataset as a layer', async () => {
    (getOmeZarrMetadata as any).mockRejectedValue(new Error('not ome'));
    (fetchPrecomputedInfo as any).mockResolvedValue({
      kind: 'annotations',
      layerType: 'annotation',
      info: {}
    });
    const ds = { ...one, url: 'https://h/files/ka/crops' };
    const { ng_state, layers } = await buildViewState([ds]);
    expect(ng_state.layers).toEqual([
      {
        name: 'crops',
        source: 'precomputed://https://h/files/ka/crops',
        type: 'annotation',
        archived: false
      }
    ]);
    expect(layers).toEqual([
      { sharing_key: 'ka', layer_index: 0, channel: null, opts: null }
    ]);
  });

  it('takes dimensions from the first dataset that has them', async () => {
    (getOmeZarrMetadata as any).mockImplementation((url: string) =>
      url === 'crops' ? Promise.reject(new Error('not ome')) : md
    );
    (fetchPrecomputedInfo as any).mockResolvedValue({
      kind: 'annotations',
      layerType: 'annotation',
      info: {}
    });
    const { ng_state } = await buildViewState([{ ...one, url: 'crops' }, one]);
    expect(ng_state.dimensions).toEqual({ x: [1, 'm'] });
    expect((ng_state.layers as any[]).map(l => l.name)).toEqual([
      'crops',
      'a-L0'
    ]);
  });

  it('keeps annotation layers shown past index 4', async () => {
    (getOmeZarrMetadata as any).mockImplementation((url: string) =>
      url === 'crops' ? Promise.reject(new Error('not ome')) : md
    );
    (fetchPrecomputedInfo as any).mockResolvedValue({
      kind: 'annotations',
      layerType: 'annotation',
      info: {}
    });
    const images = ['a', 'b', 'c', 'd', 'e'].map(url => ({ ...one, url }));
    const { ng_state } = await buildViewState([
      ...images,
      { ...one, url: 'crops' }
    ]);
    expect((ng_state.layers as any[]).map(l => l.archived)).toEqual([
      false,
      false,
      false,
      false,
      true,
      false
    ]);
  });

  it('records an unsupported dataset as a layer-less source, keeping the rest', async () => {
    // OME metadata throws AND plain-array generation throws (plain directory /
    // moved / not a Zarr array) → no NG layer, but still a ViewLayer flagged
    // unsupported so the Views table can list it as a source.
    (getOmeZarrMetadata as any).mockRejectedValueOnce(new Error('gone'));
    (generateStateForPlainZarr as any).mockRejectedValueOnce(
      new Error('also gone')
    );
    const { ng_state, layers } = await buildViewState([
      {
        url: 'a',
        sharing_key: 'ka',
        url_prefix: 'a',
        fsp_name: 'f',
        path: '/a',
        label: 'A'
      },
      {
        url: 'b',
        sharing_key: 'kb',
        url_prefix: 'b',
        fsp_name: 'f',
        path: '/b',
        label: 'B'
      }
    ]);
    expect((ng_state as any).layers).toHaveLength(1);
    expect(layers).toEqual([
      { sharing_key: 'kb', layer_index: 0, channel: null, opts: null },
      {
        sharing_key: 'ka',
        layer_index: 1,
        channel: null,
        opts: { unsupported: true }
      }
    ]);
  });

  it('falls back to the paste-URL layer when OME generation throws', async () => {
    // The probe succeeds (OME metadata loads), but state generation itself
    // throws (e.g. a malformed multiscale). Like the standalone button, the
    // dataset still gets the layer Neuroglancer makes from a pasted URL.
    (generateNeuroglancerStateForOmeZarr as any).mockImplementationOnce(() => {
      throw new Error('bad multiscale');
    });
    (generateNeuroglancerStateForDataURL as any).mockReturnValue(
      encoded({ layers: [{ name: 'a', source: 'a|zarr2:', type: 'new' }] })
    );
    const { ng_state, layers } = await buildViewState([
      {
        url: 'a',
        sharing_key: 'ka',
        url_prefix: 'a',
        fsp_name: 'f',
        path: '/a',
        label: 'A'
      },
      {
        url: 'b',
        sharing_key: 'kb',
        url_prefix: 'b',
        fsp_name: 'f',
        path: '/b',
        label: 'B'
      }
    ]);
    expect(generateNeuroglancerStateForDataURL).toHaveBeenCalledWith('a', 2);
    expect((ng_state as any).layers).toEqual([
      { name: 'a', source: 'a|zarr2:', type: 'new', archived: false },
      { name: 'b-L0', type: 'image', archived: false }
    ]);
    // The fallback state has no dimensions; the generated one supplies them.
    expect(ng_state.dimensions).toEqual({ x: [1, 'm'] });
    expect(layers).toEqual([
      { sharing_key: 'ka', layer_index: 0, channel: null, opts: null },
      { sharing_key: 'kb', layer_index: 1, channel: null, opts: null }
    ]);
  });

  it('selects the layer at the requested channel index', async () => {
    (generateNeuroglancerStateForOmeZarr as any).mockReturnValue(
      encoded({
        layers: [
          { name: 'DAPI', type: 'image' },
          { name: 'GFP', type: 'image' }
        ]
      })
    );
    const { ng_state } = await buildViewState([
      {
        url: 'a',
        sharing_key: 'ka',
        url_prefix: 'a',
        fsp_name: 'f',
        path: '/a',
        channel: 'GFP',
        channelIndex: 1,
        label: 'A'
      }
    ]);
    expect((ng_state as any).layers).toEqual([
      { name: 'GFP', type: 'image', archived: false }
    ]);
  });

  it('generates state once for several channel entries of one dataset', async () => {
    (generateNeuroglancerStateForOmeZarr as any).mockReturnValue(
      encoded({
        layers: [
          { name: 'DAPI', type: 'image' },
          { name: 'GFP', type: 'image' }
        ]
      })
    );
    const entry = {
      url: 'a',
      sharing_key: 'ka',
      url_prefix: 'a',
      fsp_name: 'f',
      path: '/a',
      label: 'A'
    };
    const { ng_state } = await buildViewState([
      { ...entry, channel: 'DAPI', channelIndex: 0 },
      { ...entry, channel: 'GFP', channelIndex: 1 }
    ]);
    expect(getOmeZarrMetadata).toHaveBeenCalledTimes(1);
    expect(generateNeuroglancerStateForOmeZarr).toHaveBeenCalledTimes(1);
    expect((ng_state as any).layers.map((l: any) => l.name)).toEqual([
      'DAPI',
      'GFP'
    ]);
  });

  it('selects one per-channel layer per channel entry by index', async () => {
    // Checkout forces the per-channel layer path when a channel is selected
    // (8th generator arg = true), yielding layers in c-axis index order.
    (generateNeuroglancerStateForOmeZarr as any).mockImplementation(
      (...args: unknown[]) => {
        const perChannel = args[7] === true;
        return encoded({
          layers: perChannel
            ? [
                { name: 'Ch0', localPosition: [0] },
                { name: 'Ch1', localPosition: [1] },
                { name: 'Ch2', localPosition: [2] },
                { name: 'Ch3', localPosition: [3] }
              ]
            : [{ name: 'combined', localPosition: [] }]
        });
      }
    );

    const noChannel = await buildViewState([
      {
        url: 'a',
        sharing_key: 'ka',
        url_prefix: 'a',
        fsp_name: 'f',
        path: '/a',
        label: 'A'
      }
    ]);
    expect((noChannel.ng_state as any).layers).toHaveLength(1);

    const twoChannels = await buildViewState([
      {
        url: 'a',
        sharing_key: 'ka',
        url_prefix: 'a',
        fsp_name: 'f',
        path: '/a',
        channel: 'Ch0',
        channelIndex: 0,
        label: 'A'
      },
      {
        url: 'a',
        sharing_key: 'ka',
        url_prefix: 'a',
        fsp_name: 'f',
        path: '/a',
        channel: 'Ch2',
        channelIndex: 2,
        label: 'A'
      }
    ]);
    const layers = (twoChannels.ng_state as any).layers;
    expect(layers).toHaveLength(2);
    expect(layers[0].localPosition).toEqual([0]);
    expect(layers[1].localPosition).toEqual([2]);
  });
  it("keeps a dataset's label layers once when channels are selected", async () => {
    (generateNeuroglancerStateForOmeZarr as any).mockReturnValue(
      encoded({
        layers: [
          // A label image checked out on its own: `/labels/` in its path.
          { name: 'DAPI', type: 'segmentation', source: 'x/labels/a/|zarr2:' },
          { name: 'GFP', type: 'segmentation', source: 'x/labels/a/|zarr2:' },
          {
            name: 'cells',
            type: 'segmentation',
            source: 'x/labels/a/|zarr2:/labels/cells'
          }
        ]
      })
    );
    const entry = {
      url: 'a',
      sharing_key: 'ka',
      url_prefix: 'a',
      fsp_name: 'f',
      path: '/a',
      label: 'A'
    };
    const { ng_state, layers } = await buildViewState([
      { ...entry, channel: 'DAPI', channelIndex: 0 },
      { ...entry, channel: 'GFP', channelIndex: 1 }
    ]);
    expect((ng_state as any).layers.map((l: any) => l.name)).toEqual([
      'DAPI',
      'GFP',
      'cells'
    ]);
    // A label layer is not one of the dataset's channels.
    expect(layers.map(l => l.channel)).toEqual(['DAPI', 'GFP', null]);
  });

  it('adds the paste-URL fallback layer once for several channel entries', async () => {
    (generateNeuroglancerStateForOmeZarr as any).mockImplementation(() => {
      throw new Error('bad multiscale');
    });
    (generateNeuroglancerStateForDataURL as any).mockReturnValue(
      encoded({ layers: [{ name: 'a', source: 'a|zarr2:', type: 'new' }] })
    );
    const entry = {
      url: 'a',
      sharing_key: 'ka',
      url_prefix: 'a',
      fsp_name: 'f',
      path: '/a',
      label: 'A'
    };
    const { ng_state, layers } = await buildViewState([
      { ...entry, channel: 'DAPI', channelIndex: 0 },
      { ...entry, channel: 'GFP', channelIndex: 1 }
    ]);
    expect((ng_state as any).layers.map((l: any) => l.name)).toEqual(['a']);
    expect(layers).toHaveLength(1);
  });

  it("keeps a dataset's label layers shown past index 4", async () => {
    (generateNeuroglancerStateForOmeZarr as any).mockImplementation(() =>
      encoded({
        layers: [
          { name: 'raw', type: 'image' },
          ...['l1', 'l2', 'l3', 'l4', 'l5'].map(name => ({
            name,
            type: 'segmentation'
          }))
        ]
      })
    );
    const { ng_state } = await buildViewState([
      {
        url: 'a',
        sharing_key: 'ka',
        url_prefix: 'a',
        fsp_name: 'f',
        path: '/a',
        label: 'A'
      }
    ]);
    expect((ng_state as any).layers.map((l: any) => l.archived)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false
    ]);
  });

  it('renames layers that would share a name across datasets', async () => {
    (generateNeuroglancerStateForOmeZarr as any).mockReturnValue(
      encoded({ layers: [{ name: 'DAPI' }] })
    );
    const ds = (path: string) => ({
      url: path,
      sharing_key: path,
      url_prefix: path,
      fsp_name: 'f',
      path,
      label: path
    });
    const { ng_state } = await buildViewState([ds('/a'), ds('/b')]);
    expect((ng_state as any).layers.map((l: any) => l.name)).toEqual([
      'DAPI',
      'DAPI (2)'
    ]);
  });
});

describe('probeDataset', () => {
  it('reports ome when OME metadata loads', async () => {
    const metadata = { multiscales: [{}], zarrVersion: 3 };
    (getOmeZarrMetadata as any).mockResolvedValueOnce(metadata);
    expect(await probeDataset('u')).toEqual({ kind: 'ome', metadata });
  });

  it('falls back to array when only a plain Zarr array loads', async () => {
    (getOmeZarrMetadata as any).mockRejectedValueOnce(new Error('no ome'));
    (generateStateForPlainZarr as any).mockResolvedValueOnce('%7B%7D');
    expect(await probeDataset('u')).toEqual({ kind: 'array', state: '%7B%7D' });
  });

  it('falls back to precomputed when it is not a Zarr but has a valid info', async () => {
    const precomputed = { kind: 'volume', layerType: 'image', info: {} };
    (getOmeZarrMetadata as any).mockRejectedValueOnce(new Error('no ome'));
    (fetchPrecomputedInfo as any).mockResolvedValueOnce(precomputed);
    expect(await probeDataset('u')).toEqual({
      kind: 'precomputed',
      precomputed
    });
  });

  it('reports unsupported when nothing loads, carrying every failure cause', async () => {
    (getOmeZarrMetadata as any).mockRejectedValueOnce(new Error('no ome'));
    (generateStateForPlainZarr as any).mockRejectedValueOnce(
      new Error('no array')
    );
    const probe = await probeDataset('u');
    expect(probe).toMatchObject({ kind: 'unsupported' });
    expect((probe as { errors: unknown[] }).errors).toHaveLength(3);
  });
});

describe('appendLayers', () => {
  it("appends after the existing layers and keeps the View's own settings", () => {
    const current = {
      dimensions: { x: [1, 'm'] },
      layout: 'xy',
      selectedLayer: { visible: true, layer: 'a' },
      layers: [{ name: 'a', source: 'zarr://a' }]
    };
    const merged = appendLayers(current, [{ name: 'b', source: 'zarr://b' }]);
    expect(merged.dimensions).toEqual({ x: [1, 'm'] });
    expect(merged.layout).toBe('xy');
    expect(merged.selectedLayer).toEqual({ visible: true, layer: 'a' });
    expect(merged.layers?.map(l => l.name)).toEqual(['a', 'b']);
    expect(current.layers).toHaveLength(1); // input not mutated
  });

  it('skips an added label layer that is already in the View', () => {
    const label = (name: string) => ({
      name,
      type: 'segmentation',
      source: `zarr://a/|zarr2:/labels/${name}`
    });
    const merged = appendLayers(
      { layers: [{ name: 'DAPI' }, label('cells')] },
      [{ name: 'GFP' }, label('cells'), label('nuclei')]
    );
    expect(merged.layers?.map(l => l.name)).toEqual([
      'DAPI',
      'cells',
      'GFP',
      'nuclei'
    ]);
  });

  it('de-duplicates names against existing and added layers', () => {
    const merged = appendLayers(
      { layers: [{ name: 'a' }, { name: 'a (2)' }] },
      [{ name: 'a' }, { name: 'a' }, { name: 'b' }]
    );
    expect(merged.layers?.map(l => l.name)).toEqual([
      'a',
      'a (2)',
      'a (3)',
      'a (4)',
      'b'
    ]);
  });

  it("treats NG's per-channel split layers as taking the name", () => {
    // NG split an earlier `img.zarr` layer into `img.zarr <channel>` layers.
    const merged = appendLayers(
      { layers: [{ name: 'img.zarr DAPI' }, { name: 'img.zarr (2) DAPI' }] },
      [{ name: 'img.zarr' }]
    );
    expect(merged.layers?.[2].name).toBe('img.zarr (3)');
  });

  it('keeps added layers shown past index 4 when asked', () => {
    const merged = appendLayers(
      { layers: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }] },
      [{ name: 'e' }],
      true
    );
    expect(merged.layers?.[4].archived).toBe(false);
  });

  it('archives added layers from index 4 on and leaves existing layers alone', () => {
    const merged = appendLayers(
      {
        layers: [{ name: 'a', archived: true }, { name: 'b' }, { name: 'c' }]
      },
      [{ name: 'd', archived: true }, { name: 'e' }]
    );
    expect(merged.layers?.map(l => l.archived)).toEqual([
      true,
      undefined,
      undefined,
      false,
      true
    ]);
  });

  it('keeps appended label layers shown past index 4', () => {
    const merged = appendLayers(
      { layers: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }] },
      [
        { name: 'e', type: 'image' },
        { name: 'f', type: 'segmentation' }
      ]
    );
    expect(merged.layers?.slice(4).map(l => l.archived)).toEqual([true, false]);
  });

  it('handles a state without layers', () => {
    expect(appendLayers({ layout: 'xy' }, [{ name: 'a' }]).layers).toEqual([
      { name: 'a', archived: false }
    ]);
  });
});

describe('dataLinkSegment', () => {
  it("quotes the prefix like the server's quote(prefix, safe='/')", () => {
    expect(dataLinkSegment('K', "a b/c(1)!'*.zarr")).toBe(
      '/K/a%20b/c%281%29%21%27%2A.zarr'
    );
  });

  it('encodes a stored percent-encoded prefix once', () => {
    expect(dataLinkSegment('K', 'my%20data')).toBe('/K/my%20data');
    expect(dataLinkSegment('K', '100%')).toBe('/K/100%25');
  });

  it('matches links saved double-encoded', () => {
    const segment = dataLinkSegment('K', 'my%20data');
    for (const source of [
      'https://p/K/my%20data/0',
      'https://p/K/my%2520data/0'
    ]) {
      expect(layerUsesSegment({ source }, segment)).toBe(true);
    }
    expect(
      layerUsesSegment({ source: 'https://p/K/my%2525data' }, segment)
    ).toBe(false);
  });
});

describe('rewriteDataLinkSegment', () => {
  it('rewrites string, {url} and list sources, whole segments only', () => {
    const state = {
      layout: 'xy',
      layers: [
        { name: 'a', source: 'zarr://http://h/files/OLD/img.zarr/|zarr2:' },
        { name: 'b', source: { url: 'http://h/files/OLD/img.zarr' } },
        { name: 'c', source: ['http://h/files/OLD/img.zarr2'] },
        { name: 'd' }
      ]
    };
    const out = rewriteDataLinkSegment(state, '/OLD/img.zarr', '/NEW/img.zarr');
    expect(out.layout).toBe('xy');
    expect(out.layers?.map(l => l.source)).toEqual([
      'zarr://http://h/files/NEW/img.zarr/|zarr2:',
      { url: 'http://h/files/NEW/img.zarr' },
      ['http://h/files/OLD/img.zarr2'],
      undefined
    ]);
  });
});
