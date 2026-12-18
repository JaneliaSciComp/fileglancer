import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const view = { short_key: 'v1', read_key: 'rk1', name: 'V' };
const checkout = vi.fn().mockResolvedValue(view);
let automatic = true;

vi.mock('@/hooks/useCartCheckout', () => ({
  useCartCheckout: () => ({
    checkout,
    isServedWithoutLink: async (ds: { fsp_name: string }) =>
      ds.fsp_name === 'bucket'
  })
}));
vi.mock('@/contexts/PreferencesContext', () => ({
  usePreferencesContext: () => ({
    areDataLinksAutomatic: automatic,
    dataLinkSubpathMode: 'full_path',
    toggleAutomaticDataLinks: vi.fn()
  })
}));
vi.mock('@/queries/proxiedPathQueries', () => ({
  useAllProxiedPathsQuery: () => ({ data: [] }) // nothing exists → 1 new link
}));
vi.mock('react-router', () => ({ useNavigate: () => vi.fn() }));

import CreateViewButton from '@/components/ui/Views/CreateViewButton';

const datasets = [{ fsp_name: 'f', path: '/a', label: 'A' }];

beforeEach(() => {
  checkout.mockClear();
  automatic = true;
  vi.spyOn(window, 'open').mockReturnValue({
    location: { href: '' },
    close: vi.fn(),
    document: document.implementation.createHTMLDocument()
  } as unknown as Window);
});

describe('CreateViewButton', () => {
  it('creates a scratch View at once, without asking a name', async () => {
    const onCreated = vi.fn();
    const user = userEvent.setup();
    render(
      <CreateViewButton datasets={datasets} name="V" onCreated={onCreated} />
    );
    await user.click(screen.getByRole('button', { name: /create view/i }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(view));
    expect(checkout).toHaveBeenCalledWith(datasets, 'V', undefined, {
      snapshot: false
    });
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('asks data-link consent when links are not automatic, then creates on Continue', async () => {
    automatic = false;
    const onCreated = vi.fn();
    const user = userEvent.setup();
    render(
      <CreateViewButton datasets={datasets} name="V" onCreated={onCreated} />
    );
    await user.click(screen.getByRole('button', { name: /create view/i }));

    expect(
      await screen.findByText(/are you sure you want to create a data link/i)
    ).toBeInTheDocument();
    expect(checkout).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /continue/i }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(view));
  });

  it('warns of a dimension mismatch before creating', async () => {
    const user = userEvent.setup();
    render(<CreateViewButton datasets={datasets} hasMismatch name="V" />);
    await user.click(screen.getByRole('button', { name: /create view/i }));

    expect(
      await screen.findByText(/differ from the first layer/i)
    ).toBeInTheDocument();
    expect(checkout).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /^create$/i }));
    await waitFor(() => expect(checkout).toHaveBeenCalled());
  });
});
