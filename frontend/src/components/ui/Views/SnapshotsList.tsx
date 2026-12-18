import { useState } from 'react';
import { IconButton, Menu, Typography } from '@material-tailwind/react';
import { HiCamera } from 'react-icons/hi';
import {
  HiOutlineEllipsisHorizontalCircle,
  HiOutlineTrash
} from 'react-icons/hi2';
import toast from 'react-hot-toast';

import FgButton from '@/components/designSystem/atoms/FgButton';
import FgIcon from '@/components/designSystem/atoms/FgIcon';
import FgDialog from '@/components/ui/Dialogs/FgDialog';
import InlineNameEditor from '@/components/ui/widgets/InlineNameEditor';
import { useViewsContext } from '@/contexts/ViewsContext';
import type { ViewAutosave } from '@/hooks/useViewAutosave';
import { SCRATCH_VIEW_MAX_AGE_DAYS } from '@/queries/viewQueries';
import type { View, ViewSnapshot } from '@/queries/viewQueries';
import { errorText, formatDateString } from '@/utils';
import { copyToClipboard } from '@/utils/copyText';

type SnapshotsListProps = {
  readonly view: View;
  readonly autosave: ViewAutosave;
  readonly onRestored: (view: View) => void;
  readonly onTakeSnapshot: () => void;
};

const RESTORE_WARNING =
  "This replaces the View's current display. Take a snapshot first to keep it.";
const LAST_SNAPSHOT_WARNING = `This View will become a scratch View and be deleted ${SCRATCH_VIEW_MAX_AGE_DAYS} days after its last change.`;

