import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast';

const checkout = vi.fn();
const resolveCartDatasets = vi.fn();
const navigate = vi.fn();
let automatic = true;
let subpathMode = 'full_path';
vi.mock('@/hooks/useCartCheckout', () => ({
  useCartCheckout: () => ({
    checkout,
    resolveCartDatasets,
    isServedWithoutLink: async (ds: { fsp_name: string }) =>
      ds.fsp_name === 'bucket'
  })
}));
vi.mock('@/contexts/PreferencesContext', () => ({
  usePreferencesContext: () => ({
    areDataLinksAutomatic: automatic,
    dataLinkSubpathMode: subpathMode,
    toggleAutomaticDataLinks: vi.fn()
  })
}));
vi.mock('@/queries/proxiedPathQueries', () => ({
  useAllProxiedPathsQuery: () => ({ data: [] })
}));
vi.mock('react-router', () => ({ useNavigate: () => navigate }));

import { useCreateViewFlow } from '@/hooks/useCreateViewFlow';

const datasets = [{ fsp_name: 'f', path: '/a', label: 'A' }];

type FlowApi = ReturnType<typeof useCreateViewFlow>;

// Renders the hook for real (rather than via renderHook) so its returned
// `dialog` node stays reactive across state updates, the same way
// CreateViewButton consumes it.
function Harness({ apiRef }: { apiRef: { current: FlowApi | null } }) {
  const api = useCreateViewFlow();
  apiRef.current = api;
  return <>{api.dialog}</>;
}

// The pre-opened tab the scratch View is handed to.
let tab: {
  location: { href: string };
  close: ReturnType<typeof vi.fn>;
  document: Document;
};
beforeEach(() => {
  localStorage.clear();
  tab = {
    location: { href: '' },
    close: vi.fn(),
    document: document.implementation.createHTMLDocument()
  };
  vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  checkout
    .mockReset()
    .mockResolvedValue({ short_key: 'v1', read_key: 'rk1', name: 'A' });
  automatic = true;
  subpathMode = 'full_path';
  navigate.mockReset();
  resolveCartDatasets.mockReset().mockResolvedValue([{ url: 'u' }]);
});

