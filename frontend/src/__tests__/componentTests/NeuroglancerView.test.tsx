import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import toast from 'react-hot-toast';
import { StaleViewError } from '@/queries/viewQueries';
import type { View } from '@/queries/viewQueries';
import { makeFakeBridge } from '@/__tests__/mocks/fakeNeuroglancer';

const { useViewStateByReadKey } = vi.hoisted(() => ({
  useViewStateByReadKey: vi.fn()
}));
const useViewsQuery = vi.hoisted(() => vi.fn(() => ({ data: [] as View[] })));
const mutateAsync = vi.hoisted(() => vi.fn());
const viewsRefetch = vi.hoisted(() => vi.fn());
const route = vi.hoisted(() => ({
  readKey: 'rk1',
  snapshotKey: 'snapkey1'
}));
const navigate = vi.hoisted(() => vi.fn());
const createSnapshot = vi.hoisted(() => vi.fn());
const restoreSnapshot = vi.hoisted(() => vi.fn());
const { bridgeRef } = vi.hoisted(() => ({
  bridgeRef: {
    current: null as null | ReturnType<
      typeof import('@/__tests__/mocks/fakeNeuroglancer').makeFakeBridge
    >
  }
}));
vi.mock('@/hooks/useNeuroglancerViewer', () => ({
  useNeuroglancerViewer: () => bridgeRef.current!.bridge
}));
vi.mock('@/queries/viewQueries', async importOriginal => ({
  ...(await importOriginal<typeof import('@/queries/viewQueries')>()),
  useViewStateByReadKey
}));
const { adoptSpy } = vi.hoisted(() => ({ adoptSpy: vi.fn() }));
vi.mock('@/hooks/useViewAutosave', async importOriginal => {
  const actual =
    await importOriginal<typeof import('@/hooks/useViewAutosave')>();
  return {
    ...actual,
    useViewAutosave: (...args: Parameters<typeof actual.useViewAutosave>) => {
      const result = actual.useViewAutosave(...args);
      return {
        ...result,
        adoptVersion: (v: number) => {
          adoptSpy(v);
          result.adoptVersion(v);
        }
      };
    }
  };
});
vi.mock('@/queries/versionQuery', () => ({
  default: () => ({ data: { version: '9.9.9' }, isPending: false })
}));
vi.mock('@/contexts/ViewsContext', () => ({
  useViewsContext: () => ({
    allViewsQuery: { ...useViewsQuery(), refetch: viewsRefetch },
    updateViewMutation: { mutateAsync },
    createViewSnapshotMutation: { mutateAsync: createSnapshot },
    restoreViewSnapshotMutation: { mutateAsync: restoreSnapshot }
  })
}));
const ngBase = vi.hoisted(() => ({
  current: 'https://ng.example/' as string | null
}));
vi.mock('@/hooks/useDefaultNeuroglancerBaseUrl', () => ({
  useInternalNeuroglancerBaseUrl: () => ngBase.current,
  useDefaultNeuroglancerBaseUrl: () => 'https://ng-preferred.example/'
}));
vi.mock('react-router', () => ({
  useParams: () => ({
    readKey: route.readKey,
    snapshotKey: route.snapshotKey
  }),
  useNavigate: () => navigate,
  Link: ({ to, children }: { to: string; children: ReactNode }) =>
    createElement('a', { href: to }, children)
}));

const { copyToClipboard } = vi.hoisted(() => ({
  copyToClipboard: vi.fn()
}));
vi.mock('@/utils/copyText', () => ({ copyToClipboard }));
const downloadTextFile = vi.hoisted(() => vi.fn());
vi.mock('@/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@/utils')>()),
  downloadTextFile
}));

vi.mock('@/components/ui/Navbar/ProfileMenu', () => ({
  default: () => <div data-testid="profile-menu" />
}));

// ponytail: FgTooltip.Trigger duplicates its aria-label onto a wrapping div
// (see FgTooltip.tsx), which breaks getByLabelText with two matches. Mirror
// InlineNameEditor.test.tsx and strip the wrapper in tests.
vi.mock('@/components/ui/widgets/FgTooltip', () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>
}));

