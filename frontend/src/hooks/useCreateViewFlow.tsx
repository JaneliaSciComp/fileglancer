import { useState } from 'react';
import { Typography } from '@material-tailwind/react';
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router';
import type { ReactNode } from 'react';

import { useCartCheckout } from '@/hooks/useCartCheckout';
import type { UrlPrefixes } from '@/hooks/useCartCheckout';
import { defaultUrlPrefix, validateUrlPrefix } from '@/hooks/useDataToolLinks';
import { usePreferencesContext } from '@/contexts/PreferencesContext';
import { useAllProxiedPathsQuery } from '@/queries/proxiedPathQueries';
import { datasetKey, normalizeFspRootPath } from '@/utils/pathHandling';
import { failPendingTab, openPendingTab } from '@/utils/pendingTab';
import FgButton from '@/components/designSystem/atoms/FgButton';
import FgSwitch from '@/components/designSystem/atoms/formElements/FgSwitch';
import FgDialog from '@/components/ui/Dialogs/FgDialog';
import { CustomSubpathInput } from '@/components/ui/Dialogs/DataLink';
import type { CartItem } from '@/queries/preferencesQueries';
import type { View } from '@/queries/viewQueries';

type PendingRequest = {
  datasets: CartItem[];
  /** One dataset per Data Link checkout will create. */
  newLinks: CartItem[];
  needsLinkConsent: boolean;
  // Checked by the caller: against the cart, or the View being added to.
  hasMismatch: boolean;
} &
  // Creates a scratch View named `name` and opens it in the viewer.
  (| { mode: 'scratch'; name: string; onCreated?: (view: View) => void }
    | {
        mode: 'add';
        add: (datasets: CartItem[], urlPrefixes?: UrlPrefixes) => Promise<void>;
      }
  );

