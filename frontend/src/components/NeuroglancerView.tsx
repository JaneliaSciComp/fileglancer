import { useEffect, useRef, useState } from 'react';
import type { IconType } from 'react-icons';
import { Link, useParams } from 'react-router';
import { IconButton, Typography } from '@material-tailwind/react';
import toast from 'react-hot-toast';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { PiClockCounterClockwise, PiDotsSixVerticalBold } from 'react-icons/pi';
import {
  HiCamera,
  HiOutlineShare,
  HiOutlineDownload,
  HiOutlineExternalLink,
  HiOutlineArrowsExpand,
  HiOutlineInformationCircle,
  HiOutlinePlusCircle
} from 'react-icons/hi';

import useVersionQuery from '@/queries/versionQuery';
import {
  defaultSnapshotName,
  useViewStateByReadKey
} from '@/queries/viewQueries';
import type { View } from '@/queries/viewQueries';
import { useViewsContext } from '@/contexts/ViewsContext';
import {
  useDefaultNeuroglancerBaseUrl,
  useInternalNeuroglancerBaseUrl
} from '@/hooks/useDefaultNeuroglancerBaseUrl';
import { useCanEditView } from '@/hooks/useCanEditView';
import { useNeuroglancerViewer } from '@/hooks/useNeuroglancerViewer';
import { useViewEditState } from '@/hooks/useViewEditState';
import { useViewAutosave } from '@/hooks/useViewAutosave';
import { constructNeuroglancerUrl } from '@/utils/neuroglancerUrl';
import { downloadTextFile, errorText } from '@/utils';
import { copyToClipboard } from '@/utils/copyText';
import FgButton from '@/components/designSystem/atoms/FgButton';
import FgIcon from '@/components/designSystem/atoms/FgIcon';
import FgLink from '@/components/designSystem/atoms/FgLink';
import LogoSvg from '@/components/ui/Navbar/LogoSvg';
import ProfileMenu from '@/components/ui/Navbar/ProfileMenu';
import FgTooltip from '@/components/ui/widgets/FgTooltip';
import InlineNameEditor from '@/components/ui/widgets/InlineNameEditor';
import RelinkDialog from '@/components/ui/Dialogs/RelinkDialog';
import type { RelinkTarget } from '@/components/ui/Dialogs/RelinkDialog';
import ViewBrokenBanner from '@/components/ui/Views/ViewBrokenBanner';
import ViewSnapshotBanner from '@/components/ui/Views/ViewSnapshotBanner';
import ViewStatusControls from '@/components/ui/Views/ViewStatusControls';
import ViewerSidebar from '@/components/ui/Views/ViewerSidebar';
import type { SidebarTab } from '@/components/ui/Views/ViewerSidebar';

type ToolbarIconButtonProps = {
  readonly label: string;
  readonly icon: IconType;
  readonly onClick: () => void;
  readonly pressed?: boolean;
  readonly disabled?: boolean;
};

function ToolbarIconButton({
  label,
  icon,
  onClick,
  pressed,
  disabled
}: ToolbarIconButtonProps) {
  return (
    <FgTooltip label={label}>
      <IconButton
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onClick}
        size="sm"
        variant="ghost"
      >
        <FgIcon icon={icon} size="lg" />
      </IconButton>
    </FgTooltip>
  );
}

type NgState = Record<string, unknown>;

// Fits the sidebar's tabs beside its close button.
const SIDEBAR_MIN_WIDTH_PX = 300;

const STALE_MESSAGE =
  'This View changed elsewhere. Reload to see the latest version.';

const VIEW_NOT_FOUND =
  "This View doesn't exist. It may have been deleted, or it was a scratch View that expired.";
const SNAPSHOT_NOT_FOUND =
  "This snapshot doesn't exist. It may have been deleted.";

const warnChangesLost = () =>
  toast.error('Neuroglancer reloaded, so unsaved changes may have been lost');