vi.mock('@/components/ui/Views/ViewBrokenBanner', () => ({
  default: ({
    onRelink
  }: {
    onRelink: (t: {
      fsp_name: string;
      path: string;
      displayPath: string;
    }) => void;
  }) => (
    <button
      onClick={() =>
        onRelink({ fsp_name: 'fsp', path: 'a.zarr', displayPath: 'a.zarr' })
      }
      type="button"
    >
      banner relink
    </button>
  )
}));
vi.mock('@/components/ui/Views/ViewerSidebar', () => ({
  default: ({
    bridge,
    editState,
    onRestored,
    onTakeSnapshot,
    tab,
    viewLayers
  }: {
    onRestored: (v: unknown) => void;
    onTakeSnapshot: () => void;
    tab: string;
    viewLayers: { path: string | null }[];
    bridge: { setState: (s: Record<string, unknown>) => void };
    editState: {
      markEdited: () => void;
      addSources: (keys: string[]) => void;
      removeSource: (key: string) => void;
      recordAdded: (datasets: unknown[]) => void;
    };
  }) => (
    <aside
      aria-label="View data sidebar"
      data-sources={viewLayers.map(l => l.path).join(',')}
      data-tab={tab}
    >
      <button
        onClick={() =>
          onRestored({ ng_state: { restored: true }, state_version: 7 })
        }
        type="button"
      >
        fake restore
      </button>
      <button onClick={onTakeSnapshot} type="button">
        fake take snapshot
      </button>
      <button onClick={() => editState.addSources(['plainKey'])} type="button">
        fake add unsupported
      </button>
      <button onClick={() => editState.removeSource('savedKey')} type="button">
        fake remove unsupported
      </button>
      <button
        onClick={() => {
          bridge.setState({ layers: [{ name: 'L0' }, { name: 'added' }] });
          editState.recordAdded([{ url: 'u' }]);
          editState.markEdited();
        }}
        type="button"
      >
        fake add
      </button>
    </aside>
  )
}));
vi.mock('@/components/ui/Dialogs/RelinkDialog', () => ({
  default: ({ onRelinked }: { onRelinked?: () => void }) => (
    <button onClick={() => onRelinked?.()} type="button">
      dialog relinked
    </button>
  )
}));

import NeuroglancerView from '@/components/NeuroglancerView';

const OWNED = {
  short_key: 'sk1',
  read_key: 'rk1',
  name: 'Mine',
  ng_state: {},
  sharing_mode: 'read',
  owner: 'me',
  created_at: '',
  updated_at: '',
  layers: [],
  snapshots: [],
  state_version: 0
} as unknown as View;
const LIVE = { layers: [{ name: 'L0' }], layout: '4panel' };

function renderViewer(options: { title?: string } = {}) {
  useViewStateByReadKey.mockReturnValue({
    data: { title: options.title, layers: [{ name: 'L0' }] },
    isPending: false,
    isError: false
  });
  return render(<NeuroglancerView />);
}

const tick = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });
const settle = () => act(async () => {});

/** A user edit, then the edit-state compare (300 ms); no autosave yet. */
function edit(state: Record<string, unknown> = LIVE) {
  act(() => bridgeRef.current!.interact());
  act(() => bridgeRef.current!.change(state));
  tick(300);
}

/** An edit followed by its autosave write, settled. */
async function editAndAutosave(state: Record<string, unknown> = LIVE) {
  edit(state);
  tick(2000);
  await settle();
}