export function useCreateViewFlow() {
  const { checkout, isServedWithoutLink } = useCartCheckout();
  const {
    areDataLinksAutomatic,
    dataLinkSubpathMode,
    toggleAutomaticDataLinks
  } = usePreferencesContext();
  const allProxiedPathsQuery = useAllProxiedPathsQuery();
  const navigate = useNavigate();

  const [pending, setPending] = useState(false);
  const [request, setRequestState] = useState<PendingRequest | null>(null);
  // Data link names typed in the dialog, used when naming mode is 'custom'.
  const [urlPrefixes, setUrlPrefixes] = useState<UrlPrefixes>({});

  const askNames = dataLinkSubpathMode === 'custom';
  const setRequest = (next: PendingRequest | null) => {
    setRequestState(next);
    setUrlPrefixes(
      Object.fromEntries(
        (next?.newLinks ?? []).map(ds => [
          datasetKey(ds.fsp_name, ds.path),
          defaultUrlPrefix(
            'custom',
            normalizeFspRootPath(ds.path),
            ds.fsp_name,
            null
          )
        ])
      )
    );
  };
  const prefixErrors = askNames
    ? Object.values(urlPrefixes).map(validateUrlPrefix).filter(Boolean)
    : [];
  const chosenPrefixes = askNames ? urlPrefixes : undefined;

  const openScratch = async (
    datasets: CartItem[],
    name: string,
    prefixes?: UrlPrefixes,
    tab: Window | null = openPendingTab()
  ) => {
    try {
      const view = await checkout(datasets, name, prefixes, {
        snapshot: false
      });
      const path = `/view/${view.read_key}`;
      if (tab) {
        tab.location.href = path;
      } else {
        navigate(path);
      }
      return view;
    } catch (error) {
      failPendingTab(
        tab,
        error instanceof Error ? error.message : 'Open failed'
      );
      throw error;
    }
  };

  const runRequest = async () => {
    if (!request) {
      return;
    }
    setPending(true);
    try {
      if (request.mode === 'add') {
        await request.add(request.datasets, chosenPrefixes);
      } else {
        const view = await openScratch(
          request.datasets,
          request.name,
          chosenPrefixes
        );
        request.onCreated?.(view);
      }
      setRequest(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Checkout failed');
    } finally {
      setPending(false);
    }
  };

  const linkConsent = async (datasets: CartItem[]) => {
    const existingKeys = new Set(
      (allProxiedPathsQuery.data ?? []).map(p => datasetKey(p.fsp_name, p.path))
    );
    const newLinksByKey = new Map<string, CartItem>();
    for (const ds of datasets) {
      const key = datasetKey(ds.fsp_name, ds.path);
      // Buckets and externally mapped paths need no Data Link, so they never count
      if (
        !existingKeys.has(key) &&
        !newLinksByKey.has(key) &&
        !(await isServedWithoutLink(ds))
      ) {
        newLinksByKey.set(key, ds);
      }
    }
    const newLinks = [...newLinksByKey.values()];
    const autoLinksCoverThis =
      areDataLinksAutomatic && dataLinkSubpathMode !== 'custom';
    return {
      newLinks,
      needsLinkConsent: !autoLinksCoverThis && newLinks.length > 0
    };
  };

  // Checking for external URLs can fetch, so the start* entry points are
  // async; `pending` covers the check and whatever `then` awaits.
  const withConsent = (
    datasets: CartItem[],
    then: (
      consent: Awaited<ReturnType<typeof linkConsent>>
    ) => void | Promise<void>,
    failMessage: string,
    onAbort?: (message: string) => void
  ) => {
    if (datasets.length === 0) {
      toast.error('Nothing to add');
      return;
    }
    setPending(true);
    linkConsent(datasets)
      .then(then)
      .catch(error => {
        const message = error instanceof Error ? error.message : failMessage;
        onAbort?.(message);
        toast.error(message);
      })
      .finally(() => setPending(false));
  };

  /**
   * Creates a scratch View and opens it in the viewer. The dialog shows only
   * to ask Data Link consent or warn of a dimension mismatch.
   */
  const startScratchView = (
    datasets: CartItem[],
    name: string,
    {
      hasMismatch = false,
      onCreated
    }: { hasMismatch?: boolean; onCreated?: (view: View) => void } = {}
  ) => {
    if (datasets.length === 0) {
      toast.error('Nothing to open');
      return;
    }
    // Open the tab while the click's user activation is still fresh: the
    // consent check can fetch, and building the state renders a thumbnail per
    // dataset, either of which can outlast it and get the popup blocked.
    // Falls back to this tab if blocked anyway.
    const tab = openPendingTab();
    withConsent(
      datasets,
      consent => {
        if (!consent.needsLinkConsent && !hasMismatch) {
          return openScratch(datasets, name, undefined, tab).then(view =>
            onCreated?.(view)
          );
        }
        // The dialog's confirming click opens a fresh tab.
        tab?.close();
        setRequest({
          datasets,
          ...consent,
          mode: 'scratch',
          name,
          hasMismatch,
          onCreated
        });
      },
      'Open failed',
      message => failPendingTab(tab, message)
    );
  };

  const startAddToView = (
    datasets: CartItem[],
    hasMismatch: boolean,
    add: (datasets: CartItem[], urlPrefixes?: UrlPrefixes) => Promise<void>
  ) =>
    withConsent(
      datasets,
      consent => {
        if (!consent.needsLinkConsent && !hasMismatch) {
          // Nothing to ask.
          return add(datasets);
        }
        setRequest({ datasets, ...consent, mode: 'add', add, hasMismatch });
      },
      'Add failed'
    );

  // Automatic links in custom naming mode: consent was already given, only
  // the names are missing (mirrors DataLinkDialog's isAutoCustom branch).
  const autoCustom = areDataLinksAutomatic && askNames;
  const open = request !== null;
  const scratching = request?.mode === 'scratch';
  const dialog: ReactNode = request ? (
    <FgDialog onClose={() => setRequest(null)} open={open}>
      <div className="flex flex-col gap-2 my-4">
        <Typography className="text-foreground font-semibold">
          {scratching ? 'Create View' : 'Add to this View'}
        </Typography>

        {request.needsLinkConsent ? (
          <>
            <Typography className="text-foreground font-semibold">
              {autoCustom
                ? `Set data link name${request.newLinks.length === 1 ? '' : 's'}`
                : 'Are you sure you want to create a data link?'}
            </Typography>
            <Typography className="text-foreground">
              This will create {request.newLinks.length} data link
              {request.newLinks.length === 1 ? '' : 's'}
              {scratching ? ' and 1 View' : ''}. If you share the data link(s)
              with internal collaborators, they will be able to view these data.
            </Typography>
            {autoCustom ? null : (
              <div className="flex flex-col gap-2">
                <Typography className="font-semibold text-foreground">
                  Don't ask me this again:
                </Typography>
                <FgSwitch
                  checked={areDataLinksAutomatic}
                  label="Automatically create data links"
                  onChange={() => {
                    void toggleAutomaticDataLinks();
                  }}
                />
              </div>
            )}
            {askNames
              ? request.newLinks.map(ds => {
                  const key = datasetKey(ds.fsp_name, ds.path);
                  return (
                    <CustomSubpathInput
                      error={validateUrlPrefix(urlPrefixes[key] ?? '')}
                      key={key}
                      label={`Data link name for ${ds.label}`}
                      onChange={value =>
                        setUrlPrefixes(prev => ({ ...prev, [key]: value }))
                      }
                      value={urlPrefixes[key] ?? ''}
                    />
                  );
                })
              : null}
          </>
        ) : null}

        {request.hasMismatch ? (
          <div className="flex flex-col gap-1">
            <Typography className="text-warning-dark dark:text-warning-light font-semibold">
              Some layers have dimensions that differ from the first layer.
            </Typography>
            <Typography className="text-foreground">
              {scratching
                ? 'Expand each dataset in the Layer Cart to see its full dimensions.'
                : "After adding, see each dataset's full dimensions in the Sources tab."}
            </Typography>
          </div>
        ) : null}

        <div className="flex gap-4">
          <FgButton
            disabled={pending || prefixErrors.length > 0}
            loading={pending}
            loadingText={scratching ? 'Creating...' : 'Adding...'}
            onClick={() => void runRequest()}
          >
            {request.needsLinkConsent
              ? 'Continue'
              : scratching
                ? 'Create'
                : 'Add'}
          </FgButton>
          <FgButton
            disabled={pending}
            onClick={() => setRequest(null)}
            variant="ghost"
          >
            Cancel
          </FgButton>
        </div>
      </div>
    </FgDialog>
  ) : null;

  return { startScratchView, startAddToView, dialog, pending };
}
