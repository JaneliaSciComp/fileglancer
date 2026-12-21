import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import type { View } from '@/queries/viewQueries';
import type { ViewAutosave } from '@/hooks/useViewAutosave';

const renameSnapshot = vi.fn();
const deleteSnapshot = vi.fn();
const restoreSnapshot = vi.fn();
vi.mock('@/contexts/ViewsContext', () => ({
  useViewsContext: () => ({
    createViewSnapshotMutation: { isPending: false },
    renameViewSnapshotMutation: { mutateAsync: renameSnapshot },
    deleteViewSnapshotMutation: { mutateAsync: deleteSnapshot },
    restoreViewSnapshotMutation: { mutateAsync: restoreSnapshot }
  })
}));
vi.mock('@/utils/copyText', () => ({
  copyToClipboard: vi.fn().mockResolvedValue({ success: true })
}));

import SnapshotsList from '@/components/ui/Views/SnapshotsList';

const snap = (
  key: string,
  name: string,
  created_at: string,
  broken = false
) => ({
  key,
  name,
  created_at,
  broken
});
const makeView = (snapshots: View['snapshots']): View =>
  ({
    short_key: 'sk',
    ng_state: {},
    state_version: 3,
    snapshots
  }) as unknown as View;

const TWO = [
  snap('a', 'Older', '2026-11-01T10:00:00'),
  snap('b', 'Newer', '2026-11-20T10:00:00', true)
];

let flush: Mock<() => Promise<void>>;
let onRestored: Mock<(v: View) => void>;
let onTakeSnapshot: Mock<() => void>;
function setup(snapshots = TWO, status: ViewAutosave['status'] = 'idle') {
  flush = vi.fn(async () => {});
  onRestored = vi.fn();
  onTakeSnapshot = vi.fn();
  const autosave: ViewAutosave = {
    status,
    error: null,
    flush,
    adoptVersion: vi.fn(),
    refreshVersion: vi.fn()
  };
  render(
    <SnapshotsList
      autosave={autosave}
      onRestored={onRestored}
      onTakeSnapshot={onTakeSnapshot}
      view={makeView(snapshots)}
    />
  );
  return userEvent.setup();
}

async function openMenu(
  user: ReturnType<typeof userEvent.setup>,
  name: string
) {
  await user.click(screen.getByRole('button', { name: `Actions for ${name}` }));
}

beforeEach(() => {
  vi.clearAllMocks();
  deleteSnapshot.mockResolvedValue(undefined);
  restoreSnapshot.mockResolvedValue({ short_key: 'sk', state_version: 9 });
});

describe('SnapshotsList', () => {
  it('offers Take snapshot', async () => {
    const user = setup([]);
    await user.click(screen.getByRole('button', { name: 'Take snapshot' }));
    expect(onTakeSnapshot).toHaveBeenCalledTimes(1);
  });

  it('disables Take snapshot once the View is stale', () => {
    setup([], 'stale');
    expect(
      screen.getByRole('button', { name: 'Take snapshot' })
    ).toBeDisabled();
  });

  it('lists snapshots newest first with a broken marker', () => {
    setup();
    const names = screen
      .getAllByRole('listitem')
      .map(li => within(li).getByText(/^(Older|Newer)$/).textContent);
    expect(names).toEqual(['Newer', 'Older']);
    expect(screen.getAllByText('Broken')).toHaveLength(1);
  });

  it('Restore asks first, then hands the restored View up', async () => {
    const user = setup();
    await openMenu(user, 'Newer');
    await user.click(await screen.findByText('Restore'));
    expect(
      screen.getByText(
        "This replaces the View's current display. Take a snapshot first to keep it."
      )
    ).toBeInTheDocument();
    expect(restoreSnapshot).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() =>
      expect(onRestored).toHaveBeenCalledWith({
        short_key: 'sk',
        state_version: 9
      })
    );
    expect(restoreSnapshot).toHaveBeenCalledWith({ short_key: 'sk', key: 'b' });
  });

  it('Copy link copies /snapshot/{key}', async () => {
    const user = setup();
    const { copyToClipboard } = await import('@/utils/copyText');
    await openMenu(user, 'Newer');
    await user.click(await screen.findByText('Copy link'));
    expect(copyToClipboard).toHaveBeenCalledWith(
      `${window.location.origin}/snapshot/b`
    );
  });

  it('Rename opens the in-place editor and saves', async () => {
    const user = setup();
    renameSnapshot.mockResolvedValue({});
    await openMenu(user, 'Newer');
    await user.click(await screen.findByText('Rename'));
    const input = screen.getByDisplayValue('Newer');
    await user.clear(input);
    await user.type(input, 'Final{Enter}');
    await waitFor(() =>
      expect(renameSnapshot).toHaveBeenCalledWith({
        short_key: 'sk',
        key: 'b',
        name: 'Final'
      })
    );
  });

  it('deleting one of several snapshots does not warn about expiry', async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: 'Delete Newer' }));
    expect(
      screen.getByText(/Are you sure you want to delete\s+"Newer"\?/)
    ).toBeInTheDocument();
    expect(deleteSnapshot).not.toHaveBeenCalled();
    expect(screen.queryByText(/scratch View/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(deleteSnapshot).toHaveBeenCalledWith({ short_key: 'sk', key: 'b' })
    );
  });

  it('deleting the last snapshot warns about expiry', async () => {
    const user = setup([TWO[0]]);
    await user.click(screen.getByRole('button', { name: 'Delete Older' }));
    expect(
      screen.getByText(
        'This View will become a scratch View and be deleted 30 days after its last change.'
      )
    ).toBeInTheDocument();
  });

  it('disables every action when autosave is stale', () => {
    setup(TWO, 'stale');
    expect(
      screen.getByRole('button', { name: 'Actions for Newer' })
    ).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete Newer' })).toBeDisabled();
    expect(screen.queryByLabelText('Edit snapshot name')).toBeNull();
  });
});
