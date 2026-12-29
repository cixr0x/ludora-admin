import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ListingCandidatesPage } from './ListingCandidatesPage';

describe('ListingCandidatesPage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders discovery item candidate fields', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              availability: 'in_stock',
              store_active: false,
              id: 'item-candidate-1',
              image_url: 'https://store.mx/azul.jpg',
              is_boardgame: true,
              is_boardgame_confirmed: true,
              last_updated: '2026-05-25T10:00:00.000Z',
              refreshed_date: '2026-05-26T09:00:00.000Z',
              language: 'es',
              language_evidence: 'Highlights: 10+ 2-4 jugadores 45 min Español',
              language_source: 'product_highlights',
              match_score: '0.9400',
              match_source: 'LOCAL',
              matched_name: 'Azul',
              max_players: 4,
              min_players: 2,
              original_title: 'Azul MX Original',
              price: '899.00',
              price_source: 'json_ld_offer',
              processing_error: '',
              publisher: 'Plan B Games',
              raw_price: '899.00',
              source_url: 'https://store.mx/products/azul-mx',
              affiliate_link: 'https://meli.la/azul?tag=1&ref=2',
              listing_status: 'LISTED',
              store_id: 42,
              title: 'Azul MX',
              availability_source: 'json_ld_offer'
            },
            {
              availability: 'unavailable',
              store_active: true,
              id: 'item-candidate-2',
              affiliate_link: 'javascript:alert(1)',
              is_boardgame: false,
              is_boardgame_confirmed: false,
              last_updated: '2026-05-25T11:00:00.000Z',
              language: 'en',
              match_source: 'NONE',
              price: null,
              processing_error: 'BGG client is not configured',
              publisher: '',
              raw_price: '',
              listing_status: 'PENDING',
              store_id: 43,
              title: 'Catan Ingles'
            }
          ]
        }),
        {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        }
      )
    );

    render(<ListingCandidatesPage />);

    const headers = await screen.findAllByRole('columnheader');
    expect(headers[0]).toHaveTextContent('Image');
    expect(headers[2]).toHaveTextContent('Item visibility');
    expect(screen.getByRole('columnheader', { name: 'Original Title' })).toBeInTheDocument();
    expect(await screen.findByText('Azul MX')).toBeInTheDocument();
    expect(screen.getByText('Azul MX Original')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Azul MX product image' })).toHaveAttribute('src', 'https://store.mx/azul.jpg');
    const itemLink = screen.getByRole('link', { name: 'https://store.mx/products/azul-mx' });
    expect(itemLink).toHaveAttribute('href', 'https://store.mx/products/azul-mx');
    expect(screen.getByRole('columnheader', { name: 'Item URL' }).nextElementSibling).toHaveTextContent('Affiliate Link');
    expect(screen.getByLabelText('Filter Affiliate Link')).toBeInTheDocument();
    const affiliate = screen.getByRole('link', { name: 'https://meli.la/azul?tag=1&ref=2' });
    expect(affiliate).toHaveAttribute('href', 'https://meli.la/azul?tag=1&ref=2');
    expect(affiliate).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByRole('link', { name: 'javascript:alert(1)' })).not.toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('Plan B Games')).toBeInTheDocument();
    expect(screen.queryByText('LIKELY_BOARDGAME')).not.toBeInTheDocument();
    expect(screen.getAllByText('true').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('false').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('899.00')).toBeInTheDocument();
    expect(screen.getByText('in_stock')).toBeInTheDocument();
    expect(screen.getByText('unavailable')).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Hidden' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Visible' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Item visibility' })).toBeInTheDocument();
    expect(screen.getByText('2026-05-26T09:00:00.000Z')).toBeInTheDocument();
    expect(screen.getAllByText('json_ld_offer').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('es')).toBeInTheDocument();
    expect(screen.getByText('product_highlights')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Language Evidence' })).not.toBeInTheDocument();
    expect(screen.queryByText('Highlights: 10+ 2-4 jugadores 45 min Español')).not.toBeInTheDocument();
    expect(screen.getByText('2-4')).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'LISTED' })).toBeInTheDocument();
    expect(screen.getByText('LOCAL')).toBeInTheDocument();
    expect(screen.getByText('Azul')).toBeInTheDocument();
    expect(screen.getByText('0.9400')).toBeInTheDocument();
    expect(screen.getByText('BGG client is not configured')).toBeInTheDocument();
  });

  it('filters store items by column value', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const rows = url.includes('filter_title=')
        ? [
            {
              id: 'item-candidate-2',
              store_id: 43,
              title: 'Catan Ingles'
            }
          ]
        : [
            {
              id: 'item-candidate-1',
              store_id: 42,
              title: 'Azul MX'
            },
            {
              id: 'item-candidate-2',
              store_id: 43,
              title: 'Catan Ingles'
            }
          ];

      return new Response(
        JSON.stringify({
          data: rows,
          meta: { page: 0, page_size: 100, total: rows.length }
        }),
        {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        }
      );
    });

    render(<ListingCandidatesPage />);

    expect(await screen.findByText('Azul MX')).toBeInTheDocument();
    expect(screen.getByText('Catan Ingles')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Filter Title'), 'catan');

    await waitFor(() => {
      expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain('filter_title=catan');
    });
    expect(screen.queryByText('Azul MX')).not.toBeInTheDocument();
    expect(screen.getByText('Catan Ingles')).toBeInTheDocument();
  });

  it('loads store items by last updated descending by default', async () => {
    const listingRequests: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings') {
        listingRequests.push(url);
        return jsonResponse([{ id: 'item-candidate-1', title: 'Azul MX' }], 200, { page: 0, page_size: 100, total: 1 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ListingCandidatesPage />);

    expect(await screen.findByText('Azul MX')).toBeInTheDocument();
    expect(listingRequests[0]).toContain('sort=last_updated');
    expect(listingRequests[0]).toContain('sort_direction=desc');
  });

  it('updates boardgame confirmation from table actions', async () => {
    const user = userEvent.setup();
    const originalCandidate = {
      availability: 'available',
      id: '3365',
      image_url: 'https://store.mx/kitchen-rush.jpg',
      is_boardgame: false,
      is_boardgame_confirmed: false,
      price: '899.00',
      source_url: 'https://store.mx/products/kitchen-rush',
      listing_status: 'PENDING',
      store_id: 42,
      title: 'Kitchen Rush'
    };
    const confirmedCandidate = {
      ...originalCandidate,
      is_boardgame: true,
      is_boardgame_confirmed: true,
      item_id: 77,
      match_source: 'LOCAL',
      listing_status: 'PENDING'
    };
    let currentCandidate = originalCandidate;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings' && !init?.method) {
        return jsonResponse([currentCandidate], 200, { page: 0, page_size: 100, total: 1 });
      }
      if (pathOf(url) === '/discovery/listings/3365/confirm-boardgame' && init?.method === 'POST') {
        currentCandidate = confirmedCandidate;
        return jsonResponse(confirmedCandidate);
      }
      if (pathOf(url) === '/discovery/listings/3365' && init?.method === 'PATCH') {
        currentCandidate = {
          ...currentCandidate,
          ...JSON.parse(String(init.body))
        };
        return jsonResponse({
          ...currentCandidate
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ListingCandidatesPage />);

    expect(await screen.findByText('Kitchen Rush')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mark as boardgame' }));

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) => pathOf(String(url)) === '/discovery/listings/3365/confirm-boardgame' && init?.method === 'POST'
        )
      ).toBe(true)
    );
    expect(currentCandidate).toMatchObject({
      is_boardgame: true,
      is_boardgame_confirmed: true,
      item_id: 77,
      match_source: 'LOCAL'
    });
    expect(await screen.findByText('Store item marked as boardgame.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark as boardgame' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Mark as not boardgame' })).not.toBeDisabled();
  });

  it('batch confirms store items selected from the default mobile cards sequentially', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      matches: query.includes('max-width'),
      removeEventListener: vi.fn(),
      removeListener: vi.fn()
    })));
    const originalCandidates = [
      {
        availability: 'available',
        id: '101',
        is_boardgame: false,
        is_boardgame_confirmed: false,
        listing_status: 'PENDING',
        source_url: 'https://store.mx/products/first-game',
        store_id: 42,
        title: 'First Game'
      },
      {
        availability: 'available',
        id: '102',
        is_boardgame: false,
        is_boardgame_confirmed: false,
        listing_status: 'PENDING',
        source_url: 'https://store.mx/products/second-game',
        store_id: 42,
        title: 'Second Game'
      }
    ];
    let currentCandidates = originalCandidates;
    const confirmationCalls: string[] = [];
    let resolveFirstConfirmation: (() => void) | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const path = pathOf(url);
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse(currentCandidates, 200, { page: 0, page_size: 100, total: currentCandidates.length });
      }
      if (path === '/discovery/listings/101/confirm-boardgame' && init?.method === 'POST') {
        confirmationCalls.push('101');
        return new Promise<Response>((resolve) => {
          resolveFirstConfirmation = () => {
            const confirmed = { ...originalCandidates[0], is_boardgame: true, is_boardgame_confirmed: true };
            currentCandidates = [confirmed, currentCandidates[1]];
            resolve(jsonResponse(confirmed));
          };
        });
      }
      if (path === '/discovery/listings/102/confirm-boardgame' && init?.method === 'POST') {
        confirmationCalls.push('102');
        const confirmed = { ...originalCandidates[1], is_boardgame: true, is_boardgame_confirmed: true };
        currentCandidates = [currentCandidates[0], confirmed];
        return jsonResponse(confirmed);
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ListingCandidatesPage />);

    expect(await screen.findByText('First Game')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Batch confirmation' }));
    const cards = screen.getByRole('list', { name: 'Store items cards' });
    const firstSelection = within(cards).getByRole('checkbox', { name: 'Select First Game' });
    expect(firstSelection.closest('.MuiCheckbox-root')).toBeVisible();
    await user.click(firstSelection);
    await user.click(within(cards).getByRole('checkbox', { name: 'Select Second Game' }));
    await user.click(screen.getByRole('button', { name: 'Confirm selected boardgames' }));

    await waitFor(() => expect(confirmationCalls).toEqual(['101']));
    expect(screen.getByText('Confirming 1 / 2')).toBeInTheDocument();

    resolveFirstConfirmation?.();

    await waitFor(() => expect(confirmationCalls).toEqual(['101', '102']));
    expect(await screen.findByText('Confirmed 2 store items as boardgames.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select First Game' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Second Game' })).not.toBeChecked();
  });

  it('selects an inclusive range of store items with shift-click', async () => {
    const user = userEvent.setup();
    const candidates = [
      { id: '111', is_boardgame_confirmed: false, title: 'First Range Item' },
      { id: '112', is_boardgame_confirmed: false, title: 'Second Range Item' },
      { id: '113', is_boardgame_confirmed: true, title: 'Already Confirmed Item' },
      { id: '114', is_boardgame_confirmed: false, title: 'Fourth Range Item' }
    ];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings' && !init?.method) {
        return jsonResponse(candidates, 200, { page: 0, page_size: 100, total: candidates.length });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ListingCandidatesPage />);

    expect(await screen.findByText('First Range Item')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Batch confirmation' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select First Range Item' }));
    await user.keyboard('{Shift>}');
    await user.click(screen.getByRole('checkbox', { name: 'Select Fourth Range Item' }));
    await user.keyboard('{/Shift}');

    expect(screen.getByRole('checkbox', { name: 'Select First Range Item' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Second Range Item' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Already Confirmed Item' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Select Fourth Range Item' })).toBeChecked();
    expect(screen.getByText('3 selected')).toBeInTheDocument();
  });

  it('selects and clears all loaded unconfirmed store items without shift-click', async () => {
    const user = userEvent.setup();
    const candidates = [
      { id: '121', is_boardgame_confirmed: false, title: 'First Touch Item' },
      { id: '122', is_boardgame_confirmed: true, title: 'Confirmed Touch Item' },
      { id: '123', is_boardgame_confirmed: false, title: 'Second Touch Item' }
    ];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings' && !init?.method) {
        return jsonResponse(candidates, 200, { page: 0, page_size: 100, total: candidates.length });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ListingCandidatesPage />);

    expect(await screen.findByText('First Touch Item')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Batch confirmation' }));
    await user.click(screen.getByRole('button', { name: 'Select all loaded (2)' }));

    expect(screen.getByRole('checkbox', { name: 'Select First Touch Item' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Confirmed Touch Item' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Select Second Touch Item' })).toBeChecked();
    expect(screen.getByText('2 selected')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(screen.getByRole('checkbox', { name: 'Select First Touch Item' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Second Touch Item' })).not.toBeChecked();
  });

  it('batch marks selected store items as not boardgames sequentially', async () => {
    const user = userEvent.setup();
    const originalCandidates = [
      {
        affiliate_link: null,
        availability: 'available',
        id: '201',
        is_boardgame: false,
        is_boardgame_confirmed: false,
        listing_status: 'PENDING',
        source_url: 'https://store.mx/products/sleeves',
        store_id: 42,
        title: 'Card Sleeves'
      },
      {
        affiliate_link: 'invalid legacy link',
        availability: 'available',
        id: '202',
        is_boardgame: false,
        is_boardgame_confirmed: false,
        listing_status: 'PENDING',
        source_url: 'https://store.mx/products/paint',
        store_id: 42,
        title: 'Miniature Paint'
      }
    ];
    let currentCandidates = originalCandidates;
    const patchCalls: Array<{ id: string; body: Record<string, unknown> }> = [];
    let resolveFirstUpdate: (() => void) | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const path = pathOf(url);
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse(currentCandidates, 200, { page: 0, page_size: 100, total: currentCandidates.length });
      }
      if (path === '/discovery/listings/201' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        patchCalls.push({ body, id: '201' });
        return new Promise<Response>((resolve) => {
          resolveFirstUpdate = () => {
            const updated = { ...originalCandidates[0], ...body };
            currentCandidates = [updated, currentCandidates[1]];
            resolve(jsonResponse(updated));
          };
        });
      }
      if (path === '/discovery/listings/202' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        patchCalls.push({ body, id: '202' });
        const updated = { ...originalCandidates[1], ...body };
        currentCandidates = [currentCandidates[0], updated];
        return jsonResponse(updated);
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ListingCandidatesPage />);

    expect(await screen.findByText('Card Sleeves')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Batch confirmation' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Card Sleeves' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Miniature Paint' }));
    await user.click(screen.getByRole('button', { name: 'Mark selected not boardgames' }));

    await waitFor(() => expect(patchCalls.map((call) => call.id)).toEqual(['201']));
    expect(screen.getByText('Confirming 1 / 2')).toBeInTheDocument();

    resolveFirstUpdate?.();

    await waitFor(() => expect(patchCalls.map((call) => call.id)).toEqual(['201', '202']));
    expect(patchCalls.map((call) => call.body)).toEqual([
      expect.objectContaining({ is_boardgame: false, is_boardgame_confirmed: true }),
      expect.objectContaining({ is_boardgame: false, is_boardgame_confirmed: true })
    ]);
    for (const call of patchCalls) expect(call.body).not.toHaveProperty('affiliate_link');
    expect(await screen.findByText('Confirmed 2 store items as not boardgames.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select Card Sleeves' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Miniature Paint' })).not.toBeChecked();
  });

  it('marks unconfirmed store items as not boardgame from table actions', async () => {
    const user = userEvent.setup();
    const originalCandidate = {
      affiliate_link: 'https://meli.la/stale',
      availability: 'available',
      id: '3365',
      image_url: 'https://store.mx/kitchen-rush.jpg',
      is_boardgame: false,
      is_boardgame_confirmed: false,
      price: '899.00',
      source_url: 'https://store.mx/products/kitchen-rush',
      listing_status: 'PENDING',
      store_id: 42,
      title: 'Kitchen Rush'
    };
    let currentCandidate = originalCandidate;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings' && !init?.method) {
        return jsonResponse([currentCandidate], 200, { page: 0, page_size: 100, total: 1 });
      }
      if (pathOf(url) === '/discovery/listings/3365' && init?.method === 'PATCH') {
        currentCandidate = {
          ...currentCandidate,
          ...JSON.parse(String(init.body))
        };
        return jsonResponse({
          ...currentCandidate
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ListingCandidatesPage />);

    expect(await screen.findByText('Kitchen Rush')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mark as not boardgame' }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => JSON.parse(String(init?.body ?? '{}')).is_boardgame === false)).toBe(true)
    );
    const notBoardgamePatchCalls = fetchMock.mock.calls.filter(
      ([url, init]) => pathOf(String(url)) === '/discovery/listings/3365' && init?.method === 'PATCH'
    );
    const payload = JSON.parse(String(notBoardgamePatchCalls.at(-1)?.[1]?.body));
    expect(payload).not.toHaveProperty('affiliate_link');
    expect(payload).toMatchObject({
      is_boardgame: false,
      is_boardgame_confirmed: true
    });
    expect(await screen.findByText('Store item marked as not boardgame.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark as boardgame' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Mark as not boardgame' })).not.toBeDisabled();
  });

  it('refreshes store items with active filters after boardgame table actions', async () => {
    const user = userEvent.setup();
    const originalCandidate = {
      availability: 'available',
      id: '3365',
      image_url: 'https://store.mx/kitchen-rush.jpg',
      is_boardgame: false,
      is_boardgame_confirmed: false,
      price: '899.00',
      source_url: 'https://store.mx/products/kitchen-rush',
      listing_status: 'PENDING',
      store_id: 42,
      title: 'Kitchen Rush'
    };
    const refreshedCandidate = {
      ...originalCandidate,
      is_boardgame: true,
      is_boardgame_confirmed: true,
      item_id: 77,
      match_source: 'LOCAL',
      listing_status: 'PENDING',
      title: 'Kitchen Rush Refreshed'
    };
    const listingRequests: string[] = [];
    let matchCompleted = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings' && !init?.method) {
        listingRequests.push(url);
        return jsonResponse([matchCompleted ? refreshedCandidate : originalCandidate], 200, {
          page: 0,
          page_size: 100,
          total: 1
        });
      }
      if (pathOf(url) === '/discovery/listings/3365/confirm-boardgame' && init?.method === 'POST') {
        matchCompleted = true;
        return jsonResponse(refreshedCandidate);
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ListingCandidatesPage />);

    expect(await screen.findByText('Kitchen Rush')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Filter Title'), 'kitchen');
    await waitFor(() => expect(listingRequests.at(-1)).toContain('filter_title=kitchen'));

    await user.click(screen.getByRole('button', { name: 'Mark as boardgame' }));

    expect(await screen.findByText('Kitchen Rush Refreshed')).toBeInTheDocument();
    expect(listingRequests.at(-1)).toContain('filter_title=kitchen');
    expect(listingRequests.at(-1)).toContain('sort=last_updated');
    expect(listingRequests.at(-1)).toContain('sort_direction=desc');
  }, 60000);

  it('opens a form view with all item candidate fields on row double click', async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              availability: 'available',
              availability_source: 'woocommerce_stock',
              category_confidence: '0.96',
              classification_reasons: ['product detail has boardgame player count'],
              currency: 'MXN',
              description: 'A cooperative real-time kitchen game.',
              id: '3365',
              image_url: 'https://store.mx/kitchen-rush.jpg',
              is_boardgame: true,
              is_boardgame_confirmed: true,
              item_id: 77,
              item_type: 'base_game',
              language: 'en',
              language_evidence: 'Highlights: English',
              language_source: 'product_highlights',
              last_seen_at: '2026-05-29T09:53:38.466Z',
              last_updated: '2026-05-29T09:53:38.466Z',
              match_payload: { source: 'local' },
              match_reasons: ['exact title match'],
              match_score: '0.9400',
              match_source: 'LOCAL',
              matched_at: '2026-05-29T09:53:38.466Z',
              matched_bgg_id: 223953,
              matched_name: 'Kitchen Rush',
              max_minutes: 45,
              max_players: 4,
              min_age: 8,
              min_minutes: 30,
              min_players: 2,
              price: '899.00',
              price_source: 'woocommerce_product_price',
              processed_at: '2026-05-29T09:53:38.466Z',
              processing_error: '',
              publisher: 'Artipia Games',
              raw_payload: { sku: 'KR-EN' },
              raw_price: '$899.00',
              source_listing_url: 'https://store.mx/collections/boardgames',
              source_url: 'https://store.mx/products/kitchen-rush',
              listing_status: 'LISTED',
              store_active: false,
              store_id: 42,
              store_sku: 'KR-EN',
              identity_sku: 'KR-EN',
              title: 'Kitchen Rush'
            }
          ],
          meta: { page: 0, page_size: 100, total: 1 }
        }),
        {
          headers: { 'Content-Type': 'application/json' },
          status: 200
        }
      )
    );

    render(<ListingCandidatesPage />);

    const titleCells = await screen.findAllByText('Kitchen Rush');
    await user.dblClick(titleCells[0]);

    expect(screen.getByRole('heading', { name: 'Store Item Details' })).toBeInTheDocument();
    expect(screen.getByText('Item visibility: Hidden')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Item visibility' })).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('3365')).toBeInTheDocument();
    expect(screen.getByDisplayValue('https://store.mx/products/kitchen-rush')).toBeInTheDocument();
    expect(screen.getByDisplayValue('https://store.mx/collections/boardgames')).toBeInTheDocument();
    expect(screen.getByDisplayValue('https://store.mx/kitchen-rush.jpg')).toBeInTheDocument();
    expect(screen.getByDisplayValue('A cooperative real-time kitchen game.')).toBeInTheDocument();
    expect(screen.getByLabelText('Store SKU')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Source URL')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Affiliate Link')).not.toHaveAttribute('readonly');
    expect(screen.queryByRole('link', { name: 'Open affiliate link' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Identity SKU')).toHaveValue('KR-EN');
    expect(screen.getByLabelText('Identity SKU')).toHaveAttribute('readonly');
    expect(screen.queryByLabelText('Match Item ID')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Candidate Category')).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Is Boardgame' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Is Boardgame Confirmed' })).toBeChecked();
    expect(screen.getByDisplayValue('["product detail has boardgame player count"]')).toBeInTheDocument();
    expect(screen.getByDisplayValue('{"sku":"KR-EN"}')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Kitchen Rush candidate image' })).toHaveAttribute(
      'src',
      'https://store.mx/kitchen-rush.jpg'
    );
    expect(screen.getByRole('link', { name: 'Open product page' })).toHaveAttribute(
      'href',
      'https://store.mx/products/kitchen-rush'
    );

    await user.click(screen.getByRole('button', { name: 'Back to Store Items' }));

    expect(screen.getByRole('table', { name: 'Store items' })).toBeInTheDocument();
  }, 15_000);

  it.each([
    {
      actionLabel: 'Change linked item',
      currentItemId: 77,
      scenario: 'changes the existing linked item'
    },
    {
      actionLabel: 'Link item',
      currentItemId: null,
      scenario: 'links an item when none is assigned'
    }
  ])('$scenario from the store item details', async ({ actionLabel, currentItemId }) => {
    const user = userEvent.setup();
    const originalCandidate = {
      id: '3365',
      item_id: currentItemId,
      listing_status: 'LISTED',
      source_url: 'https://store.mx/products/kitchen-rush-bundle',
      title: 'Kitchen Rush Bundle'
    };
    const currentItem = {
      canonical_name: 'Kitchen Rush',
      canonical_name_es: '',
      id: 77,
      image_url: 'https://catalog.mx/kitchen-rush.jpg'
    };
    const replacementItem = {
      canonical_name: 'Kitchen Rush: Restaurant Upgrade',
      canonical_name_es: 'Kitchen Rush: Mejora del Restaurante',
      id: 99,
      image_url: '',
      image_url_es: 'https://catalog.mx/kitchen-rush-restaurant-upgrade-es.jpg'
    };
    const linkedCandidate = { ...originalCandidate, item_id: 99, match_source: 'MANUAL' };
    let associated = false;

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse([associated ? linkedCandidate : originalCandidate], 200, {
          page: 0,
          page_size: 100,
          total: 1
        });
      }
      if (path === '/discovery/listings/3365/additional-items' && !init?.method) {
        return jsonResponse([]);
      }
      if (path === '/items/77' && !init?.method) {
        return jsonResponse(currentItem);
      }
      if (path === '/items/99' && !init?.method) {
        return jsonResponse(replacementItem);
      }
      if (path === '/items' && !init?.method) {
        return jsonResponse([currentItem, replacementItem], 200, { page: 0, page_size: 20, total: 2 });
      }
      if (path === '/discovery/listings/3365/associate-item' && init?.method === 'POST') {
        associated = true;
        return jsonResponse(linkedCandidate);
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ListingCandidatesPage />);

    await user.dblClick(await screen.findByText('Kitchen Rush Bundle'));
    if (currentItemId) {
      expect(await screen.findByText('Kitchen Rush')).toBeInTheDocument();
    } else {
      expect(screen.getByText('No primary catalog item is linked.')).toBeInTheDocument();
    }

    await user.click(screen.getByRole('button', { name: actionLabel }));
    const dialog = await screen.findByRole('dialog', { name: 'Link Catalog Item' });
    expect(within(dialog).getByRole('textbox', { name: 'Search catalog items' })).toHaveValue('Kitchen Rush Bundle');
    expect(
      await within(dialog).findByRole('button', { name: 'Associate with Kitchen Rush: Mejora del Restaurante' })
    ).toBeInTheDocument();
    const itemSearchRequest = fetchMock.mock.calls
      .map(([input]) => new URL(String(input)))
      .find((url) => url.pathname === '/items');
    expect(itemSearchRequest?.searchParams.get('page_size')).toBe('50');
    if (currentItemId) {
      expect(within(dialog).queryByRole('button', { name: 'Associate with Kitchen Rush' })).not.toBeInTheDocument();
    }

    await user.click(
      within(dialog).getByRole('button', { name: 'Associate with Kitchen Rush: Mejora del Restaurante' })
    );

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Link Catalog Item' })).not.toBeInTheDocument());
    expect(await screen.findByText('Kitchen Rush: Mejora del Restaurante')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Kitchen Rush: Mejora del Restaurante cover' })).toHaveAttribute(
      'src',
      'https://catalog.mx/kitchen-rush-restaurant-upgrade-es.jpg'
    );
    expect(screen.getByLabelText('Item ID')).toHaveValue('99');
    expect(screen.getByText('Store item associated with Kitchen Rush: Mejora del Restaurante.')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:4001/discovery/listings/3365/associate-item', {
      body: JSON.stringify({ item_id: '99' }),
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  });

  it('copies the store item cover to the selected linked-item image field', async () => {
    const user = userEvent.setup();
    const candidate = {
      id: '3365',
      image_url: 'https://store.mx/kitchen-rush.jpg',
      item_id: 77,
      listing_status: 'LISTED',
      source_url: 'https://store.mx/products/kitchen-rush',
      title: 'Kitchen Rush'
    };
    const linkedItem = {
      canonical_name: 'Kitchen Rush',
      canonical_name_es: '',
      id: 77,
      image_url: 'https://catalog.mx/kitchen-rush.jpg',
      image_url_es: ''
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse([candidate], 200, { page: 0, page_size: 100, total: 1 });
      }
      if (path === '/discovery/listings/3365/additional-items' && !init?.method) {
        return jsonResponse([]);
      }
      if (path === '/items/77' && !init?.method) {
        return jsonResponse(linkedItem);
      }
      if (path === '/discovery/listings/3365/copy-cover-to-item' && init?.method === 'POST') {
        return jsonResponse({
          ...linkedItem,
          image_url_es: candidate.image_url
        });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ListingCandidatesPage />);

    await user.dblClick(await screen.findByText('Kitchen Rush'));
    expect(await screen.findByRole('button', { name: 'Copy cover to item' })).toBeEnabled();

    await user.click(screen.getByRole('combobox', { name: 'Copy cover as' }));
    await user.click(screen.getByRole('option', { name: 'Spanish image' }));
    await user.click(screen.getByRole('button', { name: 'Copy cover to item' }));

    expect(
      await screen.findByText("Store item cover copied to the linked item's Spanish image.")
    ).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Kitchen Rush cover' })).toHaveAttribute(
      'src',
      'https://store.mx/kitchen-rush.jpg'
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4001/discovery/listings/3365/copy-cover-to-item',
      {
        body: JSON.stringify({ target_field: 'image_url_es' }),
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        method: 'POST'
      }
    );
  });

  it('adds and removes additional catalog items from the store item details', async () => {
    const user = userEvent.setup();
    const candidate = {
      id: '3365',
      item_id: 77,
      listing_status: 'LISTED',
      source_url: 'https://store.mx/products/kitchen-rush-bundle',
      title: 'Kitchen Rush Bundle'
    };
    const primaryItem = {
      canonical_name: 'Kitchen Rush',
      canonical_name_es: '',
      id: 77,
      image_url: 'https://catalog.mx/kitchen-rush.jpg'
    };
    const existingAdditionalItem = {
      canonical_name: 'Kitchen Rush: Piece of Cake',
      canonical_name_es: '',
      id: 88,
      image_url: 'https://catalog.mx/kitchen-rush-piece-of-cake.jpg',
      item_type: 'expansion'
    };
    const newAdditionalItem = {
      canonical_name: 'Kitchen Rush: Restaurant Upgrade',
      canonical_name_es: '',
      id: 99,
      image_url: '',
      image_url_es: 'https://catalog.mx/kitchen-rush-restaurant-upgrade-es.jpg',
      item_type: 'expansion'
    };
    let additionalItems = [existingAdditionalItem];

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse([candidate], 200, { page: 0, page_size: 100, total: 1 });
      }
      if (path === '/discovery/listings/3365/additional-items' && !init?.method) {
        return jsonResponse(additionalItems);
      }
      if (path === '/items/77' && !init?.method) {
        return jsonResponse(primaryItem);
      }
      if (path === '/items' && !init?.method) {
        return jsonResponse(
          [
            { canonical_name: 'Kitchen Rush', id: 77 },
            existingAdditionalItem,
            newAdditionalItem
          ],
          200,
          { page: 0, page_size: 20, total: 3 }
        );
      }
      if (path === '/discovery/listings/3365/additional-items' && init?.method === 'POST') {
        additionalItems = [...additionalItems, newAdditionalItem];
        return jsonResponse(newAdditionalItem, 201);
      }
      if (path === '/discovery/listings/3365/additional-items/88' && init?.method === 'DELETE') {
        additionalItems = additionalItems.filter((item) => item.id !== 88);
        return jsonResponse({ item_id: 88, store_item_id: 3365 });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ListingCandidatesPage />);

    await user.dblClick(await screen.findByText('Kitchen Rush Bundle'));
    expect(await screen.findByText('Kitchen Rush')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Kitchen Rush cover' })).toHaveAttribute(
      'src',
      'https://catalog.mx/kitchen-rush.jpg'
    );
    expect(await screen.findByText('Kitchen Rush: Piece of Cake')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Kitchen Rush: Piece of Cake cover' })).toHaveAttribute(
      'src',
      'https://catalog.mx/kitchen-rush-piece-of-cake.jpg'
    );

    await user.click(screen.getByRole('button', { name: 'Add additional item' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add Additional Item' });
    expect(within(dialog).getByRole('textbox', { name: 'Search catalog items' })).toHaveValue('Kitchen Rush Bundle');
    expect(await within(dialog).findByRole('button', { name: 'Add Kitchen Rush: Restaurant Upgrade' })).toBeInTheDocument();
    const itemSearchRequest = fetchMock.mock.calls
      .map(([input]) => new URL(String(input)))
      .find((url) => url.pathname === '/items');
    expect(itemSearchRequest?.searchParams.get('page_size')).toBe('50');
    expect(within(dialog).queryByRole('button', { name: 'Add Kitchen Rush' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Add Kitchen Rush: Piece of Cake' })).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Add Kitchen Rush: Restaurant Upgrade' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add Additional Item' })).not.toBeInTheDocument());
    expect(await screen.findByText('Kitchen Rush: Restaurant Upgrade')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Kitchen Rush: Restaurant Upgrade cover' })).toHaveAttribute(
      'src',
      'https://catalog.mx/kitchen-rush-restaurant-upgrade-es.jpg'
    );

    await user.click(screen.getByRole('button', { name: 'Remove Kitchen Rush: Piece of Cake' }));
    await waitFor(() => expect(screen.queryByText('Kitchen Rush: Piece of Cake')).not.toBeInTheDocument());

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:4001/discovery/listings/3365/additional-items', {
      body: JSON.stringify({ item_id: '99' }),
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4001/discovery/listings/3365/additional-items/88',
      {
        credentials: 'include',
        method: 'DELETE'
      }
    );
  });

  it('offers Flatten cover as the store item cover action', async () => {
    const user = userEvent.setup();
    const originalCandidate = {
      availability: 'available',
      id: '3365',
      image_url: 'https://store.mx/kitchen-rush.jpg',
      is_boardgame: true,
      is_boardgame_confirmed: true,
      item_id: 77,
      listing_status: 'LISTED',
      source_url: 'https://store.mx/products/kitchen-rush',
      store_id: 42,
      title: 'Kitchen Rush'
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings' && !init?.method) {
        return jsonResponse([originalCandidate], 200, { page: 0, page_size: 100, total: 1 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ListingCandidatesPage />);

    const titleCells = await screen.findAllByText('Kitchen Rush');
    await user.dblClick(titleCells[0]);
    expect(screen.getByRole('button', { name: 'Flatten cover for Kitchen Rush' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Start cover workflow/ })).not.toBeInTheDocument();
  });

  it('edits and saves store items from the form view', async () => {
    const user = userEvent.setup();
    const originalCandidate = {
      availability: 'available',
      availability_source: 'woocommerce_stock',
      category_confidence: '0.96',
      classification_reasons: ['product detail has boardgame player count'],
      currency: 'MXN',
      description: 'A cooperative real-time kitchen game.',
      id: '3365',
      image_url: 'https://store.mx/kitchen-rush.jpg',
      is_boardgame: true,
      is_boardgame_confirmed: false,
      item_id: 55,
      item_type: 'base_game',
      language: 'en',
      language_evidence: 'Highlights: English',
      language_source: 'product_highlights',
      last_seen_at: '2026-05-29T09:53:38.466Z',
      last_updated: '2026-05-29T09:53:38.466Z',
      match_payload: {},
      match_reasons: [],
      match_score: null,
      match_source: '',
      matched_at: null,
      matched_bgg_id: null,
      matched_name: '',
      max_minutes: 45,
      max_players: 4,
      min_age: 8,
      min_minutes: 30,
      min_players: 2,
      original_title: 'Kitchen Rush Original',
      price: '899.00',
      price_source: 'woocommerce_product_price',
      processed_at: null,
      processing_error: '',
      publisher: 'Artipia Games',
      raw_payload: { sku: 'KR-EN' },
      raw_price: '$899.00',
      source_listing_url: 'https://store.mx/collections/boardgames',
      source_url: 'https://store.mx/products/kitchen-rush',
      listing_status: 'PENDING',
      store_id: 42,
      store_sku: 'KR-EN',
      title: 'Kitchen Rush'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings' && !init?.method) {
        return jsonResponse([originalCandidate], 200, { page: 0, page_size: 100, total: 1 });
      }
      if (pathOf(url) === '/discovery/listings/3365' && init?.method === 'PATCH') {
        return jsonResponse({
          ...originalCandidate,
          affiliate_link: JSON.parse(String(init.body)).affiliate_link,
          description: 'Updated description',
          listing_status: 'UNLISTED',
          title: 'Kitchen Rush Updated'
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    render(<ListingCandidatesPage />);

    const titleCells = await screen.findAllByText('Kitchen Rush');
    await user.dblClick(titleCells[0]);
    expect(screen.getByDisplayValue('Kitchen Rush Original')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Affiliate Link'), { target: { value: 'javascript:alert(1)' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Store Item' }));
    expect(screen.getByText(/Enter a valid HTTP or HTTPS URL/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
    const affiliate = 'https://Meli.la/a%2Fb?track=1+2&track=3#hash';
    fireEvent.change(screen.getByLabelText('Affiliate Link'), { target: { value: '  ' + affiliate + '  ' } });
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Kitchen Rush Updated' } });
    fireEvent.change(screen.getByLabelText('Listing Status'), { target: { value: 'UNLISTED' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Updated description' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Store Item' }));

    expect(await screen.findByText('Store item saved.')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Kitchen Rush Updated')).toBeInTheDocument();
    expect(screen.getByDisplayValue('UNLISTED')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open affiliate link' })).toHaveAttribute('href', affiliate);
    expect(screen.getByRole('link', { name: 'Open product page' })).toHaveAttribute('href', originalCandidate.source_url);

    const patchCall = fetchMock.mock.calls.find(
      ([url, init]) => pathOf(String(url)) === '/discovery/listings/3365' && init?.method === 'PATCH'
    );
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      affiliate_link: affiliate,
      source_url: originalCandidate.source_url,
      description: 'Updated description',
      listing_status: 'UNLISTED',
      original_title: 'Kitchen Rush Original',
      title: 'Kitchen Rush Updated'
    });

    await user.click(screen.getByRole('button', { name: 'Back to Store Items' }));

    expect(await screen.findByText('Kitchen Rush Updated')).toBeInTheDocument();
  }, 60000);

  it('omits an unchanged affiliate link when saving an unrelated edit', async () => {
    const candidate = {
      id: '3365', title: 'Kitchen Rush', source_url: 'https://store.mx/item', affiliate_link: 'https://meli.la/stale'
    };
    const requests: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings/3365/additional-items') return jsonResponse([]);
      if (path === '/discovery/listings/3365' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        requests.push(body);
        return jsonResponse({ ...candidate, ...body, affiliate_link: 'https://meli.la/current' });
      }
      if (path === '/discovery/listings/3365') return jsonResponse(candidate);
      throw new Error('Unexpected request: ' + path);
    });
    render(<ListingCandidatesPage detailMode="review" selectedCandidateId="3365" />);
    expect(await screen.findByLabelText('Affiliate Link')).toHaveValue(candidate.affiliate_link);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'New title' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Store Item' }));
    expect(await screen.findByLabelText('Title')).toHaveValue('New title');
    await waitFor(() => expect(screen.getByLabelText('Affiliate Link')).toHaveValue('https://meli.la/current'));
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty('affiliate_link');
    expect(requests[0]).toMatchObject({ title: 'New title', source_url: candidate.source_url });
  });

  it('deletes a store item from its details page after confirmation', async () => {
    const user = userEvent.setup();
    const candidate = {
      id: '3365',
      item_id: 77,
      listing_status: 'LISTED',
      source_url: 'https://store.mx/products/kitchen-rush',
      title: 'Kitchen Rush'
    };
    let deleted = false;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse(deleted ? [] : [candidate], 200, {
          page: 0,
          page_size: 100,
          total: deleted ? 0 : 1
        });
      }
      if (path === '/discovery/listings/3365' && init?.method === 'DELETE') {
        deleted = true;
        return jsonResponse(candidate);
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ListingCandidatesPage />);

    await user.dblClick(await screen.findByText('Kitchen Rush'));
    await user.click(screen.getByRole('button', { name: 'Delete Store Item' }));

    const confirmation = screen.getByRole('dialog', { name: 'Delete Store Item' });
    expect(within(confirmation).getByText(/A linked catalog item will not be deleted/)).toBeInTheDocument();
    await user.click(within(confirmation).getByRole('button', { name: 'Delete Store Item' }));

    expect(await screen.findByText('Store item deleted.')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Store items' })).toBeInTheDocument();
    expect(screen.queryByText('Kitchen Rush')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:4001/discovery/listings/3365', {
      credentials: 'include',
      method: 'DELETE'
    });
  });

  it('creates a curated item from the item candidate form', async () => {
    const user = userEvent.setup();
    const originalCandidate = {
      availability: 'available',
      description: 'A cooperative real-time kitchen game.',
      id: '3365',
      image_url: 'https://store.mx/kitchen-rush.jpg',
      item_id: null,
      item_type: 'base_game',
      language: 'en',
      max_players: 4,
      min_players: 2,
      price: '899.00',
      publisher: 'Artipia Games',
      matched_bgg_id: 223953,
      source_url: 'https://store.mx/products/kitchen-rush',
      listing_status: 'PENDING',
      store_id: 42,
      title: 'Kitchen Rush'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings' && !init?.method) {
        return jsonResponse([originalCandidate], 200, { page: 0, page_size: 100, total: 1 });
      }
      if (pathOf(url) === '/discovery/listings/3365/create-item' && init?.method === 'POST') {
        return jsonResponse({
          ...originalCandidate,
          item_id: 77,
          match_source: 'MANUAL',
          listing_status: 'PENDING'
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const onOpenItem = vi.fn();

    render(<ListingCandidatesPage onOpenItem={onOpenItem} />);

    const titleCells = await screen.findAllByText('Kitchen Rush');
    await user.dblClick(titleCells[0]);
    expect(screen.queryByLabelText('BGG ID')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create Item from Candidate' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create Item from Candidate' });
    expect(within(dialog).getByLabelText('Implements')).not.toBeChecked();
    expect(within(dialog).getByLabelText('Override description')).toBeDisabled();
    expect(within(dialog).getByLabelText('Override description')).not.toBeChecked();
    expect(within(dialog).getByLabelText('BGG ID')).toHaveValue('223953');
    fireEvent.click(within(dialog).getByLabelText('Implements'));
    expect(within(dialog).getByLabelText('Override description')).toBeEnabled();
    fireEvent.click(within(dialog).getByLabelText('Override description'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create Item' }));

    expect(await screen.findByText('Item created from candidate.')).toBeInTheDocument();
    expect(onOpenItem).toHaveBeenCalledWith('77');
    expect(screen.getByLabelText('Item ID')).toHaveValue('77');
    expect(screen.getByDisplayValue('PENDING')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Create Item from Candidate' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Create Item from Candidate' })).toBeEnabled();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:4001/discovery/listings/3365/create-item', {
      body: JSON.stringify({ bgg_id: '223953', implements: true, override_description: true }),
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  }, 60000);

  it('creates a curated item from the candidate form with an extension relationship', async () => {
    const user = userEvent.setup();
    const originalCandidate = {
      availability: 'available',
      description: 'An expansion for Kitchen Rush.',
      id: '3366',
      image_url: 'https://store.mx/kitchen-rush-expansion.jpg',
      item_id: null,
      item_type: 'expansion',
      language: 'en',
      matched_bgg_id: '',
      source_url: 'https://store.mx/products/kitchen-rush-expansion',
      listing_status: 'PENDING',
      store_id: 42,
      title: 'Kitchen Rush Expansion'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings' && !init?.method) {
        return jsonResponse([originalCandidate], 200, { page: 0, page_size: 100, total: 1 });
      }
      if (pathOf(url) === '/discovery/listings/3366/create-item' && init?.method === 'POST') {
        return jsonResponse({
          ...originalCandidate,
          item_id: 78,
          match_source: 'MANUAL',
          listing_status: 'PENDING'
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    render(<ListingCandidatesPage />);

    const titleCells = await screen.findAllByText('Kitchen Rush Expansion');
    await user.dblClick(titleCells[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Create Item from Candidate' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create Item from Candidate' });
    expect(within(dialog).getByLabelText('Extends')).not.toBeChecked();

    fireEvent.click(within(dialog).getByLabelText('Extends'));
    await user.type(within(dialog).getByLabelText('Extends Item ID'), '77');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create Item' }));

    expect(await screen.findByText('Item created from candidate.')).toBeInTheDocument();
    expect(screen.getByLabelText('Item ID')).toHaveValue('78');
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:4001/discovery/listings/3366/create-item', {
      body: JSON.stringify({ bgg_id: '', implements: false, extends: true, extends_item_id: '77' }),
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
  }, 60000);

  it('creates a BGG item from the item candidate form and links the candidate', async () => {
    const user = userEvent.setup();
    const originalCandidate = {
      availability: 'available',
      description: 'A coffee shop game.',
      id: '3365',
      image_url: 'https://store.mx/cafe-barista.jpg',
      item_id: 55,
      item_type: 'base_game',
      language: 'es',
      max_players: 4,
      min_players: 2,
      price: '899.00',
      publisher: 'Korea Boardgames',
      matched_bgg_id: 123456,
      source_url: 'https://store.mx/products/cafe-barista',
      listing_status: 'PENDING',
      store_id: 42,
      title: 'Cafe Barista'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings' && !init?.method) {
        return jsonResponse([originalCandidate], 200, { page: 0, page_size: 100, total: 1 });
      }
      if (pathOf(url) === '/discovery/listings/3365/create-item-from-bgg' && init?.method === 'POST') {
        return jsonResponse(
          {
            ...originalCandidate,
            item_id: 77,
            match_source: 'BGG_MANUAL',
            matched_bgg_id: 377061,
            matched_name: 'Coffee Rush',
            listing_status: 'PENDING'
          },
          201
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const onOpenItem = vi.fn();

    render(<ListingCandidatesPage onOpenItem={onOpenItem} />);

    const titleCells = await screen.findAllByText('Cafe Barista');
    await user.dblClick(titleCells[0]);
    expect(screen.getByRole('button', { name: 'Create Item from Candidate' })).toBeEnabled();
    expect(screen.queryByLabelText('BGG ID')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create item from BGG ID' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create Item from BGG' });
    expect(within(dialog).getByLabelText('BGG ID')).toHaveValue('123456');
    fireEvent.change(within(dialog).getByLabelText('BGG ID'), { target: { value: '377061' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create BGG Item' }));

    expect(await screen.findByText('Item created from BGG ID.')).toBeInTheDocument();
    expect(onOpenItem).toHaveBeenCalledWith('77');
    expect(screen.getByLabelText('Item ID')).toHaveValue('77');
    expect(screen.getByLabelText('Matched BGG ID')).toHaveValue('377061');
    expect(screen.getByDisplayValue('PENDING')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Create Item from BGG' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Create Item from Candidate' })).toBeEnabled();

    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => pathOf(String(url)) === '/discovery/listings/3365/create-item-from-bgg' && init?.method === 'POST'
    );
    expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({ bgg_id: '377061' });
  }, 60000);

  it('appends the next page when scrolled near the bottom', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('page=1')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'item-candidate-2', store_id: 43, title: 'Second Page Item' }],
            meta: { page: 1, page_size: 100, total: 101 }
          }),
          { headers: { 'Content-Type': 'application/json' }, status: 200 }
        );
      }

      return new Response(
        JSON.stringify({
          data: [{ id: 'item-candidate-1', store_id: 42, title: 'First Page Item' }],
          meta: { page: 0, page_size: 100, total: 101 }
        }),
        { headers: { 'Content-Type': 'application/json' }, status: 200 }
      );
    });

    render(<ListingCandidatesPage />);

    expect(await screen.findByText('First Page Item')).toBeInTheDocument();

    const scrollArea = screen.getByLabelText('Store items scroll area');
    Object.defineProperty(scrollArea, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(scrollArea, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(scrollArea, 'scrollTop', { configurable: true, value: 620 });

    fireEvent.scroll(scrollArea);

    expect(await screen.findByText('Second Page Item')).toBeInTheDocument();
    expect(screen.getByText('First Page Item')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4001/discovery/listings?page=1&page_size=100&sort=last_updated&sort_direction=desc',
      { credentials: 'include' }
    );
  });

  it('opens the item candidate form directly from a selected candidate id', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (pathOf(url) === '/discovery/listings/920') {
        return jsonResponse({
          id: '920',
          image_url: 'https://store.mx/cafe-barista.jpg',
          source_url: 'https://store.mx/products/cafe-barista',
          listing_status: 'LISTED',
          title: 'Cafe Barista'
        });
      }
      if (pathOf(url) === '/discovery/listings') {
        return jsonResponse([], 200, { page: 0, page_size: 100, total: 0 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { rerender } = render(<ListingCandidatesPage selectedCandidateId="920" />);

    expect(await screen.findByRole('heading', { name: 'Store Item Details' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('Cafe Barista')).toBeInTheDocument();

    rerender(<ListingCandidatesPage />);

    expect(await screen.findByRole('table', { name: 'Store items' })).toBeInTheDocument();
  });

  it('renders and edits the dedicated store item review detail', async () => {
    const user = userEvent.setup();
    const reloadPage = vi.fn();
    let candidate: Record<string, unknown> = {
      affiliate_link: 'https://meli.la/review',
      identity_sku: 'EN-920',
      store_sku: 'EN-920',
      auto_list_result: {
        auto_list_eligible: false,
        checks: {
          cover_language: {
            item_language: 'es',
            pass: true,
            reasoning: 'The store cover is English and the catalog cover is Spanish, which is allowed.',
            store_language: 'en'
          },
          name_match: {
            pass: true,
            reasoning: 'Cafe Barista matches the Spanish catalog name.'
          },
          same_game: {
            pass: true,
            reasoning: 'Both covers show the same Coffee Rush game.'
          }
        },
        evaluated_at: '2026-08-25T20:15:00.000Z',
        image_similarity: {
          diagnostics: {
            candidate_dimensions: { width: 1200, height: 900 },
            candidate_keypoints: 600,
            homography_valid: true,
            inlier_ratio: 0.84,
            inliers: 42,
            median_reprojection_error: 0.8,
            projected_area_ratio: 0.12,
            reference_dimensions: { width: 400, height: 500 },
            reference_grid_coverage: 0.75,
            reference_hull_coverage: 0.44,
            reference_keypoints: 200,
            tentative_matches: 50
          },
          matched_region: null,
          method: 'sift_homography_v1',
          pass: false,
          reasoning: 'Image similarity score 84.25 is below the required threshold 98.',
          score: 84.25,
          status: 'COMPLETED',
          threshold: 98
        },
        model: 'gpt-6.1-terra',
        reasoning: 'All three checks passed.',
        status: 'COMPLETED',
        verdict: 'PASS',
        version: 2
      },
      description: 'Run a coffee shop before the customers lose patience.',
      id: '920',
      image_url: 'https://store.mx/cafe-barista.jpg',
      item_id: 77,
      listing_status: 'PENDING',
      original_title: 'Coffee Rush',
      publisher: 'Korea Boardgames',
      source_url: 'https://store.mx/products/cafe-barista',
      store_active: true,
      title: 'Cafe Barista'
    };
    let item: Record<string, unknown> = {
      bgg_id: 377061,
      bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush',
      canonical_name: 'Coffee Rush',
      canonical_name_es: 'Cafe Barista',
      description: 'Complete customer orders in a busy coffee shop.',
      description_es: 'Completa pedidos en una cafeteria.',
      id: 77,
      image_url: 'https://images.example/coffee-rush.jpg',
      image_url_es: 'https://images.example/cafe-barista.jpg',
      item_type: 'base_game',
      normalized_name: 'coffee rush',
      normalized_name_es: 'cafe barista',
      status: 'active',
      year_published: 2023
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings/920' && init?.method === 'PATCH') {
        candidate = { ...candidate, ...JSON.parse(String(init.body)) };
        return jsonResponse(candidate);
      }
      if (path === '/discovery/listings/920/listing-status' && init?.method === 'PATCH') {
        candidate = { ...candidate, listing_status: JSON.parse(String(init.body)).listing_status };
        return jsonResponse(candidate);
      }
      if (path === '/discovery/listings/920' && !init?.method) {
        return jsonResponse(candidate);
      }
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse([], 200, { page: 0, page_size: 100, total: 0 });
      }
      if (path === '/discovery/listings/920/additional-items' && !init?.method) {
        return jsonResponse([]);
      }
      if (path === '/items/77' && init?.method === 'PATCH') {
        item = { ...item, ...JSON.parse(String(init.body)) };
        return jsonResponse(item);
      }
      if (path === '/items/77' && !init?.method) {
        return jsonResponse(item);
      }
      if (path === '/admin/image-similarity' && init?.method === 'POST') {
        return jsonResponse({
          score: 84.25,
          method: 'sift_homography_v1',
          matched_region: null,
          diagnostics: {
            reference_dimensions: { width: 400, height: 500 },
            candidate_dimensions: { width: 1200, height: 900 },
            reference_keypoints: 200,
            candidate_keypoints: 600,
            tentative_matches: 50,
            inliers: 42,
            inlier_ratio: 0.84,
            reference_hull_coverage: 0.44,
            reference_grid_coverage: 0.75,
            median_reprojection_error: 0.8,
            projected_area_ratio: 0.12,
            homography_valid: true
          }
        });
      }
      if (path === '/items/77/relationships') {
        return jsonResponse([]);
      }
      if (path === '/items/77/store-items') {
        return jsonResponse([candidate]);
      }
      if (path === '/items/77/taxonomy') {
        return jsonResponse({
          categories: [{ id: 5, value: 'Strategy', value_es: 'Estrategia' }],
          families: [{ id: 9, value: 'Food and Drink', value_es: 'Comida y bebida' }],
          mechanics: [{ id: 7, value: 'Worker Placement', value_es: 'Colocacion de trabajadores' }]
        });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ListingCandidatesPage detailMode="review" reloadPage={reloadPage} selectedCandidateId="920" />);

    expect(await screen.findByRole('heading', { name: 'Store Item Review Details' })).toBeInTheDocument();
    const storeItemSection = screen.getByRole('heading', { name: 'Store Item Review Details' }).closest('section');
    expect(storeItemSection).not.toBeNull();
    expect(within(storeItemSection!).getByText('Item visibility: Visible')).toBeInTheDocument();
    expect(within(storeItemSection!).getByLabelText('Identity SKU')).toHaveValue('EN-920');
    expect(within(storeItemSection!).getByLabelText('Affiliate Link')).toHaveValue('https://meli.la/review');
    expect(within(storeItemSection!).getByRole('link', { name: 'Open affiliate link' })).toHaveAttribute('href', 'https://meli.la/review');
    expect(within(storeItemSection!).getByLabelText('Title')).toHaveValue('Cafe Barista');
    expect(within(storeItemSection!).getByLabelText('Description')).toHaveValue(
      'Run a coffee shop before the customers lose patience.'
    );
    expect(within(storeItemSection!).queryByLabelText('Publisher')).not.toBeInTheDocument();
    const aiApprovalResult = within(storeItemSection!).getByRole('heading', { name: 'AI Approval Result' }).closest('section');
    expect(aiApprovalResult).not.toBeNull();
    expect(within(aiApprovalResult!).getByText('PASS', { selector: '.MuiChip-labelMedium' })).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByText('All three checks passed.')).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByRole('heading', { name: 'Same game' })).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByText('Both covers show the same Coffee Rush game.')).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByRole('heading', { name: 'Cover language' })).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByText('Store cover: en · Item cover: es')).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByRole('heading', { name: 'Name match' })).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByText('Cafe Barista matches the Spanish catalog name.')).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByRole('heading', { name: 'Image similarity' })).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByText('Image similarity score 84.25 is below the required threshold 98.')).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByText('Score used: 84.25 / 100 · Required: ≥ 98.00')).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByText('Historical decision: not auto-listed under the policy requiring a generated Spanish translation, AI PASS, and image similarity ≥ 98.00.')).toBeInTheDocument();
    expect(within(aiApprovalResult!).getByText(/Historical policy \(version 2\)/)).toBeInTheDocument();
    expect(within(aiApprovalResult!).queryByText(/Observation only/)).not.toBeInTheDocument();
    const coverComparison = within(storeItemSection!).getByRole('group', {
      name: 'Store item and linked item cover comparison'
    });
    const storeItemCover = within(coverComparison).getByRole('img', { name: 'Cafe Barista store item cover' });
    expect(storeItemCover).toHaveAttribute('src', 'https://store.mx/cafe-barista.jpg');
    expect(storeItemCover).toHaveStyle({ aspectRatio: '1 / 1' });
    expect(storeItemCover).toHaveStyle({
      backgroundImage: 'linear-gradient(135deg, #aeb7c2 0%, #d7dce1 52%, #9fa9b5 100%)'
    });
    const linkedItemCover = await within(coverComparison).findByRole('img', {
      name: 'Coffee Rush (Cafe Barista) item cover'
    });
    expect(linkedItemCover).toHaveAttribute('src', 'https://images.example/cafe-barista.jpg');
    expect(linkedItemCover).toHaveStyle({ aspectRatio: '1 / 1' });
    expect(within(coverComparison).getByLabelText('Store item name')).toHaveTextContent('Cafe Barista');
    expect(within(coverComparison).getByLabelText('Item name')).toHaveTextContent('Coffee Rush (Cafe Barista)');
    const similarityStatus = within(coverComparison).getByRole('status', { name: 'Image similarity' });
    expect(similarityStatus).toHaveTextContent('Image similarity: Not calculated');
    expect(within(coverComparison).getByRole('status', { name: 'Hash similarity' })).toHaveTextContent('Hash similarity: Not calculated');
    expect(fetchMock.mock.calls.filter(([input]) => pathOf(String(input)) === '/admin/image-similarity')).toHaveLength(0);
    await user.click(within(coverComparison).getByRole('button', { name: 'Calculate similarities' }));
    await waitFor(() => expect(similarityStatus).toHaveTextContent('Image similarity: 84.25 / 100'));
    expect(similarityStatus).toHaveTextContent('Compared with Spanish item image · 42 geometric inliers');
    expect(within(coverComparison).getByRole('status', { name: 'Hash similarity' })).toHaveTextContent('Hash similarity: Unavailable');
    expect(fetchMock.mock.calls.filter(([input]) => pathOf(String(input)) === '/admin/image-similarity')).toHaveLength(1);
    const similarityRequest = fetchMock.mock.calls.find(
      ([requestInput, requestInit]) =>
        pathOf(String(requestInput)) === '/admin/image-similarity' && requestInit?.method === 'POST'
    );
    expect(JSON.parse(String(similarityRequest?.[1]?.body))).toEqual({
      reference_image_url: 'https://images.example/cafe-barista.jpg',
      candidate_image_url: 'https://store.mx/cafe-barista.jpg',
      include_hash_similarity: true
    });
    const translationStatus = within(coverComparison).getByRole('status', { name: 'Translation generated' });
    expect(translationStatus).toHaveTextContent('Translation generated');
    expect(within(translationStatus).getByTestId('CheckCircleIcon')).toBeInTheDocument();
    expect(within(coverComparison).queryByRole('button', { name: 'Generate translation' })).not.toBeInTheDocument();
    expect(within(storeItemSection!).getByRole('link', { name: 'Open product page' })).toHaveAttribute(
      'href',
      'https://store.mx/products/cafe-barista'
    );
    expect(within(storeItemSection!).getByText('Linked item')).toBeInTheDocument();
    expect(within(storeItemSection!).getByText('Additional items')).toBeInTheDocument();
    expect(within(storeItemSection!).getByRole('button', { name: 'Approve listing' })).toBeEnabled();
    expect(within(storeItemSection!).getByRole('button', { name: 'Reject listing' })).toBeEnabled();
    await user.click(within(storeItemSection!).getByRole('button', { name: 'Flatten cover for Cafe Barista' }));
    const flattenDialog = await screen.findByRole('dialog', { name: 'Flatten cover: Cafe Barista' });
    expect(within(flattenDialog).getByLabelText('Store item cover', { selector: 'input' })).toBeInTheDocument();
    expect(within(flattenDialog).getByLabelText('Item image', { selector: 'input' })).toBeInTheDocument();
    expect(within(flattenDialog).getByLabelText('Item Spanish image', { selector: 'input' })).toBeInTheDocument();
    await user.click(within(flattenDialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Flatten cover: Cafe Barista' })).not.toBeInTheDocument());

    expect(await screen.findByRole('heading', { name: 'Linked Item Details' })).toBeInTheDocument();
    const linkedItemSection = screen.getByRole('heading', { name: 'Linked Item Details' }).closest('section');
    expect(linkedItemSection).not.toBeNull();
    for (const label of [
      'Canonical Name',
      'Normalized Name',
      'Canonical Name ES',
      'Normalized Name ES',
      'BGG ID',
      'Description',
      'Description ES',
      'Image URL',
      'Image URL ES'
    ]) {
      expect(within(linkedItemSection!).getByLabelText(label)).toBeInTheDocument();
    }
    expect(within(linkedItemSection!).queryByLabelText('Item Type')).not.toBeInTheDocument();
    expect(within(linkedItemSection!).getByRole('img', { name: 'Coffee Rush item image' })).toHaveAttribute(
      'src',
      'https://images.example/coffee-rush.jpg'
    );
    expect(within(linkedItemSection!).getByRole('img', { name: 'Coffee Rush Spanish item image' })).toHaveAttribute(
      'src',
      'https://images.example/cafe-barista.jpg'
    );
    expect(within(linkedItemSection!).getByRole('link', { name: 'Open BGG page' })).toHaveAttribute(
      'href',
      'https://boardgamegeek.com/boardgame/377061/coffee-rush'
    );
    expect(
      within(linkedItemSection!).getByRole('button', { name: 'Generate Spanish item description' })
    ).toBeEnabled();
    expect(screen.getByRole('heading', { name: 'Taxonomy' })).toBeInTheDocument();
    expect(screen.getByText('Estrategia')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Item Relationships' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Linked Store Items' })).toBeInTheDocument();

    fireEvent.change(within(storeItemSection!).getByLabelText('Title'), { target: { value: 'Cafe Barista Deluxe' } });
    fireEvent.change(within(storeItemSection!).getByLabelText('Affiliate Link'), { target: { value: '   ' } });
    await user.click(within(storeItemSection!).getByRole('button', { name: 'Save Store Item' }));
    await waitFor(() => {
      const request = fetchMock.mock.calls.find(
        ([requestInput, requestInit]) =>
          pathOf(String(requestInput)) === '/discovery/listings/920' && requestInit?.method === 'PATCH'
      );
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.title).toBe('Cafe Barista Deluxe');
      expect(body.affiliate_link).toBeNull();
      expect(body.source_url).toBe('https://store.mx/products/cafe-barista');
      expect(body.store_sku).toBe('EN-920');
      expect(body.publisher).toBe('Korea Boardgames');
      expect(body.listing_status).toBe('PENDING');
      expect(body).not.toHaveProperty('store_active');
    });

    fireEvent.change(within(linkedItemSection!).getByLabelText('Canonical Name ES'), {
      target: { value: 'Cafe Barista Edicion Deluxe' }
    });
    await user.click(within(linkedItemSection!).getByRole('button', { name: 'Save Item' }));
    await waitFor(() => {
      const request = fetchMock.mock.calls.find(
        ([requestInput, requestInit]) => pathOf(String(requestInput)) === '/items/77' && requestInit?.method === 'PATCH'
      );
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.canonical_name_es).toBe('Cafe Barista Edicion Deluxe');
      expect(body.item_type).toBe('base_game');
      expect(body.year_published).toBe('2023');
    });
    expect(reloadPage).toHaveBeenCalledTimes(1);

    await user.click(within(storeItemSection!).getByRole('button', { name: 'Approve listing' }));
    expect(await screen.findByText('Listing status: LISTED')).toBeInTheDocument();
  }, 30_000);

  it('shows that auto-list evaluation was skipped when the linked item has no generated translation', async () => {
    const candidate = {
      auto_list_result: null,
      description: 'Store description',
      id: '920',
      image_url: '',
      item_id: 77,
      listing_status: 'PENDING',
      publisher: 'Publisher',
      source_url: 'https://store.mx/products/game',
      title: 'Game'
    };
    const item = {
      canonical_name: 'Game',
      canonical_name_es: 'Juego',
      description: 'Catalog description',
      description_es: '',
      id: 77,
      image_url: '',
      image_url_es: '',
      item_type: 'base_game',
      normalized_name: 'game',
      normalized_name_es: 'juego',
      status: 'active'
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings/920') {
        return jsonResponse(candidate);
      }
      if (path === '/discovery/listings/920/additional-items') {
        return jsonResponse([]);
      }
      if (path === '/items/77') {
        return jsonResponse(item);
      }
      if (path === '/items/77/relationships' || path === '/items/77/store-items') {
        return jsonResponse([]);
      }
      if (path === '/items/77/taxonomy') {
        return jsonResponse({ categories: [], families: [], mechanics: [] });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ListingCandidatesPage detailMode="review" selectedCandidateId="920" />);

    const approvalPanel = (await screen.findByRole('heading', { name: 'AI Approval Result' })).closest('section');
    expect(approvalPanel).not.toBeNull();
    expect(await within(approvalPanel!).findByText(
      'Auto-list evaluation is skipped because the linked boardgame does not have a generated Spanish translation.'
    )).toBeInTheDocument();
    expect(within(approvalPanel!).getByText(
      'Automatic listing requires a generated Spanish translation and passing Same game, Cover language, and Name match checks. Image similarity is informational only.'
    )).toBeInTheDocument();
  });

  it.each([
    { label: 'a low score', similarity: { pass: false, score: 20, status: 'COMPLETED', threshold: 95 }, text: 'Score: 20.00 / 100' },
    { label: 'a zero score', similarity: { pass: false, score: 0, status: 'COMPLETED', threshold: 95 }, text: 'Score: 0.00 / 100' },
    { label: 'an absent score', similarity: { pass: false, status: 'COMPLETED', threshold: 95 }, text: 'Score unavailable.' },
    { label: 'a score error', similarity: { pass: false, reasoning: 'comparison unavailable', score: null, status: 'ERROR', threshold: 95 }, text: 'comparison unavailable' },
    { label: 'no stored similarity', similarity: undefined, text: 'No image similarity result was stored.' }
  ])('renders three version-3 approval checks and separate informational similarity for $label', async ({ similarity, text }) => {
    const panel = await renderApprovalPanel(approvalResult({ image_similarity: similarity }));

    const approvalChecks = within(panel).getByRole('group', { name: 'Auto-list approval checks' });
    expect(within(approvalChecks).getAllByRole('heading', { level: 4 })).toHaveLength(3);
    for (const name of ['Same game', 'Cover language', 'Name match']) {
      expect(within(approvalChecks).getByRole('heading', { name })).toBeInTheDocument();
    }
    expect(within(approvalChecks).getAllByText('PASS')).toHaveLength(3);
    const evidence = within(panel).getByRole('region', { name: 'Informational image similarity' });
    expect(within(evidence).getByText('Informational')).toBeInTheDocument();
    expect(within(evidence).getByText(text)).toBeInTheDocument();
    expect(within(evidence).queryByText(/^(PASS|NOT PASS)$/)).not.toBeInTheDocument();
    expect(within(evidence).queryByTestId('CancelIcon')).not.toBeInTheDocument();
    if (similarity?.status === 'ERROR') {
      expect(within(evidence).getByText('Score unavailable.')).toBeInTheDocument();
      expect(within(evidence).queryByText('Score: 0.00 / 100')).not.toBeInTheDocument();
    }
    expect(within(panel).queryByText(/required threshold|Required score|Required: ≥|image similarity ≥/i)).not.toBeInTheDocument();
    expect(within(panel).getByText('Auto-list requirements passed and the store item is listed.')).toBeInTheDocument();
    expect(within(panel).getByText(/Image similarity is informational only/)).toBeInTheDocument();
  });

  it('keeps version-3 AI errors ineligible while showing informational similarity', async () => {
    const panel = await renderApprovalPanel(approvalResult({
      auto_list_eligible: false,
      checks: undefined,
      image_similarity: { pass: true, score: 100, status: 'COMPLETED', threshold: 95 },
      reasoning: 'CodexAPI timed out',
      status: 'ERROR',
      verdict: 'NOT PASS'
    }), { listing_status: 'PENDING' });

    expect(within(panel).getByText('NOT PASS (ERROR)')).toBeInTheDocument();
    expect(within(panel).getByText('CodexAPI timed out')).toBeInTheDocument();
    expect(within(panel).getByText('Not auto-listed: all three AI approval checks must pass after a generated Spanish translation is available.')).toBeInTheDocument();
    expect(within(panel).getByText('Individual check results are unavailable because the AI evaluation did not complete.')).toBeInTheDocument();
    expect(within(within(panel).getByRole('group', { name: 'Auto-list approval checks' })).getAllByText('NOT AVAILABLE')).toHaveLength(3);
    const evidence = within(panel).getByRole('region', { name: 'Informational image similarity' });
    expect(within(evidence).getByText('Score: 100.00 / 100')).toBeInTheDocument();
    expect(within(evidence).queryByText('PASS')).not.toBeInTheDocument();
  });

  it('explains the current three-check rule before evaluation', async () => {
    const panel = await renderApprovalPanel(null);

    expect(within(panel).getByText(/Not evaluated yet/)).toBeInTheDocument();
    expect(within(panel).getByText(
      'Automatic listing requires a generated Spanish translation and passing Same game, Cover language, and Name match checks. Image similarity is informational only.'
    )).toBeInTheDocument();
    expect(within(panel).queryByText(/at least 95/)).not.toBeInTheDocument();
  });

  it('retains historical AI-only treatment for older approval results', async () => {
    const panel = await renderApprovalPanel(approvalResult({
      auto_list_eligible: undefined,
      image_similarity: undefined,
      version: 1
    }));

    expect(within(panel).getByText('Historical AI-only result — no automatic listing decision was made.')).toBeInTheDocument();
    expect(within(panel).getAllByRole('heading', { level: 4 })).toHaveLength(3);
    expect(within(panel).queryByRole('heading', { name: 'Image similarity' })).not.toBeInTheDocument();
    expect(within(panel).queryByText('Auto-list requirements passed and the store item is listed.')).not.toBeInTheDocument();
  });

  it.each([
    { itemId: 77, scenario: 'when a catalog item is already linked' },
    { itemId: null, scenario: 'when no catalog item is linked' }
  ])('shows Match AI in store item review $scenario', async ({ itemId }) => {
    const candidate = {
      id: '920',
      image_url: 'https://store.mx/cafe-barista.jpg',
      item_id: itemId,
      listing_status: 'PENDING',
      source_url: 'https://store.mx/products/cafe-barista',
      title: 'Cafe Barista'
    };
    const linkedItem = {
      bgg_id: 377061,
      canonical_name: 'Coffee Rush',
      canonical_name_es: 'Cafe Barista',
      description: 'Complete customer orders in a busy coffee shop.',
      id: 77,
      image_url: 'https://images.example/coffee-rush.jpg',
      item_type: 'base_game'
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings/920' && !init?.method) {
        return jsonResponse(candidate);
      }
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse([], 200, { page: 0, page_size: 100, total: 0 });
      }
      if (path === '/discovery/listings/920/additional-items' && !init?.method) {
        return jsonResponse([]);
      }
      if (path === '/items/77' && !init?.method) {
        return jsonResponse(linkedItem);
      }
      if (path === '/items/77/relationships' && !init?.method) {
        return jsonResponse([]);
      }
      if (path === '/items/77/store-items' && !init?.method) {
        return jsonResponse([candidate]);
      }
      if (path === '/items/77/taxonomy' && !init?.method) {
        return jsonResponse({ categories: [], families: [], mechanics: [] });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ListingCandidatesPage detailMode="review" selectedCandidateId="920" />);

    expect(await screen.findByRole('button', { name: 'Match AI' })).toBeEnabled();
  });

  it('does not show Match AI in the standard store item detail', async () => {
    const candidate = {
      id: '920',
      item_id: 77,
      listing_status: 'PENDING',
      source_url: 'https://store.mx/products/cafe-barista',
      title: 'Cafe Barista'
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings/920' && !init?.method) {
        return jsonResponse(candidate);
      }
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse([], 200, { page: 0, page_size: 100, total: 0 });
      }
      if (path === '/discovery/listings/920/additional-items' && !init?.method) {
        return jsonResponse([]);
      }
      if (path === '/items/77' && !init?.method) {
        return jsonResponse({ canonical_name: 'Coffee Rush', id: 77 });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ListingCandidatesPage selectedCandidateId="920" />);

    expect(await screen.findByText('Coffee Rush')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Match AI' })).not.toBeInTheDocument();
  });

  it('replaces an existing linked item with a validated manual AI match', async () => {
    const user = userEvent.setup();
    let candidate: Record<string, unknown> = {
      id: '920',
      image_url: 'https://store.mx/guerra-del-anillo.jpg',
      item_id: 77,
      listing_status: 'PENDING',
      match_source: 'LOCAL',
      source_url: 'https://store.mx/products/guerra-del-anillo',
      title: 'La Guerra del Anillo'
    };
    const items: Record<string, Record<string, unknown>> = {
      '77': { bgg_id: 377061, canonical_name: 'Coffee Rush', id: 77, image_url: 'https://images.example/coffee.jpg' },
      '88': {
        bgg_id: 115746,
        canonical_name: 'War of the Ring: Second Edition',
        id: 88,
        image_url: 'https://images.example/war-of-the-ring.jpg'
      }
    };
    let resolveMatch!: (response: Response) => void;
    const pendingMatch = new Promise<Response>((resolve) => {
      resolveMatch = resolve;
    });
    let matchRequestCount = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings/920/match-ai' && init?.method === 'POST') {
        matchRequestCount += 1;
        return pendingMatch;
      }
      if (path === '/discovery/listings/920' && !init?.method) {
        return jsonResponse(candidate);
      }
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse([], 200, { page: 0, page_size: 100, total: 0 });
      }
      if (path === '/discovery/listings/920/additional-items' && !init?.method) {
        return jsonResponse([]);
      }
      const itemMatch = path.match(/^\/items\/(77|88)$/);
      if (itemMatch && !init?.method) {
        return jsonResponse(items[itemMatch[1]]);
      }
      if (/^\/items\/(77|88)\/relationships$/.test(path) && !init?.method) {
        return jsonResponse([]);
      }
      if (/^\/items\/(77|88)\/store-items$/.test(path) && !init?.method) {
        return jsonResponse([candidate]);
      }
      if (/^\/items\/(77|88)\/taxonomy$/.test(path) && !init?.method) {
        return jsonResponse({ categories: [], families: [], mechanics: [] });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ListingCandidatesPage detailMode="review" selectedCandidateId="920" />);

    const matchButton = await screen.findByRole('button', { name: 'Match AI' });
    await user.click(matchButton);
    expect(await screen.findByRole('button', { name: 'Matching...' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Matching...' }));
    expect(matchRequestCount).toBe(1);

    candidate = {
      ...candidate,
      item_id: 88,
      match_source: 'BGG',
      matched_bgg_id: 115746,
      matched_name: 'War of the Ring: Second Edition'
    };
    resolveMatch(
      jsonResponse({
        candidate,
        result: {
          status: 'matched',
          item_id: 88,
          bgg_id: 115746,
          matched_name: 'War of the Ring: Second Edition'
        }
      })
    );

    expect(await screen.findByText('AI matched War of the Ring: Second Edition.')).toBeInTheDocument();
    expect((await screen.findAllByText('War of the Ring: Second Edition')).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: 'War of the Ring: Second Edition' })).toHaveAttribute('href', '#items?id=88');
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:4001/discovery/listings/920/match-ai', {
      credentials: 'include',
      method: 'POST'
    });
  }, 10_000);

  it('preserves the existing linked item when manual AI finds no match', async () => {
    const user = userEvent.setup();
    const candidate = {
      id: '920',
      image_url: 'https://store.mx/cafe-barista.jpg',
      item_id: 77,
      listing_status: 'PENDING',
      match_source: 'LOCAL',
      source_url: 'https://store.mx/products/cafe-barista',
      title: 'Cafe Barista'
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings/920/match-ai' && init?.method === 'POST') {
        return jsonResponse({ candidate, result: { status: 'not_found' } });
      }
      if (path === '/discovery/listings/920' && !init?.method) {
        return jsonResponse(candidate);
      }
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse([], 200, { page: 0, page_size: 100, total: 0 });
      }
      if (path === '/discovery/listings/920/additional-items' && !init?.method) {
        return jsonResponse([]);
      }
      if (path === '/items/77' && !init?.method) {
        return jsonResponse({ bgg_id: 377061, canonical_name: 'Coffee Rush', id: 77 });
      }
      if (path === '/items/77/relationships' && !init?.method) {
        return jsonResponse([]);
      }
      if (path === '/items/77/store-items' && !init?.method) {
        return jsonResponse([candidate]);
      }
      if (path === '/items/77/taxonomy' && !init?.method) {
        return jsonResponse({ categories: [], families: [], mechanics: [] });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ListingCandidatesPage detailMode="review" selectedCandidateId="920" />);

    await user.click(await screen.findByRole('button', { name: 'Match AI' }));

    const noMatchMessage = await screen.findByText('AI did not find a reliable BGG match.');
    expect(noMatchMessage.closest('[role="alert"]')).toHaveClass('MuiAlert-colorInfo');
    expect(screen.getByRole('link', { name: 'Coffee Rush' })).toHaveAttribute('href', '#items?id=77');
  });

  it('preserves the existing linked item when manual AI matching fails', async () => {
    const user = userEvent.setup();
    const candidate = {
      id: '920',
      image_url: 'https://store.mx/cafe-barista.jpg',
      item_id: 77,
      listing_status: 'PENDING',
      match_source: 'LOCAL',
      source_url: 'https://store.mx/products/cafe-barista',
      title: 'Cafe Barista'
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/discovery/listings/920/match-ai' && init?.method === 'POST') {
        return new Response(JSON.stringify({ error: { message: 'Manual AI item matching is not configured' } }), {
          headers: { 'Content-Type': 'application/json' },
          status: 503
        });
      }
      if (path === '/discovery/listings/920' && !init?.method) {
        return jsonResponse(candidate);
      }
      if (path === '/discovery/listings' && !init?.method) {
        return jsonResponse([], 200, { page: 0, page_size: 100, total: 0 });
      }
      if (path === '/discovery/listings/920/additional-items' && !init?.method) {
        return jsonResponse([]);
      }
      if (path === '/items/77' && !init?.method) {
        return jsonResponse({ bgg_id: 377061, canonical_name: 'Coffee Rush', id: 77 });
      }
      if (path === '/items/77/relationships' && !init?.method) {
        return jsonResponse([]);
      }
      if (path === '/items/77/store-items' && !init?.method) {
        return jsonResponse([candidate]);
      }
      if (path === '/items/77/taxonomy' && !init?.method) {
        return jsonResponse({ categories: [], families: [], mechanics: [] });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ListingCandidatesPage detailMode="review" selectedCandidateId="920" />);

    await user.click(await screen.findByRole('button', { name: 'Match AI' }));

    expect(await screen.findByText('AI matching could not be completed.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Coffee Rush' })).toHaveAttribute('href', '#items?id=77');
  });
});

