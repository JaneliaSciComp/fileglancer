import { useState } from 'react';
import { Typography } from '@material-tailwind/react';
import toast from 'react-hot-toast';
import { useOutletContext } from 'react-router';
import type { UseQueryResult } from '@tanstack/react-query';

import zarrLogo from '@/assets/zarr.jpg';
import ZarrMetadataTable from '@/components/ui/BrowsePage/ZarrMetadataTable';
import DataLinkDialog from '@/components/ui/Dialogs/DataLink';
import DataToolLinks from './DataToolLinks';
import MetadataHint from './MetadataHint';
import type {
  OpenWithToolUrls,
  ZarrMetadata,
  PendingToolKey
} from '@/hooks/useZarrMetadata';
import useDataToolLinks from '@/hooks/useDataToolLinks';
import { useCreateViewFlow } from '@/hooks/useCreateViewFlow';
import { useCartContext } from '@/contexts/CartContext';
import { usePreferencesContext } from '@/contexts/PreferencesContext';
import { Metadata, getDatasetWarnings } from '@/omezarr-helper';
import type { OutletContextType } from '@/layouts/BrowseLayout';

type ZarrPreviewProps = {
  readonly fspName: string;
  readonly incompatibleViewers?: Record<string, string[]>;
  // An image file served as virtual OME-Zarr: its own hint covers the pyramid.
  readonly isVirtualZarr?: boolean;
  readonly layerType: 'auto' | 'image' | 'segmentation' | null;
  readonly mainPanelWidth: number;
  readonly openWithToolUrls: OpenWithToolUrls | null;
  readonly path: string;
  readonly availableZarrVersions: number[];
  readonly thumbnailQuery: UseQueryResult<string, Error>;
  readonly zarrMetadataQuery: UseQueryResult<{
    metadata: ZarrMetadata;
    omeZarrUrl: string | null;
  }>;
};

export default function ZarrPreview({
  availableZarrVersions,
  fspName,
  incompatibleViewers,
  isVirtualZarr = false,
  layerType,
  mainPanelWidth,
  openWithToolUrls,
  path,
  thumbnailQuery,
  zarrMetadataQuery
}: ZarrPreviewProps) {
  const [showDataLinkDialog, setShowDataLinkDialog] = useState<boolean>(false);
  const [pendingToolKey, setPendingToolKey] = useState<PendingToolKey>(null);

  const metadata = zarrMetadataQuery.data?.metadata;
  const warnings =
    !isVirtualZarr && metadata && 'arr' in metadata
      ? getDatasetWarnings(metadata as Metadata)
      : [];

  const {
    handleToolClick,
    handleDialogConfirm,
    handleDialogCancel,
    showCopiedTooltip
  } = useDataToolLinks(
    setShowDataLinkDialog,
    openWithToolUrls,
    pendingToolKey,
    setPendingToolKey
  );

  const { addToCart } = useCartContext();
  const { neuroglancerButtonTarget } = usePreferencesContext();
  const { startScratchView, dialog: createViewDialog } = useCreateViewFlow();
  // ponytail: optional — component tests render without a router outlet.
  const outlet = useOutletContext<OutletContextType | null | undefined>();

  // Views are made only from the cart, so the preview offers the cart.
  const datasetLabel = path.split('/').filter(Boolean).pop() || path;
  const handleAddToCart = async () => {
    try {
      await addToCart([{ fsp_name: fspName, path, label: datasetLabel }]);
      toast.success(`Added "${datasetLabel}" to the cart`);
      outlet?.openDrawer('cart');
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      toast.error(
        `Error adding "${datasetLabel}" to the cart: ${errorMessage}`
      );
    }
  };

  return (
    <div className="min-w-full p-4 shadow-sm rounded-md bg-primary-light/30">
      {warnings.length > 0 ? (
        <div className="flex flex-col mb-1">
          {warnings.map(warning => (
            <MetadataHint key={warning.case} variant={warning} />
          ))}
        </div>
      ) : null}
      <div className="flex gap-12 w-full h-fit">
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2 max-h-full">
            {!zarrMetadataQuery.data?.omeZarrUrl ? (
              <div className="p-2">
                <img
                  alt="Zarr logo"
                  className="max-h-44 rounded-md"
                  src={zarrLogo}
                />
              </div>
            ) : zarrMetadataQuery.data?.omeZarrUrl &&
              thumbnailQuery.isPending ? (
              <div className="w-72 h-72 animate-pulse bg-surface text-foreground flex">
                <Typography className="place-self-center text-center w-full">
                  Loading thumbnail...
                </Typography>
              </div>
            ) : thumbnailQuery.isError ? (
              <div className="p-2">
                <img
                  alt="Zarr logo"
                  className="max-h-44 rounded-md"
                  src={zarrLogo}
                />
                <Typography className="text-error text-xs pt-3">
                  {thumbnailQuery.error.message}
                </Typography>
              </div>
            ) : !thumbnailQuery.isPending && thumbnailQuery.data ? (
              <img
                alt="Thumbnail"
                className="max-h-72 max-w-max rounded-md"
                id="thumbnail"
                src={thumbnailQuery.data}
              />
            ) : null}
          </div>

          {openWithToolUrls ? (
            <DataToolLinks
              compact={mainPanelWidth <= 1000}
              dataLinkUrl={openWithToolUrls.copy || undefined}
              fspName={fspName}
              incompatibleViewers={incompatibleViewers}
              onAddToCart={() => void handleAddToCart()}
              onOpenNeuroglancer={
                neuroglancerButtonTarget === 'views'
                  ? () =>
                      startScratchView(
                        [{ fsp_name: fspName, path, label: datasetLabel }],
                        datasetLabel
                      )
                  : undefined
              }
              onToolClick={handleToolClick}
              path={path}
              showCopiedTooltip={showCopiedTooltip}
              title="Open with:"
              urls={openWithToolUrls as OpenWithToolUrls}
            />
          ) : null}

          {showDataLinkDialog ? (
            <DataLinkDialog
              action="create"
              onCancel={handleDialogCancel}
              onConfirm={handleDialogConfirm}
              setPendingToolKey={setPendingToolKey}
              setShowDataLinkDialog={setShowDataLinkDialog}
              showDataLinkDialog={showDataLinkDialog}
              tools={true}
            />
          ) : null}
          {createViewDialog}
        </div>
        {zarrMetadataQuery.data?.metadata &&
        'arr' in zarrMetadataQuery.data.metadata ? (
          <div
            className={`flex ${mainPanelWidth > 1000 ? 'gap-6' : 'flex-col gap-4'} h-fit`}
          >
            <ZarrMetadataTable
              availableZarrVersions={availableZarrVersions}
              layerType={layerType}
              metadata={zarrMetadataQuery.data.metadata as Metadata}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