describe('useCreateViewFlow scratch', () => {
  it('creates a scratch View and opens its real URL in a new tab, without a dialog, when links are automatic', async () => {
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);

    act(() => {
      apiRef.current!.startScratchView(datasets, 'A');
    });

    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    await waitFor(() => expect(window.open).toHaveBeenCalledWith('', '_blank'));
    await waitFor(() => expect(tab.location.href).not.toBe(''));
    expect(tab.location.href).toContain('/view/rk1');
    expect(checkout).toHaveBeenCalledWith(datasets, 'A', undefined, {
      snapshot: false
    });
    // Nothing is stashed in the browser any more.
    expect(localStorage.length).toBe(0);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('falls back to this tab when the popup is blocked', async () => {
    vi.mocked(window.open).mockReturnValue(null);
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);

    act(() => {
      apiRef.current!.startScratchView(datasets, 'A');
    });

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/view/rk1'));
  });

  it('asks only for data-link consent (no name) when links are not automatic', async () => {
    automatic = false;
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);

    act(() => {
      apiRef.current!.startScratchView(datasets, 'A');
    });

    expect(
      await screen.findByText(/are you sure you want to create a data link/i)
    ).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();

    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: /continue/i }));
    await waitFor(() => expect(tab.location.href).not.toBe(''));
  });

  it('opens the tab on the click and closes it again when consent is needed', async () => {
    automatic = false;
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);

    act(() => {
      apiRef.current!.startScratchView(datasets, 'A');
    });

    // Synchronously, inside the click's user activation.
    expect(window.open).toHaveBeenCalledWith('', '_blank');
    await screen.findByText(/are you sure you want to create a data link/i);
    expect(tab.close).toHaveBeenCalled();
    expect(tab.location.href).toBe('');
  });

  it('toasts and stays put when the scratch View cannot be built', async () => {
    checkout.mockRejectedValue(new Error('No layers'));
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);

    act(() => {
      apiRef.current!.startScratchView(datasets, 'A');
    });

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No layers'));
    // The user is looking at the new tab: the error shows there too.
    expect(tab.close).not.toHaveBeenCalled();
    expect(tab.document.body.textContent).toContain('No layers');
    expect(tab.location.href).toBe('');
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('useCreateViewFlow', () => {
  it('asks for a name per new data link in custom naming mode and checks out with them', async () => {
    subpathMode = 'custom';
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);

    act(() => {
      apiRef.current!.startScratchView(
        [{ fsp_name: 'f', path: 'x/a.zarr', label: 'a.zarr' }],
        'A'
      );
    });

    const input = await screen.findByLabelText('Data link name for a.zarr');
    expect(input).toHaveValue('a.zarr');
    const user = userEvent.setup();
    await user.clear(input);
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    await user.type(input, 'my-link');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(checkout).toHaveBeenCalledWith(
      [{ fsp_name: 'f', path: 'x/a.zarr', label: 'a.zarr' }],
      'A',
      { 'f::x/a.zarr': 'my-link' },
      { snapshot: false }
    );
  });

  it('only asks for names, not consent, when links are automatic in custom mode', async () => {
    subpathMode = 'custom';
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);

    act(() => {
      apiRef.current!.startScratchView(
        [{ fsp_name: 'f', path: '.', label: 'root' }],
        'A'
      );
    });

    expect(await screen.findByText('Set data link name')).toBeInTheDocument();
    expect(
      screen.queryByText(/are you sure you want to create a data link/i)
    ).toBeNull();
    expect(screen.queryByLabelText(/automatically create/i)).toBeNull();
    // FSP root: the default name is the FSP, not "."
    expect(screen.getByLabelText('Data link name for root')).toHaveValue('f');
    expect(
      screen.getByRole('button', { name: /continue/i })
    ).not.toBeDisabled();
  });

  it('asks no data-link consent for a bucket dataset, which needs no link', async () => {
    automatic = false;
    const onCreated = vi.fn();
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);

    act(() => {
      apiRef.current!.startScratchView(
        [{ fsp_name: 'bucket', path: 'sample.zarr', label: 'S' }],
        'A',
        { onCreated }
      );
    });

    await waitFor(() =>
      expect(onCreated).toHaveBeenCalledWith(
        expect.objectContaining({ read_key: 'rk1' })
      )
    );
    expect(
      screen.queryByText(/are you sure you want to create a data link/i)
    ).toBeNull();
  });

  it('warns of a dimension mismatch before creating, and keeps the dialog open when checkout fails', async () => {
    checkout.mockReset().mockRejectedValue(new Error('checkout failed'));
    const onCreated = vi.fn();
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);

    act(() => {
      apiRef.current!.startScratchView(datasets, 'A', {
        hasMismatch: true,
        onCreated
      });
    });

    expect(
      await screen.findByText(/differ from the first layer/i)
    ).toBeInTheDocument();
    expect(checkout).not.toHaveBeenCalled();
    // The tab opened on the first click is not left behind the dialog.
    expect(tab.close).toHaveBeenCalled();

    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: /^create$/i }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('checkout failed')
    );
    expect(onCreated).not.toHaveBeenCalled();
    expect(screen.getByText('Create View')).toBeInTheDocument();
  });

  it('adds to the View without a dialog when there is nothing to ask', async () => {
    const add = vi.fn().mockResolvedValue(undefined);
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);
    act(() => {
      apiRef.current!.startAddToView(datasets, false, add);
    });
    await waitFor(() => expect(add).toHaveBeenCalledWith(datasets));
    expect(screen.queryByText('Add to this View')).toBeNull();
  });

  it('asks for Data Link consent before adding to the View', async () => {
    automatic = false;
    const add = vi.fn().mockResolvedValue(undefined);
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);
    act(() => {
      apiRef.current!.startAddToView(datasets, false, add);
    });
    expect(await screen.findByText('Add to this View')).toBeInTheDocument();
    expect(
      screen.getByText(/this will create 1 data link\./i)
    ).toBeInTheDocument();
    expect(add).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(add).toHaveBeenCalledWith(datasets, undefined));
    await waitFor(() =>
      expect(screen.queryByText('Add to this View')).toBeNull()
    );
  });

  it("warns about a mismatch against the View's dimensions without blocking the add", async () => {
    const add = vi.fn().mockResolvedValue(undefined);
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);
    act(() => {
      apiRef.current!.startAddToView(datasets, true, add);
    });
    expect(
      await screen.findByText(/differ from the first layer/i)
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(add).toHaveBeenCalledWith(datasets, undefined));
  });

  it('shows Data Link consent and the mismatch warning together', async () => {
    automatic = false;
    const add = vi.fn().mockResolvedValue(undefined);
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);
    act(() => {
      apiRef.current!.startAddToView(datasets, true, add);
    });
    expect(
      await screen.findByText(/this will create 1 data link\./i)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/differ from the first layer/i)
    ).toBeInTheDocument();
  });

  it('keeps the dialog open and shows the error when adding fails', async () => {
    automatic = false;
    const add = vi.fn().mockRejectedValue(new Error('link failed'));
    const errorSpy = vi.spyOn(toast, 'error');
    const apiRef: { current: FlowApi | null } = { current: null };
    render(<Harness apiRef={apiRef} />);
    act(() => {
      apiRef.current!.startAddToView(datasets, false, add);
    });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Continue' })
    );
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('link failed'));
    expect(screen.getByText('Add to this View')).toBeInTheDocument();
    errorSpy.mockRestore();
  });
});