type NeuroglancerViewProps = {
  readonly snapshot?: boolean;
};

/**
 * One instance per page: the /view and /snapshot routes render at the same
 * tree position, and iframeSrc, the edit baselines and the autosave refs
 * belong to a single View or snapshot.
 */
export default function NeuroglancerView({
  snapshot = false
}: NeuroglancerViewProps) {
  const { readKey, snapshotKey } = useParams();
  return (
    <ViewerPage
      key={snapshot ? `snapshot/${snapshotKey}` : `view/${readKey}`}
      snapshot={snapshot}
    />
  );
}

function ViewerPage({ snapshot = false }: NeuroglancerViewProps) {
  const params = useParams();
  // A snapshot page is read-only for everyone: it never gets `ownedView`, so
  // autosave, the sidebar and the status controls stay off.
  const readKey = snapshot ? params.snapshotKey : params.readKey;
  // A filled-in favicon tells View tabs apart from other Fileglancer tabs.
  useEffect(() => {
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!icon) {
      return;
    }
    const original = icon.href;
    icon.href = '/logo-filled.svg';
    return () => {
      icon.href = original;
    };
  }, []);
  const stateQuery = useViewStateByReadKey(readKey);
  // The public read_key endpoint returns only ng_state. Ownership, name and
  // short_key come from the owner's own Views list (cached app-wide); a miss
  // means "not mine" and the title renders read-only.
  const { allViewsQuery, updateViewMutation, createViewSnapshotMutation } =
    useViewsContext();
  const owned = useCanEditView(snapshot ? undefined : readKey);
  const snapshotOwner = snapshot
    ? allViewsQuery.data
        ?.map(view => ({
          view,
          snapshot: view.snapshots.find(s => s.key === readKey)
        }))
        .find(o => o.snapshot)
    : undefined;
  const ownedView = owned.view;
  const canEdit = owned.canEdit;
  const baseUrl = useInternalNeuroglancerBaseUrl();
  // The new tab isn't framed, so it can honor the Internal/Public preference.
  const preferredBaseUrl = useDefaultNeuroglancerBaseUrl();
  const containerRef = useRef<HTMLDivElement>(null);
  const [iframe, setIframe] = useState<HTMLIFrameElement | null>(null);
  const bridge = useNeuroglancerViewer(iframe);
  const editState = useViewEditState(bridge, warnChangesLost);
  const autosave = useViewAutosave({ view: ownedView, bridge, editState });
  const stale = autosave.status === 'stale';
  const ngState = stateQuery.data;

  // Set once from the first loaded state: later refetches (rename, autosave)
  // must not reload Neuroglancer. Changes after load go through the bridge.
  // Wait out the mount refetch: a cached state can predate a write made just
  // before leaving this page.
  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  // nginx serves /neuroglancer/ with a long max-age, so a browser can hold a
  // stale index.html that references a deleted bundle hash. Keying the iframe
  // URL on the Fileglancer version forces a fresh fetch once per release. The
  // copy/share URLs stay clean; Neuroglancer reads state from the hash only.
  const versionQuery = useVersionQuery();
  const ngVersion = versionQuery.data?.version;
  const bustCache = (url: string) => {
    if (!ngVersion) {
      return url;
    }
    const hashAt = url.indexOf('#!');
    // A configured instance_template_url may be relative (e.g. /neuroglancer/).
    const base = new URL(url.slice(0, hashAt), window.location.href);
    base.searchParams.set('v', ngVersion);
    return base.toString() + url.slice(hashAt);
  };
  // null when the sidebar is closed.
  const [sidebarTab, setSidebarTab] = useState<SidebarTab | null>(null);
  const toggleSidebar = (tab: SidebarTab) =>
    setSidebarTab(current => (current === tab ? null : tab));
  // While resizing, the overlay covers the iframe: over the iframe, the
  // pointer's moves go to Neuroglancer and the drag stalls.
  const [resizing, setResizing] = useState(false);
  // react-resizable-panels sizes in percent; convert the sidebar's pixel
  // minimum (room for its tabs and close button) from the group's width.
  const [panelsEl, setPanelsEl] = useState<HTMLDivElement | null>(null);
  const [panelsWidth, setPanelsWidth] = useState(0);
  useEffect(() => {
    if (!panelsEl) {
      return;
    }
    const observer = new ResizeObserver(([entry]) =>
      setPanelsWidth(entry.contentRect.width)
    );
    observer.observe(panelsEl);
    return () => observer.disconnect();
  }, [panelsEl]);
  const sidebarMinSize = panelsWidth
    ? Math.min(50, (SIDEBAR_MIN_WIDTH_PX / panelsWidth) * 100)
    : 15;
  const awaitingFreshState = iframeSrc === null && stateQuery.isFetching;
  if (
    ngState &&
    baseUrl &&
    iframeSrc === null &&
    !stateQuery.isFetching &&
    !versionQuery.isPending
  ) {
    setIframeSrc(bustCache(constructNeuroglancerUrl(ngState, baseUrl)));
  }
  const [relinkTarget, setRelinkTarget] = useState<RelinkTarget | null>(null);
  const canAddData = canEdit && bridge.status === 'ready';

  // Wait for the version too: mounting the iframe before it arrives would load
  // Neuroglancer once un-busted and again once the ?v= URL replaces it.
  if (
    !baseUrl ||
    versionQuery.isPending ||
    stateQuery.isPending ||
    awaitingFreshState
  ) {
    return (
      <div className="flex h-full w-full items-center justify-center">
        <Typography className="text-foreground">Loading View…</Typography>
      </div>
    );
  }

  // A failed background refetch keeps the cached state (and any unsaved edits).
  if (!ngState) {
    // Only a 404 means it's gone; a server or network error may pass.
    const notFound = snapshot ? SNAPSHOT_NOT_FOUND : VIEW_NOT_FOUND;
    return (
      <div className="flex h-full w-full items-center justify-center">
        <Typography className="text-foreground">
          {stateQuery.error
            ? `Couldn't load this ${snapshot ? 'snapshot' : 'View'}: ${errorText(stateQuery.error)}. Try reloading the page.`
            : notFound}
        </Typography>
      </div>
    );
  }

  const title = ownedView?.name || (ngState.title as string) || 'Untitled View';
  const externalUrl = constructNeuroglancerUrl(ngState, baseUrl);

  const currentState = (): NgState =>
    bridge.status === 'ready' ? bridge.getState() : ngState;

  // Copy and export act inside the click (browsers refuse the clipboard and
  // new tabs once the click's handler has awaited), so the pending write is
  // stored after, not before. A stale View can't be written.
  const storePending = () => {
    if (!stale) {
      autosave
        .flush()
        .catch(error => toast.error(`Couldn't save: ${errorText(error)}`));
    }
  };

  const handleCopy = async () => {
    const shortLink = `${window.location.origin}/${snapshot ? 'snapshot' : 'view'}/${readKey}`;
    const copying = copyToClipboard(shortLink);
    storePending();
    const result = await copying;
    if (result.success) {
      toast.success(snapshot ? 'Snapshot link copied' : 'View link copied');
    } else {
      toast.error(`Failed to copy: ${result.error}`);
    }
  };

  /** Snapshots the live View, then shows the list it joined. */
  const handleSnapshotView = async () => {
    if (!ownedView) {
      return;
    }
    try {
      await autosave.flush();
    } catch (error) {
      toast.error(`Couldn't save: ${errorText(error)}`);
      return;
    }
    try {
      await createViewSnapshotMutation.mutateAsync({
        short_key: ownedView.short_key,
        name: defaultSnapshotName()
      });
      toast.success('Snapshot taken');
      setSidebarTab('snapshots');
    } catch (error) {
      toast.error(`Couldn't take snapshot: ${errorText(error)}`);
    }
  };

  const handleFullscreen = () => {
    // ponytail: native Fullscreen API on the container, deliberately scoped
    // to this component (excluding the app navbar) rather than the whole
    // route; no custom fullscreen state machine.
    void containerRef.current?.requestFullscreen?.();
  };

  const handleRelinked = async () => {
    // The relink rewrote the saved state server-side; show it.
    const [{ data }, { data: views }] = await Promise.all([
      stateQuery.refetch(),
      allViewsQuery.refetch()
    ]);
    const relinked = views?.find(v => v.read_key === readKey);
    if (relinked) {
      autosave.adoptVersion(relinked.state_version);
    }
    if (!data) {
      return;
    }
    if (bridge.status === 'ready') {
      bridge.setState(data);
      editState.rebaseline();
    } else {
      setIframeSrc(bustCache(constructNeuroglancerUrl(data, baseUrl)));
    }
  };

  // A snapshot restore changed the View server-side; show it. The iframe
  // reloads only when the bridge can't take the state.
  const handleRestored = (restored: View) => {
    autosave.adoptVersion(restored.state_version);
    if (bridge.status === 'ready') {
      bridge.setState(restored.ng_state);
      editState.markSaved(restored.ng_state);
    } else {
      setIframeSrc(
        bustCache(constructNeuroglancerUrl(restored.ng_state, baseUrl))
      );
    }
  };

  return (
    <div
      className="flex h-full w-full flex-col bg-background"
      ref={containerRef}
    >
      <div className="flex shrink-0 items-center justify-between gap-4 border-b border-surface px-4 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <Link aria-label="Browse files" to="/browse">
            <LogoSvg />
          </Link>
          <div className="flex min-w-0 items-center gap-1 text-foreground/70">
            <FgLink className="font-semibold" to="/ngviews">
              Views
            </FgLink>
            <Typography>/</Typography>
            {ownedView ? (
              <InlineNameEditor
                className="truncate"
                label="view name"
                onSave={async name => {
                  try {
                    await updateViewMutation.mutateAsync({
                      short_key: ownedView.short_key,
                      name
                    });
                    toast.success('View renamed');
                  } catch (error) {
                    toast.error(
                      error instanceof Error ? error.message : 'Rename failed'
                    );
                    throw error;
                  }
                }}
                typographyType="p"
                value={title}
              />
            ) : (
              <Typography className="truncate">{title}</Typography>
            )}
          </div>
          {canEdit ? (
            <ViewStatusControls
              bridgeStatus={bridge.status}
              canUndo={editState.changedThisSession}
              error={autosave.error}
              onUndo={editState.undoSession}
              status={autosave.status}
            />
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-4">
          <div className="flex items-center gap-1">
            {/* Snapshots are made server-side, so they need no bridge. */}
            {canEdit && ownedView ? (
              <ToolbarIconButton
                disabled={stale || createViewSnapshotMutation.isPending}
                icon={HiCamera}
                label="Take snapshot"
                onClick={() => void handleSnapshotView()}
              />
            ) : null}
            {canEdit && ownedView ? (
              <ToolbarIconButton
                icon={PiClockCounterClockwise}
                label="Snapshots"
                onClick={() => toggleSidebar('snapshots')}
                pressed={sidebarTab === 'snapshots'}
              />
            ) : null}
            {canAddData ? (
              <ToolbarIconButton
                icon={HiOutlinePlusCircle}
                label="Add data"
                onClick={() => toggleSidebar('add')}
                pressed={sidebarTab === 'add'}
              />
            ) : null}
            {canAddData ? (
              <ToolbarIconButton
                icon={HiOutlineInformationCircle}
                label="View and edit data sources"
                onClick={() => toggleSidebar('sources')}
                pressed={sidebarTab === 'sources'}
              />
            ) : null}
            <ToolbarIconButton
              icon={HiOutlineShare}
              label="Copy link to share"
              onClick={() => void handleCopy()}
            />
            <ToolbarIconButton
              icon={HiOutlineDownload}
              label="Download JSON"
              onClick={() => {
                downloadTextFile(
                  JSON.stringify(currentState(), null, 2),
                  `${title}.json`
                );
                storePending();
              }}
            />
            <ToolbarIconButton
              icon={HiOutlineExternalLink}
              label="Open in Neuroglancer"
              onClick={() => {
                window.open(
                  constructNeuroglancerUrl(currentState(), preferredBaseUrl),
                  '_blank',
                  'noopener,noreferrer'
                );
                storePending();
              }}
            />
            <ToolbarIconButton
              icon={HiOutlineArrowsExpand}
              label="Fullscreen"
              onClick={handleFullscreen}
            />
          </div>
          <FgTooltip label="Profile & settings">
            <ProfileMenu />
          </FgTooltip>
        </div>
      </div>
      {stale ? (
        <div className="flex shrink-0 items-center gap-3 border-b border-warning bg-warning/10 px-4 py-1">
          <Typography className="text-foreground" variant="small">
            {STALE_MESSAGE}
          </Typography>
          <FgButton
            onClick={() => window.location.reload()}
            size="sm"
            variant="outline"
          >
            Reload
          </FgButton>
        </div>
      ) : null}
      {snapshot ? (
        <ViewSnapshotBanner
          owned={
            snapshotOwner?.snapshot
              ? { view: snapshotOwner.view, snapshot: snapshotOwner.snapshot }
              : undefined
          }
          title={title}
        />
      ) : null}
      {canEdit && ownedView ? (
        <ViewBrokenBanner
          disabled={stale}
          layers={ownedView.layers}
          onRelink={target =>
            // Store pending edits first: the relink replaces the state.
            void autosave.flush().then(
              () => setRelinkTarget(target),
              error => toast.error(`Couldn't save: ${errorText(error)}`)
            )
          }
        />
      ) : null}
      {/* The sidebar floats over Neuroglancer, so the iframe never resizes
          or reloads when it toggles. The empty Panel lets clicks through. */}
      <div className="relative min-h-0 flex-1" ref={setPanelsEl}>
        <iframe
          className="h-full w-full border-0"
          ref={setIframe}
          src={iframeSrc ?? externalUrl}
          title="Neuroglancer viewer"
        />
        {canEdit && ownedView && sidebarTab ? (
          <div
            className={`absolute inset-0 ${resizing ? 'cursor-col-resize' : 'pointer-events-none'}`}
          >
            <PanelGroup autoSaveId="viewer-sidebar" direction="horizontal">
              <Panel id="viewer-spacer" order={1} />
              <PanelResizeHandle
                className="group pointer-events-auto relative w-3 bg-surface border-l border-surface hover:border-secondary/60"
                onDragging={setResizing}
              >
                <FgIcon
                  className="stroke-2 absolute -left-1 top-1/2 stroke-surface-foreground pointer-events-none"
                  icon={PiDotsSixVerticalBold}
                />
              </PanelResizeHandle>
              <Panel
                className="pointer-events-auto bg-background shadow-lg"
                defaultSize={Math.max(25, sidebarMinSize)}
                id="viewer-sidebar"
                minSize={sidebarMinSize}
                order={2}
              >
                <ViewerSidebar
                  autosave={autosave}
                  bridge={bridge}
                  editState={editState}
                  onClose={() => setSidebarTab(null)}
                  onRestored={handleRestored}
                  onTabChange={setSidebarTab}
                  tab={sidebarTab}
                  view={ownedView}
                  viewLayers={ownedView?.layers ?? []}
                />
              </Panel>
            </PanelGroup>
          </div>
        ) : null}
      </div>
      {relinkTarget ? (
        <RelinkDialog
          onClose={() => setRelinkTarget(null)}
          onRelinked={() => void handleRelinked()}
          target={relinkTarget}
        />
      ) : null}
    </div>
  );
}