function jsonResponse(data: unknown, status = 200, meta?: unknown) {
  return new Response(JSON.stringify({ data, meta }), {
    headers: { 'Content-Type': 'application/json' },
    status
  });
}

function approvalResult(overrides: Record<string, unknown> = {}) {
  return {
    auto_list_eligible: true,
    checks: {
      same_game: { pass: true, reasoning: 'Both covers show the same game.' },
      cover_language: { item_language: 'es', pass: true, reasoning: 'Compatible cover languages.', store_language: 'en' },
      name_match: { pass: true, reasoning: 'The store title matches the catalog title.' }
    },
    evaluated_at: '2026-10-07T00:00:00.000Z',
    model: 'gpt-6.1-terra',
    reasoning: 'All three checks passed.',
    status: 'COMPLETED',
    verdict: 'PASS',
    version: 3,
    ...overrides
  };
}

async function renderApprovalPanel(result: unknown, candidateOverrides: Record<string, unknown> = {}) {
  const candidate = {
    auto_list_result: result,
    id: '920',
    image_url: '',
    item_id: 77,
    listing_status: 'LISTED',
    title: 'Game',
    ...candidateOverrides
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const path = pathOf(String(input));
    if (path === '/discovery/listings/920') {
      return jsonResponse(candidate);
    }
    if (path === '/items/77') {
      return jsonResponse({
        canonical_name: 'Game',
        description_es: 'Descripción del juego.',
        id: 77,
        image_url: '',
        image_url_es: ''
      });
    }
    if (path === '/items/77/taxonomy') {
      return jsonResponse({ categories: [], families: [], mechanics: [] });
    }
    if (path === '/discovery/listings/920/additional-items' || path === '/items/77/relationships' || path === '/items/77/store-items') {
      return jsonResponse([]);
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  });

  render(<ListingCandidatesPage detailMode="review" selectedCandidateId="920" />);
  const panel = (await screen.findByRole('heading', { name: 'AI Approval Result' })).closest('section');
  expect(panel).not.toBeNull();
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Linked Item Details' })).toBeInTheDocument());
  return panel!;
}

function pathOf(url: string) {
  return new URL(url).pathname;
}
