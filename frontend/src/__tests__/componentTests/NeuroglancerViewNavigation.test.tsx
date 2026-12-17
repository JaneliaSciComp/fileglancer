import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import type { ReactNode } from 'react';

import type { View } from '@/queries/viewQueries';
import { makeFakeBridge } from '@/__tests__/mocks/fakeNeuroglancer';

// Same-tab navigation between /view and /snapshot pages, with the real router.
const STATES: Record<string, Record<string, unknown>> = {
  rk1: { title: 'live', layers: [{ name: 'L0' }] },
  snapkey1: { title: 'frozen', layers: [{ name: 'L0' }] },
  newkey: { title: 'branched', layers: [{ name: 'L0' }] }
};
const { useViewStateByReadKey } = vi.hoisted(() => ({
  useViewStateByReadKey: vi.fn()
}));
vi.mock('@/queries/viewQueries', async importOriginal => ({
  ...(await importOriginal<typeof import('@/queries/viewQueries')>()),
  useViewStateByReadKey
}));
const bridgeRef = vi.hoisted(() => ({
  current: null as null | ReturnType<
    typeof import('@/__tests__/mocks/fakeNeuroglancer').makeFakeBridge
  >
}));
vi.mock('@/hooks/useNeuroglancerViewer', () => ({
  useNeuroglancerViewer: () => bridgeRef.current!.bridge
}));
vi.mock('@/queries/versionQuery', () => ({
  default: () => ({ data: { version: '9.9.9' }, isPending: false })
}));
const views = vi.hoisted(() => ({ current: [] as View[] }));
const createSnapshot = vi.hoisted(() => vi.fn());
vi.mock('@/contexts/ViewsContext', () => ({
  useViewsContext: () => ({
    allViewsQuery: { data: views.current, isFetching: false },
    updateViewMutation: { mutateAsync: vi.fn() },
    createViewSnapshotMutation: { mutateAsync: createSnapshot },
    restoreViewSnapshotMutation: { mutateAsync: vi.fn() }
  })
}));
vi.mock('@/hooks/useDefaultNeuroglancerBaseUrl', () => ({
  useInternalNeuroglancerBaseUrl: () => 'https://ng.example/',
  useDefaultNeuroglancerBaseUrl: () => 'https://ng.example/'
}));
vi.mock('@/components/ui/Navbar/ProfileMenu', () => ({
  default: () => null
}));
vi.mock('@/components/ui/widgets/FgTooltip', () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>
}));
vi.mock('@/components/ui/Views/ViewBrokenBanner', () => ({
  default: () => null
}));

import NeuroglancerView from '@/components/NeuroglancerView';

const SNAP = { key: 'snapkey1', name: 'Fig 3', created_at: '', broken: false };
const OWNED = {
  short_key: 'sk1',
  read_key: 'rk1',
  name: 'Cortex',
  ng_state: {},
  sharing_mode: 'read',
  owner: 'me',
  created_at: '',
  updated_at: '',
  layers: [],
  snapshots: [SNAP],
  state_version: 0
} as unknown as View;

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<NeuroglancerView />} path="view/:readKey" />
        <Route
          element={<NeuroglancerView snapshot />}
          path="snapshot/:snapshotKey"
        />
      </Routes>
    </MemoryRouter>
  );
}

const iframeState = () =>
  decodeURIComponent(
    (screen.getByTitle(/neuroglancer/i) as HTMLIFrameElement).src
  );

describe('NeuroglancerView same-tab navigation', () => {
  beforeEach(() => {
    views.current = [OWNED];
    bridgeRef.current = makeFakeBridge({ layers: [{ name: 'L0' }] });
    useViewStateByReadKey.mockImplementation((key: string) => ({
      data: STATES[key],
      isPending: false,
      isFetching: false,
      isError: false
    }));
    createSnapshot.mockReset();
    createSnapshot.mockResolvedValue({ ...SNAP, key: 'newkey' });
  });

  it('Open View on a snapshot page loads the View, not the snapshot', async () => {
    renderAt('/snapshot/snapkey1');
    expect(iframeState()).toContain('"frozen"');
    await userEvent.click(
      screen.getByRole('link', { name: /open live view/i })
    );
    await waitFor(() => expect(iframeState()).toContain('"live"'));
    expect(iframeState()).not.toContain('"frozen"');
  });
});
