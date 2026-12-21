import { Typography } from '@material-tailwind/react';

import FgLink from '@/components/designSystem/atoms/FgLink';
import type { View, ViewSnapshot } from '@/queries/viewQueries';

type ViewSnapshotBannerProps = {
  readonly title: string;
  readonly owned?: { view: View; snapshot: ViewSnapshot };
};

/** Marks a snapshot page as frozen; the owner also gets a link to the live View. */
export default function ViewSnapshotBanner({
  title,
  owned
}: ViewSnapshotBannerProps) {
  return (
    <div className="flex shrink-0 items-center gap-3 border-b border-surface bg-surface-light px-4 py-1">
      <Typography className="text-foreground" variant="small">
        {owned
          ? `Snapshot '${owned.snapshot.name}' of ${owned.view.name}`
          : `Snapshot: ${title}`}
      </Typography>
      {owned ? (
        <FgLink to={`/view/${owned.view.read_key}`}>Open live View</FgLink>
      ) : null}
    </div>
  );
}
