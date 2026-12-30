import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoresPage } from './StoresPage';

describe('StoresPage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists stores without item statistics or additional requests', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (pathOf(String(input)) === '/stores') return jsonResponse([exampleStore]);
      throw new Error(`Unexpected request: ${input}`);
    });
    render(<StoresPage />);

    const table = await screen.findByRole('table', { name: 'Stores' });
    const headers = within(table).getAllByRole('columnheader').map((cell) => cell.textContent);
    expect(headers.slice(0, 6)).toEqual(['Public visibility', 'Automatic discovery', 'Item updates', 'Name', 'Domain', 'Website']);
    for (const label of statisticsLabels) expect(headers).not.toContain(label);
    const row = screen.getByText('Example Juegos').closest('tr')!;
    const cells = within(row).getAllByRole('cell');
    expect(cells.slice(0, 3).map((cell) => cell.textContent)).toEqual(['Visible', 'Disabled', 'Enabled']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('page')).toBe('0');
  });

  it('requests server-side sorting and text filtering for the remaining store columns', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse([exampleStore]));
    render(<StoresPage />);
    await screen.findByText('Example Juegos');

    await user.click(screen.getByRole('button', { name: 'Name' }));
    await waitFor(() => expect(new URL(String(fetchMock.mock.lastCall?.[0])).searchParams.get('sort')).toBe('name'));
    await user.type(screen.getByLabelText('Filter Country'), 'Me');

    await waitFor(() => expect(new URL(String(fetchMock.mock.lastCall?.[0])).searchParams.get('filter_country')).toBe('Me'));
    expect(new URL(String(fetchMock.mock.lastCall?.[0])).searchParams.get('sort_direction')).toBe('asc');
  });

  it('loads item statistics on mobile only after opening store details', async () => {
    const user = userEvent.setup();
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        addEventListener: vi.fn(), addListener: vi.fn(), dispatchEvent: vi.fn(),
        matches: query.includes('max-width'), media: query, onchange: null,
        removeEventListener: vi.fn(), removeListener: vi.fn()
      }))
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (pathOf(String(input)) === '/stores') return jsonResponse([exampleStore]);
      if (pathOf(String(input)) === '/stores/12/item-statistics') return jsonResponse(exampleStatistics);
      throw new Error(`Unexpected request: ${input}`);
    });
    try {
      render(<StoresPage />);
      const cards = await screen.findByRole('list', { name: 'Stores cards' });
      expect(within(cards).getByText('Website')).toBeVisible();
      await user.click(within(cards).getByRole('button', { name: /Show .* more fields/ }));
      expect(within(cards).getByText('Country')).toBeVisible();
      for (const label of statisticsLabels) expect(within(cards).queryByText(label)).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await user.click(within(cards).getByRole('button', { name: 'Edit Example Juegos' }));
      expect(screen.getByRole('heading', { name: 'Edit Store' })).toBeInTheDocument();
      const statistics = await screen.findByRole('region', { name: 'Store item statistics' });
      expect(await within(statistics).findByText('31')).toBeVisible();
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
    }
  });

  it('loads all item counts in store details while preserving the store fields', async () => {
    const user = userEvent.setup();
    const pending = deferredResponse();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (pathOf(String(input)) === '/stores') return jsonResponse([exampleStore]);
      if (pathOf(String(input)) === '/stores/12/item-statistics') return pending.response;
      throw new Error(`Unexpected request: ${input}`);
    });
    render(<StoresPage />);
    expect(screen.queryByRole('region', { name: 'Store item statistics' })).not.toBeInTheDocument();

    await user.dblClick(await screen.findByText('Example Juegos'));

    const statistics = screen.getByRole('region', { name: 'Store item statistics' });
    expect(within(statistics).getByRole('status')).toHaveTextContent('Loading store item statistics');
    expect(within(statistics).queryByText('31')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Example Juegos');
    await act(async () => { pending.resolve(jsonResponse(exampleStatistics)); });

    expect(await within(statistics).findByText('31')).toBeInTheDocument();
    expect(within(statistics).getByText('Total store items')).toBeInTheDocument();
    const classification = within(statistics).getByRole('table', { name: 'Store items by boardgame classification' });
    expect(within(classification).getAllByRole('row').map((row) =>
      within(row).queryAllByRole('cell').map((cell) => cell.textContent)
    )).toEqual([[], ['True', 'True', '17'], ['True', 'False', '7'], ['False', 'True', '2'], ['False', 'False', '5']]);
    const statuses = within(statistics).getByRole('group', { name: 'Confirmed boardgame listing status' });
    expect(within(statuses).getByText('LISTED').nextElementSibling).toHaveTextContent('11');
    expect(within(statuses).getByText('PENDING').nextElementSibling).toHaveTextContent('3');
    expect(within(statuses).getByText('REJECTED').nextElementSibling).toHaveTextContent('2');
    expect(within(statistics).queryByText('UNLISTED')).not.toBeInTheDocument();
  });

  it('displays zero counts when the existing store has no items', async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (pathOf(String(input)) === '/stores') return jsonResponse([exampleStore]);
      if (pathOf(String(input)) === '/stores/12/item-statistics') return jsonResponse(emptyStatistics);
      throw new Error(`Unexpected request: ${input}`);
    });
    render(<StoresPage />);

    await user.dblClick(await screen.findByText('Example Juegos'));

    const statistics = screen.getByRole('region', { name: 'Store item statistics' });
    expect(await within(statistics).findAllByText('0')).toHaveLength(8);
    expect(within(statistics).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a statistics error without replacing a failed request with zero counts', async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (pathOf(String(input)) === '/stores') return jsonResponse([exampleStore]);
      if (pathOf(String(input)) === '/stores/12/item-statistics') {
        return new Response(JSON.stringify({ error: { message: 'Unavailable' } }), { status: 500 });
      }
      throw new Error(`Unexpected request: ${input}`);
    });
    render(<StoresPage />);

    await user.dblClick(await screen.findByText('Example Juegos'));

    const statistics = screen.getByRole('region', { name: 'Store item statistics' });
    expect(await within(statistics).findByRole('alert')).toHaveTextContent('Store item statistics could not be loaded.');
    expect(within(statistics).queryByText('0')).not.toBeInTheDocument();
    expect(within(statistics).queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Store' })).toBeEnabled();
  });

  it('discards another store’s late statistics after changing stores', async () => {
    const user = userEvent.setup();
    const firstStore = deferredResponse();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (pathOf(String(input)) === '/stores') {
        return jsonResponse([exampleStore, { ...exampleStore, id: 13, name: 'Other Store', canonical_domain: 'other.mx' }]);
      }
      if (pathOf(String(input)) === '/stores/12/item-statistics') return firstStore.response;
      if (pathOf(String(input)) === '/stores/13/item-statistics') return jsonResponse({ ...emptyStatistics, total_items: 99 });
      throw new Error(`Unexpected request: ${input}`);
    });
    render(<StoresPage />);
    await user.dblClick(await screen.findByText('Example Juegos'));
    const firstSignal = fetchMock.mock.calls.find(([input]) => pathOf(String(input)) === '/stores/12/item-statistics')?.[1]?.signal;

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(firstSignal?.aborted).toBe(true);
    await user.dblClick(await screen.findByText('Other Store'));
    const statistics = screen.getByRole('region', { name: 'Store item statistics' });
    expect(await within(statistics).findByText('99')).toBeInTheDocument();
    await act(async () => { firstStore.resolve(jsonResponse(exampleStatistics)); });

    expect(within(statistics).getByText('99')).toBeInTheDocument();
    expect(within(statistics).queryByText('31')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Other Store');
  });

  it('renders clean store table columns and website links', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              active: false,
              canonical_domain: 'example.mx',
              city: 'Ciudad de Mexico',
              country: 'Mexico',
              id: 12,
              logo_url: 'https://example.mx/logo.png',
              name: 'Example Juegos',
              platform: 'shopify',
              state: 'CDMX',
              status: 'active',
              updated_at: '2026-05-25T20:00:00Z',
              website_url: 'https://example.mx/'
            }
          ]
        }),
        {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        }
      )
    );

    render(<StoresPage />);

    for (const heading of ['Public visibility', 'Automatic discovery', 'Item updates', 'Name', 'Domain', 'Website', 'Platform', 'City', 'State', 'Country', 'Logo', 'Status', 'Updated']) {
      expect(await screen.findByRole('columnheader', { name: heading })).toBeInTheDocument();
    }
    expect(screen.getByRole('cell', { name: 'Hidden' })).toBeInTheDocument();
    expect(await screen.findByText('Example Juegos')).toBeInTheDocument();
    expect(screen.getByText('shopify')).toBeInTheDocument();
    expect(screen.getByText('CDMX')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'example.mx' });
    expect(link).toHaveAttribute('href', 'https://example.mx/');
    expect(screen.getByRole('img', { name: 'Example Juegos logo' })).toHaveAttribute(
      'src',
      'https://example.mx/logo.png'
    );
  });

  it('opens each affiliate list separately and saves all links on the same store', async () => {
    const user = userEvent.setup();
    const store = { ...exampleStore, platform: 'ml_affiliate', website_url: 'https://meli.la/A, https://meli.la/B' };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (pathOf(String(input)) === '/stores') return jsonResponse([store]);
      if (pathOf(String(input)) === '/stores/12/item-statistics') return jsonResponse(exampleStatistics);
      if (init?.method === 'PATCH') return jsonResponse({ ...store, ...JSON.parse(String(init.body)) });
      throw new Error('Unexpected request');
    });
    render(<StoresPage />);
    expect(await screen.findByRole('link', { name: 'List 1' })).toHaveAttribute('href', 'https://meli.la/A');
    expect(screen.getByRole('link', { name: 'List 2' })).toHaveAttribute('href', 'https://meli.la/B');
    await user.dblClick(screen.getByText(store.name));
    const urls = screen.getByLabelText('Website URL');
    expect(urls).toHaveValue(store.website_url);
    expect(screen.getByText(/Separate Mercado Libre list links/)).toBeInTheDocument();
    await user.click(urls);
    await user.paste(', https://meli.la/C');
    await user.click(screen.getByRole('button', { name: 'Save Store' }));
    expect(await screen.findByRole('link', { name: 'List 3' })).toHaveAttribute('href', 'https://meli.la/C');
    const save = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(pathOf(String(save?.[0]))).toBe('/stores/12');
    expect(JSON.parse(String(save?.[1]?.body)).website_url).toBe(store.website_url + ', https://meli.la/C');
  });

  it('guides users to manual multi-list entry and shows which URL could not be saved', async () => {
    const user = userEvent.setup();
    const message = 'Invalid Mercado Libre list URL at position 2.';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => init?.method === 'POST'
      ? new Response(JSON.stringify({ error: { message } }), { status: 400 })
      : jsonResponse([]));
    render(<StoresPage />);
    await user.click(await screen.findByRole('button', { name: 'Create from Website' }));
    await user.click(screen.getByLabelText('Website URL'));
    await user.paste('https://meli.la/A, https://meli.la/B');
    expect(screen.getByText(/Set Platform to ml_affiliate/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Detect Store Details' })).toBeDisabled();
    await user.type(screen.getByLabelText('Platform'), 'ml_affiliate');
    expect(screen.getByRole('button', { name: 'Detect Store Details' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Create Store' }));
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it('opens a clean store form and saves changes', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/stores' && !init?.method) {
        return jsonResponse([
          {
            active: true,
            canonical_domain: 'example.mx',
            city: 'Ciudad de Mexico',
            country: 'Mexico',
            discovery_active: false,
            id: 12,
            name: 'Example Juegos',
            platform: 'amazon',
            state: 'CDMX',
            status: 'active',
            update_active: true,
            website_url: 'https://example.mx/'
          }
        ]);
      }
      if (url.endsWith('/stores/12/item-statistics')) return jsonResponse(emptyStatistics);
      if (url.endsWith('/stores/12') && init?.method === 'PATCH') {
        return jsonResponse({
          active: false,
          canonical_domain: 'example.mx',
          city: 'Ciudad de Mexico',
            country: 'Mexico',
            id: 12,
            name: 'Example Updated',
            platform: 'shopify',
            state: 'CDMX',
            status: 'active',
            website_url: 'https://example.mx/'
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<StoresPage />);

    await user.dblClick(await screen.findByText('Example Juegos'));
    expect(screen.getByRole('heading', { name: 'Edit Store' })).toBeInTheDocument();

    await user.clear(screen.getByLabelText('Name'));
    await user.type(screen.getByLabelText('Name'), 'Example Updated');
    expect(screen.getByLabelText('Platform')).toHaveValue('amazon');
    await user.clear(screen.getByLabelText('Platform'));
    await user.type(screen.getByLabelText('Platform'), 'shopify');
    expect(screen.getByRole('checkbox', { name: 'Public visibility' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Automatic discovery' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Item updates' })).toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: 'Public visibility' }));
    await user.click(screen.getByRole('checkbox', { name: 'Automatic discovery' }));
    await user.click(screen.getByRole('button', { name: 'Save Store' }));

    expect(await screen.findByText('Example Updated')).toBeInTheDocument();
    const updatedRow = screen.getByText('Example Updated').closest('tr')!;
    expect(within(updatedRow).getByText('shopify')).toBeInTheDocument();
    const patchCall = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/stores/12') && init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      active: false,
      discovery_active: true,
      name: 'Example Updated',
      platform: 'shopify',
      update_active: true,
      website_url: 'https://example.mx/'
    });
  });

  it('detects website fields and creates a reviewed store', async () => {
    const user = userEvent.setup();
    const createdStore = {
      active: true,
      canonical_domain: 'newstore.mx',
      city: 'Mérida',
      country: 'Mexico',
      facebook_url: 'https://facebook.com/newstore',
      id: 91,
      instagram_url: 'https://instagram.com/newstore',
      logo_url: 'https://newstore.mx/logo.png',
      name: 'New Store',
      platform: 'woocommerce',
      state: 'Yucatán',
      status: 'active',
      website_url: 'https://newstore.mx/'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/stores' && !init?.method) {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/admin/store-profile-detections' && init?.method === 'POST') {
        return jsonResponse({
          ai_used: true,
          profile: Object.fromEntries(Object.entries(createdStore).filter(([key]) => !['active', 'id', 'status'].includes(key))),
          unresolved_fields: []
        });
      }
      if (pathOf(url) === '/stores' && init?.method === 'POST') {
        return jsonResponse(createdStore, 201);
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<StoresPage />);

    await user.click(await screen.findByRole('button', { name: 'Create from Website' }));
    expect(screen.queryByRole('region', { name: 'Store item statistics' })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Website URL'), 'newstore.mx');
    await user.click(screen.getByRole('button', { name: 'Detect Store Details' }));

    expect(await screen.findByText('All store details detected with AI enrichment. Review them before saving.')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('New Store');
    expect(screen.getByLabelText('Canonical domain')).toHaveValue('newstore.mx');
    expect(screen.getByLabelText('Platform')).toHaveValue('woocommerce');

    await user.click(screen.getByRole('button', { name: 'Create Store' }));

    expect(await screen.findByText('New Store')).toBeInTheDocument();
    const createdRow = screen.getByText('New Store').closest('tr')!;
    expect(within(createdRow).getByText('woocommerce')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => pathOf(String(input)).endsWith('/item-statistics'))).toBe(false);
    const createCall = fetchMock.mock.calls.find(
      ([url, init]) => pathOf(String(url)) === '/stores' && init?.method === 'POST'
    );
    expect(JSON.parse(String(createCall?.[1]?.body))).toMatchObject({
      active: true,
      canonical_domain: 'newstore.mx',
      discovery_active: true,
      name: 'New Store',
      platform: 'woocommerce',
      update_active: true,
      website_url: 'https://newstore.mx/'
    });
  });

  it('allows manual discovery and disables item updates when both saved flags are off', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/stores' && !init?.method) {
        return jsonResponse([
          {
            canonical_domain: 'example.mx',
            country: 'Mexico',
            discovery_active: false,
            id: 12,
            name: 'Example Juegos',
            status: 'active',
            update_active: false,
            website_url: 'https://example.mx/'
          }
        ]);
      }
      if (url.endsWith('/admin/operations/stores/12/item-discovery-runs') && init?.method === 'POST') {
        return jsonResponse({
          completed_at: null,
          error: null,
          id: 'run-2',
          result: null,
          started_at: '2026-05-25T20:00:00Z',
          status: 'running',
          type: 'item_discovery'
        }, 202);
      }
      if (url.endsWith('/stores/12/item-statistics')) return jsonResponse(emptyStatistics);
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<StoresPage />);

    await user.dblClick(await screen.findByText('Example Juegos'));
    expect(screen.getByRole('checkbox', { name: 'Automatic discovery' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Run Item Update' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'Item updates' }));
    expect(screen.getByRole('button', { name: 'Run Item Update' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Run Item Discovery' }));

    expect(await screen.findByText('Item discovery started.')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:4001/admin/operations/stores/12/item-discovery-runs', {
      credentials: 'include',
      method: 'POST'
    });
  });

  it('runs updates for the selected store when its saved flag is on', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/stores' && !init?.method) {
        return jsonResponse([
          {
            canonical_domain: 'example.mx',
            country: 'Mexico',
            id: 12,
            name: 'Example Juegos',
            status: 'active',
            update_active: true,
            website_url: 'https://example.mx/'
          }
        ]);
      }
      if (url.endsWith('/admin/operations/item-update-runs') && init?.method === 'POST') {
        return jsonResponse({
          completed_at: null,
          error: null,
          id: 'run-3',
          result: null,
          started_at: '2026-06-08T20:00:00Z',
          status: 'running',
          type: 'item_update'
        }, 202);
      }
      if (url.endsWith('/stores/12/item-statistics')) return jsonResponse(emptyStatistics);
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<StoresPage />);

    await user.dblClick(await screen.findByText('Example Juegos'));
    await user.click(screen.getByRole('checkbox', { name: 'Item updates' }));
    await user.click(screen.getByRole('button', { name: 'Run Item Update' }));

    expect(await screen.findByText('Item update started.')).toBeInTheDocument();
    const updateCall = fetchMock.mock.calls.find(([url]) => pathOf(String(url)) === '/admin/operations/item-update-runs');
    expect(updateCall?.[1]).toMatchObject({ credentials: 'include', method: 'POST' });
    expect(JSON.parse(String(updateCall?.[1]?.body))).toEqual({ store_ids: [12] });
  });
});