describe('NeuroglancerView', () => {
  beforeEach(() => {
    copyToClipboard.mockReset();
    copyToClipboard.mockResolvedValue({ success: true });
    useViewsQuery.mockReturnValue({ data: [] });
    ngBase.current = 'https://ng.example/';
    mutateAsync.mockReset();
    downloadTextFile.mockReset();
    mutateAsync.mockResolvedValue({ ...OWNED, state_version: 1 });
    viewsRefetch.mockReset();
    viewsRefetch.mockResolvedValue({ data: [OWNED] });
    route.readKey = 'rk1';
    bridgeRef.current = makeFakeBridge({ layers: [{ name: 'L0' }] });
  });

  it('shows a loading state while pending', () => {
    useViewStateByReadKey.mockReturnValue({
      data: undefined,
      isPending: true,
      isError: false
    });
    render(<NeuroglancerView />);
    expect(screen.getByText(/loading/i)).toBeInTheDocument();
  });

  it('says the load failed, not that the View is gone, on a server error', () => {
    useViewStateByReadKey.mockReturnValue({
      data: undefined,
      isPending: false,
      isError: true,
      error: new Error('500 Internal Server Error')
    });
    render(<NeuroglancerView />);
    expect(
      screen.getByText(
        "Couldn't load this View: 500 Internal Server Error. Try reloading the page."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/doesn't exist/)).toBeNull();
  });

  it('shows "not found" when the key resolves to null', () => {
    useViewStateByReadKey.mockReturnValue({
      data: null,
      isPending: false,
      isError: false
    });
    render(<NeuroglancerView />);
    expect(
      screen.getByText(
        "This View doesn't exist. It may have been deleted, or it was a scratch View that expired."
      )
    ).toBeInTheDocument();
  });

  describe('snapshot page', () => {
    const SNAP = {
      key: 'snapkey1',
      name: 'Fig 3',
      created_at: '',
      broken: false
    };
    const OWNED_SNAP = { ...OWNED, name: 'Cortex', snapshots: [SNAP] } as View;
    const moved = { layers: [{ name: 'L0' }], layout: '3d' };

    function renderSnapshot(title = 'Cortex – Fig 3') {
      useViewStateByReadKey.mockReturnValue({
        data: { title, layers: [{ name: 'L0' }] },
        isPending: false,
        isError: false
      });
      return render(<NeuroglancerView snapshot />);
    }

    beforeEach(() => {
      createSnapshot.mockReset();
      createSnapshot.mockResolvedValue({ ...SNAP, key: 'newkey' });
      restoreSnapshot.mockReset();
      restoreSnapshot.mockResolvedValue(OWNED_SNAP);
      navigate.mockReset();
    });

    it('is read-only for a non-owner and hides the View link', () => {
      renderSnapshot();
      expect(screen.getByText('Snapshot: Cortex – Fig 3')).toBeInTheDocument();
      expect(
        screen.queryByRole('link', { name: /open live view/i })
      ).toBeNull();
      expect(screen.queryByText(/saved|saving/i)).toBeNull();
      expect(
        screen.queryByRole('button', { name: /take snapshot/i })
      ).toBeNull();
      expect(screen.queryByRole('button', { name: 'Snapshots' })).toBeNull();
    });

    it('copies the snapshot link', async () => {
      renderSnapshot();
      await userEvent.click(
        screen.getByRole('button', { name: 'Copy link to share' })
      );
      expect(copyToClipboard).toHaveBeenCalledWith(
        `${window.location.origin}/snapshot/snapkey1`
      );
    });

    it('shows the owner both names and a link to the live View', () => {
      useViewsQuery.mockReturnValue({ data: [OWNED_SNAP] });
      renderSnapshot();
      expect(
        screen.getByText("Snapshot 'Fig 3' of Cortex")
      ).toBeInTheDocument();
      expect(
        screen.getByRole('link', { name: 'Open live View' })
      ).toHaveAttribute('href', '/view/rk1');
      expect(
        screen.queryByRole('button', { name: /restore|take snapshot/i })
      ).toBeNull();
      expect(screen.queryByLabelText('View data sidebar')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Snapshots' })).toBeNull();
    });

    it('never writes an owner edit', async () => {
      vi.useFakeTimers();
      try {
        useViewsQuery.mockReturnValue({ data: [OWNED_SNAP] });
        renderSnapshot();
        edit(moved);
        tick(2000);
        await settle();
        expect(mutateAsync).not.toHaveBeenCalled();
        expect(createSnapshot).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows the snapshot message for an unknown key', () => {
      useViewStateByReadKey.mockReturnValue({
        data: null,
        isPending: false,
        isError: false
      });
      render(<NeuroglancerView snapshot />);
      expect(
        screen.getByText(
          "This snapshot doesn't exist. It may have been deleted."
        )
      ).toBeInTheDocument();
    });
  });

  it('iframes Neuroglancer with the inline state and shows the export actions', () => {
    useViewStateByReadKey.mockReturnValue({
      data: { title: 'My View', layers: [{ name: 'L0' }] },
      isPending: false,
      isError: false
    });
    render(<NeuroglancerView />);
    const iframe = screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement;
    // The version query busts a stale cached Neuroglancer index.html.
    expect(iframe.src).toContain('https://ng.example/?v=9.9.9#!');
    expect(iframe.src).toContain(
      encodeURIComponent(
        JSON.stringify({ title: 'My View', layers: [{ name: 'L0' }] })
      )
    );
    expect(screen.getAllByText('My View').length).toBeGreaterThan(0);
    expect(
      screen.getByRole('button', { name: /copy link/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /download json/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /open in neuroglancer/i })
    ).toBeInTheDocument();
  });

  it('cache-busts a relative Neuroglancer base URL', () => {
    ngBase.current = '/neuroglancer/';
    useViewStateByReadKey.mockReturnValue({
      data: { title: 'My View', layers: [] },
      isPending: false,
      isError: false
    });
    render(<NeuroglancerView />);
    const iframe = screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement;
    expect(iframe.src).toContain('/neuroglancer/?v=9.9.9#!');
  });

  it('shows a breadcrumb linking back to the Views list', () => {
    useViewStateByReadKey.mockReturnValue({
      data: { title: 'My View', layers: [{ name: 'L0' }] },
      isPending: false,
      isError: false
    });
    render(<NeuroglancerView />);
    const crumbLink = screen.getByRole('link', { name: /^views$/i });
    expect(crumbLink).toHaveAttribute('href', '/ngviews');
  });

  it('falls back to "Untitled View" when the view has no title', () => {
    useViewStateByReadKey.mockReturnValue({
      data: { layers: [{ name: 'L0' }] },
      isPending: false,
      isError: false
    });
    render(<NeuroglancerView />);
    expect(screen.getAllByText('Untitled View').length).toBeGreaterThan(0);
  });

  it('copies the canonical short link (not the external URL) when "Copy link to share" is clicked', async () => {
    const user = userEvent.setup();
    useViewStateByReadKey.mockReturnValue({
      data: { title: 'My View', layers: [{ name: 'L0' }] },
      isPending: false,
      isError: false
    });
    render(<NeuroglancerView />);
    await user.click(
      screen.getByRole('button', { name: 'Copy link to share' })
    );
    expect(copyToClipboard).toHaveBeenCalledWith(
      `${window.location.origin}/view/rk1`
    );
    expect(copyToClipboard).not.toHaveBeenCalledWith(
      expect.stringContaining('https://ng.example/')
    );
    expect(toast.success).toHaveBeenCalledWith('View link copied');
  });

  it('shows the owned View name with a rename control', async () => {
    useViewsQuery.mockReturnValue({ data: [OWNED] });
    renderViewer();
    expect(await screen.findByText('Mine')).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('Edit view name'));
    await userEvent.clear(screen.getByRole('textbox'));
    await userEvent.type(screen.getByRole('textbox'), 'Renamed{Enter}');
    expect(mutateAsync).toHaveBeenCalledWith({
      short_key: 'sk1',
      name: 'Renamed'
    });
  });

  it('shows a read-only title without a rename control when the View is not owned', () => {
    useViewsQuery.mockReturnValue({ data: [] });
    renderViewer({ title: 'Theirs' });
    expect(screen.getByText('Theirs')).toBeInTheDocument();
    expect(screen.queryByLabelText('Edit view name')).not.toBeInTheDocument();
  });

  describe('autosave', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('writes the live viewer state 2 s after the last change', async () => {
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      renderViewer();
      edit();
      tick(1999);
      expect(mutateAsync).not.toHaveBeenCalled();
      tick(1);
      expect(mutateAsync).toHaveBeenCalledWith({
        short_key: 'sk1',
        ng_state: LIVE,
        state_version: 0
      });
      expect(screen.getByRole('status')).toHaveTextContent('Saving…');
      await settle();
      expect(screen.getByRole('status')).toHaveTextContent('Saved');
    });

    it('does not change the iframe src when an autosave completes', async () => {
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      const { rerender } = renderViewer();
      const before = screen.getByTitle(/neuroglancer/i).getAttribute('src');
      await editAndAutosave();
      expect(mutateAsync).toHaveBeenCalledTimes(1);
      // The mutation sets the state cache to what it stored.
      useViewStateByReadKey.mockReturnValue({
        data: LIVE,
        isPending: false,
        isError: false
      });
      rerender(<NeuroglancerView />);
      expect(screen.getByTitle(/neuroglancer/i).getAttribute('src')).toBe(
        before
      );
    });

    it('shows the error when a write fails and retries on the next change', async () => {
      mutateAsync.mockRejectedValueOnce(new Error('Server error'));
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      renderViewer();
      await editAndAutosave();
      expect(screen.getByRole('status')).toHaveTextContent(
        "Couldn't save: Server error"
      );
      const next = { layers: [{ name: 'L0' }], layout: '3d' };
      await editAndAutosave(next);
      expect(mutateAsync).toHaveBeenLastCalledWith(
        expect.objectContaining({ ng_state: next, state_version: 0 })
      );
      expect(screen.getByRole('status')).toHaveTextContent('Saved');
    });

    it('shows the stale banner and Reload on 409', async () => {
      mutateAsync.mockRejectedValueOnce(new StaleViewError());
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      renderViewer();
      await editAndAutosave();
      expect(
        screen.getByText(
          'This View changed elsewhere. Reload to see the latest version.'
        )
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Undo session changes' })
      ).toBeNull();
      // Stops for good: later changes write nothing.
      await editAndAutosave({ layers: [], layout: '3d' });
      expect(mutateAsync).toHaveBeenCalledTimes(1);
      const reload = vi.fn();
      vi.stubGlobal('location', { ...window.location, reload });
      fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
      expect(reload).toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it('Undo session changes restores the loaded state, then autosaves it', async () => {
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      const setState = vi.spyOn(bridgeRef.current!.bridge, 'setState');
      renderViewer();
      const undo = screen.getByRole('button', {
        name: 'Undo session changes'
      });
      expect(undo).toBeDisabled();
      await editAndAutosave();
      expect(undo).toBeEnabled();
      fireEvent.click(undo);
      expect(setState).toHaveBeenCalledWith({ layers: [{ name: 'L0' }] });
      tick(2300);
      await settle();
      expect(mutateAsync).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ng_state: { layers: [{ name: 'L0' }] },
          state_version: 1
        })
      );
      expect(undo).toBeDisabled();
    });

    it('never writes for a non-owner', async () => {
      useViewsQuery.mockReturnValue({ data: [] });
      renderViewer();
      await editAndAutosave();
      expect(mutateAsync).not.toHaveBeenCalled();
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('exports and copies inside the click, then stores the pending write', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      renderViewer();
      edit();
      fireEvent.click(screen.getByRole('button', { name: /download json/i }));
      // Before any await: browsers block new tabs and the clipboard after one.
      expect(downloadTextFile).toHaveBeenCalledWith(
        JSON.stringify(LIVE, null, 2),
        'Mine.json'
      );
      // Flushed at once, without waiting out the 2 s.
      expect(mutateAsync).toHaveBeenCalledTimes(1);
      await settle();

      fireEvent.click(
        screen.getByRole('button', { name: /open in neuroglancer/i })
      );
      expect(open).toHaveBeenCalledWith(
        expect.stringContaining(encodeURIComponent(JSON.stringify(LIVE))),
        '_blank',
        'noopener,noreferrer'
      );
      // The new tab follows the Internal/External preference, not the iframe's URL.
      expect(open.mock.calls[0][0]).toMatch(
        /^https:\/\/ng-preferred\.example\//
      );
      // Only the iframe carries the cache-busting query; shared URLs stay clean.
      expect(open.mock.calls[0][0]).not.toContain('?v=');

      fireEvent.click(
        screen.getByRole('button', { name: 'Copy link to share' })
      );
      expect(copyToClipboard).toHaveBeenCalledWith(
        `${window.location.origin}/view/rk1`
      );
      await settle();
      // Nothing was pending after the first flush.
      expect(mutateAsync).toHaveBeenCalledTimes(1);
      open.mockRestore();
    });

    it('exports the state on screen and reports a failed flush', async () => {
      mutateAsync.mockRejectedValueOnce(new Error('Server error'));
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      renderViewer();
      edit();
      fireEvent.click(screen.getByRole('button', { name: /download json/i }));
      await settle();
      expect(toast.error).toHaveBeenCalledWith("Couldn't save: Server error");
      expect(downloadTextFile).toHaveBeenCalled();
    });

    it('lets a non-owner export the state on screen without writing', async () => {
      renderViewer();
      edit();
      fireEvent.click(screen.getByRole('button', { name: /download json/i }));
      await settle();
      expect(mutateAsync).not.toHaveBeenCalled();
      expect(downloadTextFile).toHaveBeenCalledWith(
        JSON.stringify(LIVE, null, 2),
        'Untitled View.json'
      );
    });

    it('autosaves a dataset added from the sidebar', async () => {
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      renderViewer();
      fireEvent.click(screen.getByRole('button', { name: 'Add data' }));
      // No in-viewer interaction first: the add alone must count as an edit.
      fireEvent.click(screen.getByRole('button', { name: 'fake add' }));
      tick(2000);
      expect(mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          ng_state: { layers: [{ name: 'L0' }, { name: 'added' }] }
        })
      );
    });

    it('autosaves unsupported sources added and removed from the sidebar', async () => {
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      renderViewer();
      fireEvent.click(screen.getByRole('button', { name: 'Add data' }));
      fireEvent.click(
        screen.getByRole('button', { name: 'fake add unsupported' })
      );
      fireEvent.click(
        screen.getByRole('button', { name: 'fake remove unsupported' })
      );
      tick(2000);
      expect(mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          short_key: 'sk1',
          unsupported_sharing_keys: ['plainKey'],
          removed_unsupported_sharing_keys: ['savedKey']
        })
      );
    });

    it('sends the version from the relink on the next write', async () => {
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      viewsRefetch.mockResolvedValue({
        data: [{ ...OWNED, state_version: 5 }]
      });
      const relinked = { layers: [{ name: 'L0', source: 'new' }] };
      useViewStateByReadKey.mockReturnValue({
        data: { layers: [{ name: 'L0' }] },
        isPending: false,
        isError: false,
        refetch: vi.fn().mockResolvedValue({ data: relinked })
      });
      render(<NeuroglancerView />);
      fireEvent.click(screen.getByText('banner relink'));
      await settle();
      fireEvent.click(screen.getByText('dialog relinked'));
      await settle();
      await editAndAutosave();
      expect(mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({ state_version: 5 })
      );
    });

    it('tells the owner when Neuroglancer reloads with unsaved changes', () => {
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      const { rerender } = renderViewer();
      edit();
      bridgeRef.current!.bridge.status = 'loading';
      rerender(<NeuroglancerView />);
      expect(toast.error).toHaveBeenCalledWith(
        'Neuroglancer reloaded, so unsaved changes may have been lost'
      );
      tick(5000);
      expect(mutateAsync).not.toHaveBeenCalled();
    });
  });

  it('shows no Save button and lets the page close mid-edit', async () => {
    useViewsQuery.mockReturnValue({ data: [OWNED] });
    renderViewer();
    act(() => bridgeRef.current!.interact());
    act(() => bridgeRef.current!.change(LIVE));
    await new Promise(r => setTimeout(r, 400));
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(false);
  });

  it('tells the owner when editing is unavailable', () => {
    useViewsQuery.mockReturnValue({ data: [OWNED] });
    bridgeRef.current!.bridge.status = 'unavailable';
    renderViewer();
    expect(
      screen.getByText(
        "Editing isn't available with this Neuroglancer deployment"
      )
    ).toBeInTheDocument();
  });

  it('does not tell a non-owner that editing is unavailable', () => {
    bridgeRef.current!.bridge.status = 'unavailable';
    renderViewer();
    expect(
      screen.queryByText(
        "Editing isn't available with this Neuroglancer deployment"
      )
    ).toBeNull();
  });

  it('loads the iframe from the refetched state, not a stale cached one', () => {
    // Reopening a View soon after leaving it: the cache can still hold an
    // older state while the mount refetch is in flight.
    useViewStateByReadKey.mockReturnValue({
      data: { layers: [{ name: 'old' }] },
      isPending: false,
      isFetching: true,
      isError: false
    });
    const { rerender } = render(<NeuroglancerView />);
    expect(screen.queryByTitle(/neuroglancer/i)).toBeNull();
    useViewStateByReadKey.mockReturnValue({
      data: { layers: [{ name: 'saved' }] },
      isPending: false,
      isFetching: false,
      isError: false
    });
    rerender(<NeuroglancerView />);
    const src = decodeURIComponent(
      (screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement).src
    );
    expect(src).toContain('"saved"');
    expect(src).not.toContain('"old"');
  });

  it('does not reload the iframe when the stored state refetches', () => {
    const { rerender } = renderViewer({ title: 'My View' });
    const iframe = screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement;
    const src = iframe.src;
    useViewStateByReadKey.mockReturnValue({
      data: { title: 'My View', layers: [{ name: 'L0' }, { name: 'L1' }] },
      isPending: false,
      isError: false
    });
    rerender(<NeuroglancerView />);
    expect((screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement).src).toBe(
      src
    );
  });

  it('pushes a restored snapshot into the viewer without reloading it', async () => {
    useViewsQuery.mockReturnValue({ data: [OWNED] });
    const setState = vi.spyOn(bridgeRef.current!.bridge, 'setState');
    renderViewer();
    const src = (screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement).src;
    await userEvent.click(screen.getByRole('button', { name: /sources/i }));
    await userEvent.click(screen.getByText('fake restore'));
    expect(setState).toHaveBeenCalledWith({ restored: true });
    expect(adoptSpy).toHaveBeenCalledWith(7);
    expect((screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement).src).toBe(
      src
    );
  });

  describe('when the bridge is unavailable', () => {
    beforeEach(() => {
      useViewsQuery.mockReturnValue({ data: [OWNED] });
      bridgeRef.current!.bridge.status = 'unavailable';
    });

    it('lets the owner open the Snapshots tab, but not Add data or Sources', async () => {
      renderViewer();
      expect(screen.queryByRole('button', { name: 'Add data' })).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Snapshots' }));
      expect(
        screen.getByRole('complementary', { name: 'View data sidebar' })
      ).toHaveAttribute('data-tab', 'snapshots');
    });

    it('takes a snapshot from the Snapshots tab, with no toolbar button for it', async () => {
      createSnapshot.mockReset();
      createSnapshot.mockResolvedValue({});
      renderViewer();
      expect(
        screen.queryByRole('button', { name: 'Take snapshot' })
      ).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Snapshots' }));
      await userEvent.click(screen.getByText('fake take snapshot'));
      expect(createSnapshot).toHaveBeenCalledWith({
        short_key: 'sk1',
        name: expect.stringMatching(/^Snapshot \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
      });
    });

    it('does not offer Snapshots to a non-owner', () => {
      useViewsQuery.mockReturnValue({ data: [] });
      renderViewer();
      expect(screen.queryByRole('button', { name: 'Snapshots' })).toBeNull();
    });

    it('reloads the iframe on restore and adopts the version', async () => {
      renderViewer();
      const before = (screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement)
        .src;
      await userEvent.click(screen.getByRole('button', { name: 'Snapshots' }));
      await userEvent.click(screen.getByText('fake restore'));
      expect(adoptSpy).toHaveBeenCalledWith(7);
      const after = (screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement)
        .src;
      expect(after).not.toBe(before);
      expect(decodeURIComponent(after)).toContain('"restored":true');
    });
  });

  it('pushes the relinked state into the viewer', async () => {
    useViewsQuery.mockReturnValue({ data: [OWNED] });
    const relinked = { layers: [{ name: 'L0', source: 'new' }] };
    const refetch = vi.fn().mockResolvedValue({ data: relinked });
    useViewStateByReadKey.mockReturnValue({
      data: { layers: [{ name: 'L0' }] },
      isPending: false,
      isError: false,
      refetch
    });
    const setState = vi.spyOn(bridgeRef.current!.bridge, 'setState');
    render(<NeuroglancerView />);
    await userEvent.click(screen.getByText('banner relink'));
    await userEvent.click(screen.getByText('dialog relinked'));
    await waitFor(() => expect(setState).toHaveBeenCalledWith(relinked));
  });

  it('reloads the iframe with the relinked state when editing is unavailable', async () => {
    useViewsQuery.mockReturnValue({ data: [OWNED] });
    bridgeRef.current!.bridge.status = 'unavailable';
    const relinked = { layers: [{ name: 'L0', source: 'new' }] };
    useViewStateByReadKey.mockReturnValue({
      data: { layers: [{ name: 'L0' }] },
      isPending: false,
      isError: false,
      refetch: vi.fn().mockResolvedValue({ data: relinked })
    });
    render(<NeuroglancerView />);
    await userEvent.click(screen.getByText('banner relink'));
    await userEvent.click(screen.getByText('dialog relinked'));
    await waitFor(() =>
      expect(
        (screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement).src
      ).toContain(encodeURIComponent(JSON.stringify(relinked)))
    );
  });

  it('shows no broken banner to a non-owner', () => {
    renderViewer();
    expect(screen.queryByText('banner relink')).toBeNull();
  });

  it('waits for the configured Neuroglancer before loading the iframe', () => {
    ngBase.current = null; // viewers config still loading
    const { rerender } = renderViewer();
    expect(screen.queryByTitle(/neuroglancer/i)).toBeNull();
    ngBase.current = 'https://ng.example/';
    rerender(<NeuroglancerView />);
    expect(
      (screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement).src
    ).toContain('https://ng.example/?v=9.9.9#!');
  });

  it('keeps the viewer when a background refetch fails', () => {
    const { rerender } = renderViewer({ title: 'My View' });
    useViewStateByReadKey.mockReturnValue({
      data: { title: 'My View', layers: [{ name: 'L0' }] },
      isPending: false,
      isError: true
    });
    rerender(<NeuroglancerView />);
    expect(screen.getByTitle(/neuroglancer/i)).toBeInTheDocument();
  });

  it('lets the owner open and close the Add data sidebar', async () => {
    useViewsQuery.mockReturnValue({ data: [OWNED] });
    renderViewer();
    const toggle = screen.getByRole('button', { name: 'Add data' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(toggle);
    expect(
      screen.getByRole('complementary', { name: 'View data sidebar' })
    ).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(toggle);
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('opens the sidebar to the Sources tab from the info button', async () => {
    useViewsQuery.mockReturnValue({ data: [OWNED] });
    renderViewer();
    const sources = screen.getByRole('button', {
      name: 'View and edit data sources'
    });
    await userEvent.click(sources);
    expect(
      screen.getByRole('complementary', { name: 'View data sidebar' })
    ).toHaveAttribute('data-tab', 'sources');
    expect(sources).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Add data' })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
    await userEvent.click(sources);
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('toggling the sidebar keeps the same iframe', async () => {
    useViewsQuery.mockReturnValue({ data: [OWNED] });
    renderViewer();
    const iframe = screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement;
    const src = iframe.src;
    await userEvent.click(screen.getByRole('button', { name: 'Add data' }));
    expect(screen.getByTitle(/neuroglancer/i)).toBe(iframe);
    await userEvent.click(screen.getByRole('button', { name: 'Add data' }));
    expect(screen.getByTitle(/neuroglancer/i)).toBe(iframe);
    expect(iframe.src).toBe(src);
  });

  it('hides Add data from a non-owner', () => {
    renderViewer();
    expect(screen.queryByRole('button', { name: 'Add data' })).toBeNull();
  });

  it('hides Add data when editing is unavailable', () => {
    useViewsQuery.mockReturnValue({ data: [OWNED] });
    bridgeRef.current!.bridge.status = 'unavailable';
    renderViewer();
    expect(screen.queryByRole('button', { name: 'Add data' })).toBeNull();
  });
});
