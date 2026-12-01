import { useCallback, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { IconButton, Typography } from '@material-tailwind/react';
import type { ColumnDef } from '@tanstack/react-table';
import toast from 'react-hot-toast';

import {
  isRelinkableLayer,
  scratchExpiry,
  type View
} from '@/queries/viewQueries';
import {
  downloadTextFile,
  formatDateString,
  getPreferredPathForDisplay,
  makeBrowseLink,
  makeMapKey
} from '@/utils';
import { datasetKey } from '@/utils/pathHandling';
import { isUnsupportedLayer } from '@/utils/viewCheckout';
import { copyToClipboard } from '@/utils/copyText';
import { usePreferencesContext } from '@/contexts/PreferencesContext';
import { useZoneAndFspMapContext } from '@/contexts/ZonesAndFspMapContext';
import FgTooltip from '../widgets/FgTooltip';
import FgIcon from '@/components/designSystem/atoms/FgIcon';
import CardActionsMenu from '@/components/ui/Menus/CardActionsMenu';
import type { MenuItem } from '@/components/ui/Menus/FgMenuItems';
import type { FileSharePath } from '@/shared.types';
import { MdLinkOff } from 'react-icons/md';
import { HiExclamationTriangle } from 'react-icons/hi2';

const TRIGGER_CLASSES = 'h-min max-w-full';

export type ViewSource = {
  fsp_name: string;
  path: string;
  broken: boolean;
  relinkable: boolean;
  unsupported: boolean;
};

/** A View's datasets, one per source path. Per-channel layers of one dataset
 *  share a source path. A source is broken if any of its layers lost its Data
 *  Link, and unsupported if every layer of it produced no Neuroglancer layer. */
export function getViewSources(view: View): ViewSource[] {
  const bySource = new Map<string, ViewSource>();
  for (const layer of view.layers) {
    if (layer.fsp_name === null || layer.path === null) {
      continue; // pre-migration broken layer: source unknown
    }
    const key = datasetKey(layer.fsp_name, layer.path);
    const existing = bySource.get(key);
    const unsupported = isUnsupportedLayer(layer);
    if (existing) {
      existing.broken = existing.broken || layer.broken;
      existing.relinkable = existing.relinkable || isRelinkableLayer(layer);
      existing.unsupported = existing.unsupported && unsupported;
    } else {
      bySource.set(key, {
        fsp_name: layer.fsp_name,
        path: layer.path,
        broken: layer.broken,
        relinkable: isRelinkableLayer(layer),
        unsupported
      });
    }
  }
  return [...bySource.values()];
}

/** Formats a source path per the user's path preference. */
export function useSourceDisplayPath(): (
  src: Pick<ViewSource, 'fsp_name' | 'path'>
) => string {
  const { pathPreference } = usePreferencesContext();
  const { zonesAndFspQuery } = useZoneAndFspMapContext();
  return useCallback(
    src => {
      const fsp = zonesAndFspQuery.data?.[makeMapKey('fsp', src.fsp_name)] as
        | FileSharePath
        | undefined;
      return (
        getPreferredPathForDisplay(pathPreference, fsp, src.path) || src.path
      );
    },
    [pathPreference, zonesAndFspQuery.data]
  );
}

export type RemoveSourceTarget = {
  view: View;
  fsp_name: string;
  path: string;
  displayPath: string;
};

/** A source whose Data Link was deleted: relink it (if possible) or remove it. */
export type BrokenSourceTarget = RemoveSourceTarget & { relinkable: boolean };

type ViewRowActionProps = {
  item: View;
  onRename: (item: View) => void;
  onDelete: (item: View) => void;
  onRemoveDatasets: (item: View) => void;
};

export function ActionsCell({
  item,
  onRename,
  onDelete,
  onRemoveDatasets
}: {
  readonly item: View;
  readonly onRename: (item: View) => void;
  readonly onDelete: (item: View) => void;
  readonly onRemoveDatasets: (item: View) => void;
}) {
  const navigate = useNavigate();
  // ponytail: "Open" now navigates client-side to the embedded /view/:read_key
  // viewer instead of opening the external Neuroglancer URL.
  const menuItems: MenuItem<ViewRowActionProps>[] = [
    {
      name: 'Open View',
      action: ({ item }) => {
        navigate(`/view/${item.read_key}`);
      }
    },
    {
      name: 'Copy View link to share',
      action: async ({ item }) => {
        const result = await copyToClipboard(
          `${window.location.origin}/view/${item.read_key}`
        );
        if (result.success) {
          toast.success('View link copied');
        } else {
          toast.error(`Failed to copy: ${result.error}`);
        }
      }
    },
    {
      name: 'Download JSON state',
      action: ({ item }) => {
        downloadTextFile(
          JSON.stringify(item.ng_state, null, 2),
          `${item.name || item.short_key}.json`
        );
      }
    },
    {
      name: 'Rename',
      action: ({ item, onRename }) => {
        onRename(item);
      }
    },
    {
      name: 'Remove datasets',
      action: ({ item, onRemoveDatasets }) => {
        onRemoveDatasets(item);
      }
    },
    {
      name: 'Delete',
      color: 'text-error',
      action: ({ item, onDelete }) => {
        onDelete(item);
      }
    }
  ];

  return (
    <div className="min-w-0 flex items-center justify-start">
      <div onClick={e => e.stopPropagation()}>
        <CardActionsMenu<ViewRowActionProps>
          actionProps={{ item, onRename, onDelete, onRemoveDatasets }}
          menuItems={menuItems}
        />
      </div>
    </div>
  );
}

// ponytail: drag handle for the Sources column. Local drag state lives in
// refs (start-x, start-width) so re-renders during drag don't reset it;
// pointer capture is via document mousemove/mouseup listeners bound at
// mousedown, so releasing outside the header still ends the drag.
function SourcesResizeHandle({
  sourcesColWidth,
  onResize
}: {
  readonly sourcesColWidth: number | null;
  readonly onResize: (next: number) => void;
}) {
  const startX = useRef(0);
  const startWidth = useRef(0);
  const [isDragging, setIsDragging] = useState(false);

  const handleMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    // Header row toggles sort on click; keep the drag from also sorting.
    e.preventDefault();
    e.stopPropagation();
    startX.current = e.clientX;
    // Auto-sized until the first drag: start from the rendered width. The
    // handle's parent is the header content, which spans the column.
    startWidth.current =
      sourcesColWidth ??
      e.currentTarget.parentElement!.getBoundingClientRect().width;
    setIsDragging(true);
    const onMove = (ev: globalThis.MouseEvent) => {
      onResize(startWidth.current + (ev.clientX - startX.current));
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.removeProperty('cursor');
      document.body.style.removeProperty('user-select');
      setIsDragging(false);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  return (
    <div
      aria-hidden="true"
      className={`cursor-col-resize absolute z-10 -right-1 top-0 h-full w-3 bg-transparent group/resize ${isDragging ? 'is-dragging' : ''}`}
      onClick={e => e.stopPropagation()}
      onMouseDown={handleMouseDown}
    >
      <div className="absolute left-1/2 top-0 h-full w-[2px] -translate-x-1/2 bg-surface-foreground/50 group-hover/resize:bg-primary group-hover/resize:w-[3px] group-[.is-dragging]/resize:bg-primary group-[.is-dragging]/resize:w-[3px]" />
    </div>
  );
}

const dateCell = (iso: string) => (
  <div className="flex items-center justify-start h-full text-left">
    <Typography className="text-foreground truncate text-left" variant="small">
      {formatDateString(iso)}
    </Typography>
  </div>
);

export function useNGViewsColumns({
  onRename,
  onDelete,
  sourcesColWidth,
  onSourcesResize,
  onBrokenSource,
  onRemoveSource,
  onRemoveDatasets,
  mode
}: {
  readonly onRename: (item: View) => void;
  readonly onDelete: (item: View) => void;
  readonly sourcesColWidth: number | null;
  readonly onSourcesResize: (next: number) => void;
  readonly onBrokenSource: (target: BrokenSourceTarget) => void;
  readonly onRemoveSource: (target: RemoveSourceTarget) => void;
  readonly onRemoveDatasets: (item: View) => void;
  readonly mode: 'kept' | 'scratch';
}): ColumnDef<View>[] {
  const displayPath = useSourceDisplayPath();

  return useMemo(
    () => [
      {
        accessorKey: 'name',
        header: 'Name',
        cell: ({ row }) => {
          const item = row.original;
          const label = item.name || item.short_key;
          return (
            <div className="flex items-center justify-start truncate w-full h-full text-left">
              <FgTooltip label={label} triggerClasses={TRIGGER_CLASSES}>
                <Link
                  className="block text-primary truncate text-left hover:underline"
                  to={`/view/${item.read_key}`}
                >
                  {label}
                </Link>
              </FgTooltip>
            </div>
          );
        },
        sortingFn: (a, b) =>
          (a.original.name || a.original.short_key).localeCompare(
            b.original.name || b.original.short_key
          ),
        enableSorting: true
      },
      {
        // Datasets, not NG layers: NG splits a multichannel layer per channel
        // on load, so the saved layer count jumps on the next Save. Same
        // de-dupe as Sources.
        id: 'datasets',
        header: 'Datasets',
        accessorFn: row =>
          new Set(
            row.layers
              .filter(
                layer =>
                  !isUnsupportedLayer(layer) &&
                  layer.fsp_name !== null &&
                  layer.path !== null
              )
              .map(layer => datasetKey(layer.fsp_name!, layer.path!))
          ).size,
        cell: ({ getValue }) => (
          <div className="flex items-center justify-start h-full text-left">
            <Typography className="text-foreground text-left" variant="small">
              {getValue() as number}
            </Typography>
          </div>
        ),
        enableSorting: true
      },
      {
        id: 'sources',
        header: () => (
          <div className="relative flex items-center w-full h-full text-left select-none">
            <span>Sources</span>
            <SourcesResizeHandle
              onResize={onSourcesResize}
              sourcesColWidth={sourcesColWidth}
            />
          </div>
        ),
        cell: ({ row }) => {
          const sources = getViewSources(row.original);
          if (sources.length === 0) {
            return (
              <div className="flex items-center justify-start h-full w-full text-left">
                <Typography
                  className="text-foreground/60 text-left"
                  variant="small"
                >
                  —
                </Typography>
              </div>
            );
          }
          return (
            <div className="flex flex-col justify-center h-full w-full min-w-0 py-2 text-left">
              {sources.map(src => {
                const fullPath = displayPath(src);
                return (
                  <div
                    // Fixed row height so a Relink button doesn't
                    // push its source apart from the others
                    className="flex items-center gap-1 min-w-0 h-6"
                    key={datasetKey(src.fsp_name, src.path)}
                  >
                    {src.broken ? (
                      <FgTooltip
                        label={
                          src.relinkable
                            ? 'Data link deleted — click to relink or remove'
                            : 'Data link deleted — click to remove'
                        }
                      >
                        <IconButton
                          aria-label={`Fix broken source ${fullPath}`}
                          className="min-w-0 min-h-0 p-0.5"
                          onClick={e => {
                            e.stopPropagation();
                            onBrokenSource({
                              view: row.original,
                              fsp_name: src.fsp_name,
                              path: src.path,
                              displayPath: fullPath,
                              relinkable: src.relinkable
                            });
                          }}
                          size="sm"
                          variant="ghost"
                        >
                          <FgIcon color="error" icon={MdLinkOff} size="sm" />
                        </IconButton>
                      </FgTooltip>
                    ) : src.unsupported ? (
                      <FgTooltip label="Will not load as a Neuroglancer layer — click to remove">
                        <IconButton
                          aria-label={`Remove ${fullPath} from View`}
                          className="min-w-0 min-h-0 p-0.5"
                          onClick={e => {
                            e.stopPropagation();
                            onRemoveSource({
                              view: row.original,
                              fsp_name: src.fsp_name,
                              path: src.path,
                              displayPath: fullPath
                            });
                          }}
                          size="sm"
                          variant="ghost"
                        >
                          <FgIcon
                            color="warning"
                            icon={HiExclamationTriangle}
                            size="sm"
                          />
                        </IconButton>
                      </FgTooltip>
                    ) : null}
                    <Link
                      className="block max-w-full truncate text-primary text-xs text-left hover:underline"
                      onClick={e => e.stopPropagation()}
                      title={fullPath}
                      to={makeBrowseLink(src.fsp_name, src.path)}
                    >
                      {fullPath}
                    </Link>
                  </div>
                );
              })}
            </div>
          );
        },
        enableSorting: false
      },
      ...(mode === 'kept'
        ? [
            {
              id: 'snapshots',
              header: 'Snapshots',
              accessorFn: (row: View) => row.snapshots.length,
              cell: ({ getValue }: { getValue: () => unknown }) => (
                <div className="flex items-center justify-start h-full text-left">
                  <Typography
                    className="text-foreground text-left"
                    variant="small"
                  >
                    {getValue() as number}
                  </Typography>
                </div>
              ),
              enableSorting: true
            } satisfies ColumnDef<View>
          ]
        : []),
      mode === 'kept'
        ? {
            accessorKey: 'updated_at',
            header: 'Updated',
            cell: ({ cell }) => dateCell(cell.getValue() as string),
            enableSorting: true
          }
        : {
            id: 'expires',
            header: 'Expires',
            accessorFn: row => scratchExpiry(row).getTime(),
            cell: ({ row }) =>
              dateCell(scratchExpiry(row.original).toISOString()),
            enableSorting: true
          },
      {
        id: 'actions',
        header: 'Actions',
        cell: ({ row }) => (
          <ActionsCell
            item={row.original}
            onDelete={onDelete}
            onRemoveDatasets={onRemoveDatasets}
            onRename={onRename}
          />
        ),
        enableSorting: false
      }
    ],
    [
      onRename,
      onDelete,
      onBrokenSource,
      onRemoveSource,
      onRemoveDatasets,
      sourcesColWidth,
      onSourcesResize,
      displayPath,
      mode
    ]
  );
}
