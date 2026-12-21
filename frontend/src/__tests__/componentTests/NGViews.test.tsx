import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';

import type { View } from '@/queries/viewQueries';

const snap = {
  key: 's',
  name: 'S',
  created_at: '2026-08-02T00:00:00Z',
  broken: false
};
const mk = (n: number, snapshots: View['snapshots']): View => ({
  ...view,
  short_key: `k${n}`,
  read_key: `r${n}`,
  name: `View ${n}`,
  snapshots
});
const view: View = {
  short_key: 'k1',
  read_key: 'r1',
  name: 'Seeded View',
  ng_state: {},
  sharing_mode: 'read',
  owner: 'me',
  created_at: '2026-08-01T00:00:00Z',
  updated_at: '2026-08-02T00:00:00Z',
  snapshots: [snap],
  state_version: 0,
  layers: []
};

vi.mock('@/contexts/ViewsContext', () => ({
  useViewsContext: () => ({
    allViewsQuery: {
      data: [view, mk(2, [snap]), mk(3, []), mk(4, []), mk(5, [])],
      error: null,
      isPending: false
    },
    createViewMutation: { mutateAsync: vi.fn(), isPending: false },
    updateViewMutation: { mutateAsync: vi.fn(), isPending: false },
    deleteViewMutation: { mutateAsync: vi.fn(), isPending: false },
    removeViewSourcesMutation: { mutateAsync: vi.fn(), isPending: false }
  })
}));
vi.mock('@/contexts/CartContext', () => ({
  useCartContext: () => ({
    cart: [{ fsp_name: 'fsp', path: '/a', label: 'a' }],
    cartCount: 1,
    addToCart: vi.fn(),
    removeFromCart: vi.fn(),
    removeManyFromCart: vi.fn(),
    clearCart: vi.fn()
  })
}));
const internalNgBaseUrl = vi.hoisted(() => vi.fn<() => string | null>());
vi.mock('@/hooks/useDefaultNeuroglancerBaseUrl', () => ({
  useDefaultNeuroglancerBaseUrl: () => 'https://ng.example/',
  useInternalNeuroglancerBaseUrl: internalNgBaseUrl
}));
vi.mock('@/components/ui/Views/CreateViewButton', () => ({
  default: () => <button type="button">Create View</button>
}));
vi.mock('@/contexts/PreferencesContext', () => ({
  usePreferencesContext: () => ({ pathPreference: ['linux_path'] })
}));
vi.mock('@/contexts/ZonesAndFspMapContext', () => ({
  useZoneAndFspMapContext: () => ({ zonesAndFspQuery: { data: {} } })
}));

import NGViews from '@/components/NGViews';

describe('NGViews page', () => {
  it('lists the saved views', () => {
    render(
      <MemoryRouter>
        <NGViews />
      </MemoryRouter>
    );
    expect(screen.getByText('Views')).toBeInTheDocument();
    expect(screen.getByText('Seeded View')).toBeInTheDocument();
  });

  it('mentions autosave only when Neuroglancer shares the app origin', () => {
    const page = (
      <MemoryRouter>
        <NGViews />
      </MemoryRouter>
    );
    internalNgBaseUrl.mockReturnValue('https://ng.example/');
    const { unmount } = render(page);
    expect(
      screen.getByText(/^A View is a Neuroglancer scene\. Take/)
    ).toBeInTheDocument();
    unmount();
    internalNgBaseUrl.mockReturnValue('/neuroglancer/');
    render(page);
    expect(
      screen.getByText(/scene that saves as you work, so its link/)
    ).toBeInTheDocument();
  });

  it('splits Views into kept and scratch tabs with counts', () => {
    render(
      <MemoryRouter>
        <NGViews />
      </MemoryRouter>
    );
    expect(screen.getByRole('tab', { name: 'Views (2)' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(
      screen.getByRole('tab', { name: 'Scratch (3)' })
    ).toBeInTheDocument();
    // TableCard rows are plain divs, so count the name links instead.
    expect(
      screen.getAllByRole('link', { name: /View \d|Seeded View/ })
    ).toHaveLength(2);
  });

  it('Scratch tab shows the 30-day note and an Expires column', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <NGViews />
      </MemoryRouter>
    );
    await user.click(screen.getByRole('tab', { name: 'Scratch (3)' }));
    expect(
      screen.getByText(
        'Views with no snapshots. Fileglancer deletes each one 30 days after its last change. To keep a View, open it and take a snapshot.'
      )
    ).toBeInTheDocument();
    expect(screen.getByText('Expires')).toBeInTheDocument();
    expect(screen.queryByText('Snapshots')).toBeNull();
  });
});