const exampleStore = {
  active: true,
  canonical_domain: 'example.mx',
  country: 'Mexico',
  discovery_active: false,
  id: 12,
  name: 'Example Juegos',
  status: 'active',
  update_active: true,
  website_url: 'https://example.mx/'
};

const statisticsLabels = [
  'Total items',
  'Boardgame: True / Confirmed: True',
  'Boardgame: True / Confirmed: False',
  'Boardgame: False / Confirmed: True',
  'Boardgame: False / Confirmed: False',
  'Confirmed boardgames: Listed',
  'Confirmed boardgames: Pending',
  'Confirmed boardgames: Rejected'
];

const exampleStatistics = {
  total_items: 31,
  boardgame_true_confirmed_true: 17,
  boardgame_true_confirmed_false: 7,
  boardgame_false_confirmed_true: 2,
  boardgame_false_confirmed_false: 5,
  confirmed_boardgame_listed: 11,
  confirmed_boardgame_pending: 3,
  confirmed_boardgame_rejected: 2
};

const emptyStatistics = {
  total_items: 0,
  boardgame_true_confirmed_true: 0,
  boardgame_true_confirmed_false: 0,
  boardgame_false_confirmed_true: 0,
  boardgame_false_confirmed_false: 0,
  confirmed_boardgame_listed: 0,
  confirmed_boardgame_pending: 0,
  confirmed_boardgame_rejected: 0
};

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const response = new Promise<Response>((resolveResponse) => { resolve = resolveResponse; });
  return { resolve, response };
}

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify({ data }), {
    headers: { 'Content-Type': 'application/json' },
    status
  });
}

function pathOf(url: string) {
  return new URL(url).pathname;
}
