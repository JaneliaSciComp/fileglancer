import { Typography } from '@material-tailwind/react';

import FgButton from '@/components/designSystem/atoms/FgButton';
import type { BridgeStatus } from '@/hooks/useNeuroglancerViewer';
import type { AutosaveStatus } from '@/hooks/useViewAutosave';

type ViewStatusControlsProps = {
  readonly status: AutosaveStatus;
  readonly error: string | null;
  readonly bridgeStatus: BridgeStatus;
  readonly canUndo: boolean;
  readonly onUndo: () => void;
};

const LABELS: Partial<Record<AutosaveStatus, string>> = {
  saving: 'Saving…',
  saved: 'Saved'
};

/** Owner-only autosave status and session undo, in the viewer toolbar. */
export default function ViewStatusControls({
  status,
  error,
  bridgeStatus,
  canUndo,
  onUndo
}: ViewStatusControlsProps) {
  if (bridgeStatus === 'unavailable') {
    return (
      <Typography className="text-foreground/70" variant="small">
        Editing isn't available with this Neuroglancer deployment
      </Typography>
    );
  }
  const label = status === 'error' ? `Couldn't save: ${error}` : LABELS[status];
  return (
    <div className="flex shrink-0 items-center gap-2">
      {label ? (
        <Typography
          className={status === 'error' ? 'text-error' : 'text-foreground/70'}
          role="status"
          variant="small"
        >
          {label}
        </Typography>
      ) : null}
      {status !== 'stale' ? (
        <FgButton
          disabled={!canUndo}
          onClick={onUndo}
          size="sm"
          variant="ghost"
        >
          Undo session changes
        </FgButton>
      ) : null}
    </div>
  );
}