/** The View's snapshots: take, restore, copy link, rename, delete. */
export default function SnapshotsList({
  view,
  autosave,
  onRestored,
  onTakeSnapshot
}: SnapshotsListProps) {
  const {
    createViewSnapshotMutation,
    renameViewSnapshotMutation,
    deleteViewSnapshotMutation,
    restoreViewSnapshotMutation
  } = useViewsContext();
  const disabled = autosave.status === 'stale';
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<{
    kind: 'restore' | 'delete';
    snapshot: ViewSnapshot;
  } | null>(null);
  const [renaming, setRenaming] = useState<{ key: string; n: number } | null>(
    null
  );
  // ISO strings sort as time; newest first.
  const snapshots = [...view.snapshots].sort((a, b) =>
    b.created_at.localeCompare(a.created_at)
  );

  const copyLink = async (s: ViewSnapshot) => {
    const result = await copyToClipboard(
      `${window.location.origin}/snapshot/${s.key}`
    );
    if (result.success) {
      toast.success('Snapshot link copied');
    } else {
      toast.error(`Failed to copy: ${result.error}`);
    }
  };

  const confirmed = async () => {
    if (!confirm) {
      return;
    }
    const { kind, snapshot } = confirm;
    setBusy(true);
    try {
      if (kind === 'restore') {
        const restored = await restoreViewSnapshotMutation.mutateAsync({
          short_key: view.short_key,
          key: snapshot.key
        });
        onRestored(restored);
        toast.success(`Restored ${snapshot.name}`);
      } else {
        await deleteViewSnapshotMutation.mutateAsync({
          short_key: view.short_key,
          key: snapshot.key
        });
        toast.success(`Deleted ${snapshot.name}`);
      }
      setConfirm(null);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const isLast = view.snapshots.length === 1;
  return (
    <div className="flex flex-col gap-3">
      <FgButton
        className="self-start"
        disabled={disabled || createViewSnapshotMutation.isPending}
        icon={HiCamera}
        onClick={onTakeSnapshot}
        size="sm"
      >
        Take snapshot
      </FgButton>
      {snapshots.length === 0 ? (
        <Typography className="text-foreground/70">
          No snapshots yet. A View with no snapshots is deleted{' '}
          {SCRATCH_VIEW_MAX_AGE_DAYS} days after its last change.
        </Typography>
      ) : (
        <ul className="flex flex-col gap-1 overflow-x-auto">
          {snapshots.map(s => {
            const renamingThis = renaming?.key === s.key;
            return (
              <li className="flex items-center gap-2" key={s.key}>
                {/* The rename input has a minimum width: let it push the
                    row's buttons over (the list scrolls) instead of
                    overlapping them. */}
                <div className="min-w-0 flex-1 [&:has(input)]:min-w-fit">
                  {disabled ? (
                    <Typography className="text-foreground truncate">
                      {s.name}
                    </Typography>
                  ) : (
                    <InlineNameEditor
                      className="text-foreground truncate"
                      key={`${s.key}-${renamingThis ? renaming.n : 0}`}
                      label="snapshot name"
                      onSave={async name => {
                        try {
                          await renameViewSnapshotMutation.mutateAsync({
                            short_key: view.short_key,
                            key: s.key,
                            name
                          });
                        } catch (error) {
                          toast.error(errorText(error));
                          throw error;
                        }
                      }}
                      startEditing={renamingThis}
                      typographyType="p"
                      value={s.name}
                    />
                  )}
                  <Typography className="text-foreground/70" variant="small">
                    {formatDateString(s.created_at)}
                    {s.broken ? (
                      <span className="ml-2 text-error">Broken</span>
                    ) : null}
                  </Typography>
                </div>
                <Menu>
                  <Menu.Trigger
                    aria-label={`Actions for ${s.name}`}
                    as={IconButton}
                    className="p-1 max-w-fit shrink-0"
                    disabled={disabled}
                    variant="ghost"
                  >
                    <FgIcon
                      className="text-foreground"
                      icon={HiOutlineEllipsisHorizontalCircle}
                    />
                  </Menu.Trigger>
                  <Menu.Content>
                    {(
                      [
                        [
                          'Restore',
                          () => setConfirm({ kind: 'restore', snapshot: s })
                        ],
                        ['Copy link', () => void copyLink(s)],
                        [
                          'Rename',
                          () =>
                            setRenaming(r => ({
                              key: s.key,
                              n: (r?.n ?? 0) + 1
                            }))
                        ]
                      ] as const
                    ).map(([label, action]) => (
                      <Menu.Item key={label} onClick={action}>
                        <Typography className="text-sm p-1 text-secondary-light">
                          {label}
                        </Typography>
                      </Menu.Item>
                    ))}
                  </Menu.Content>
                </Menu>
                <IconButton
                  aria-label={`Delete ${s.name}`}
                  className="p-1 max-w-fit shrink-0"
                  disabled={disabled}
                  onClick={() => setConfirm({ kind: 'delete', snapshot: s })}
                  variant="ghost"
                >
                  <FgIcon className="text-error" icon={HiOutlineTrash} />
                </IconButton>
              </li>
            );
          })}
        </ul>
      )}
      {confirm ? (
        <FgDialog
          className="flex flex-col gap-4"
          onClose={() => setConfirm(null)}
          open
        >
          <Typography className="text-foreground font-semibold">
            {confirm.kind === 'restore'
              ? 'Restore'
              : 'Are you sure you want to delete'}{' '}
            "{confirm.snapshot.name}"?
          </Typography>
          <Typography className="text-foreground" variant="small">
            {confirm.kind === 'restore'
              ? RESTORE_WARNING
              : 'The snapshot and its link stop working.'}
          </Typography>
          {confirm.kind === 'delete' && isLast ? (
            <Typography className="text-foreground" variant="small">
              {LAST_SNAPSHOT_WARNING}
            </Typography>
          ) : null}
          <div className="flex gap-3">
            <FgButton
              color={confirm.kind === 'delete' ? 'error' : undefined}
              disabled={busy}
              onClick={() => void confirmed()}
            >
              {confirm.kind === 'restore' ? 'Restore' : 'Delete'}
            </FgButton>
            <FgButton onClick={() => setConfirm(null)} variant="ghost">
              Cancel
            </FgButton>
          </div>
        </FgDialog>
      ) : null}
    </div>
  );
}
