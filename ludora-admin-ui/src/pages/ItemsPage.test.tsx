import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ItemsPage } from './ItemsPage';

describe('ItemsPage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the accessory flag as a read-only item detail', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const path = pathOf(String(input));
      if (path === '/items/337190') {
        return jsonResponse({ id: '337190', canonical_name: 'Catan Accessory', item_type: 'expansion', is_accessory: true });
      }
      if (path === '/items/337190/store-items' || path === '/items/337190/relationships') return jsonResponse([]);
      if (path === '/items/337190/taxonomy') return jsonResponse({ categories: [], families: [], mechanics: [] });
      throw new Error(`Unexpected request: ${path}`);
    });

    render(<ItemsPage selectedItemId="337190" />);

    expect(await screen.findByLabelText('Accessory')).toHaveValue('true');
    expect(screen.getByLabelText('Accessory')).toHaveAttribute('readonly');
  });

  it('shows the RPG flag in the catalog list and as a read-only item detail', async () => {
    const rpg = { id: '427124', canonical_name: 'Player Handbook', item_type: 'base_game', is_rpg: true };
    const boardGame = { id: '377061', canonical_name: 'Coffee Rush', item_type: 'base_game', is_rpg: false };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const path = pathOf(String(input));
      if (path === '/items') return jsonResponse([rpg, boardGame]);
      if (path === '/items/427124') return jsonResponse(rpg);
      if (path === '/items/427124/store-items' || path === '/items/427124/relationships') return jsonResponse([]);
      if (path === '/items/427124/taxonomy') return jsonResponse({ categories: [], families: [], mechanics: [] });
      throw new Error(`Unexpected request: ${path}`);
    });

    render(<ItemsPage />);

    const rpgName = await screen.findByText('Player Handbook');
    const itemsTable = screen.getByRole('table', { name: 'Items' });
    expect(within(itemsTable).getByRole('columnheader', { name: 'RPG' })).toBeInTheDocument();
    expect(within(rpgName.closest('tr')!).getByRole('cell', { name: 'Yes' })).toBeInTheDocument();
    const boardGameRow = screen.getByText('Coffee Rush').closest('tr')!;
    expect(within(boardGameRow).getByRole('cell', { name: 'No' })).toBeInTheDocument();

    fireEvent.doubleClick(rpgName);

    const rpgField = await screen.findByLabelText('RPG');
    expect(rpgField).toHaveValue('true');
    expect(rpgField).toHaveAttribute('readonly');
  });

  it('renders catalog items in a server-side table', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse([
        {
          bgg_id: 377061,
          canonical_name: 'Coffee Rush',
          id: '1',
          image_url: 'https://cf.geekdo-images.com/coffee-thumb.jpg',
          item_type: 'base_game',
          max_players: 4,
          min_players: 2,
          rating: '7.37125',
          status: 'active',
          year_published: 2023
        }
      ])
    );

    render(<ItemsPage />);

    const itemsTable = await screen.findByRole('table', { name: 'Items' });
    const headers = within(itemsTable).getAllByRole('columnheader').map((header) => header.textContent);
    const firstRowCells = within(within(itemsTable).getAllByRole('row')[2]).getAllByRole('cell');

    expect(headers[0]).toContain('ID');
    expect(headers.join(' ')).toContain('Rating');
    expect(firstRowCells[0]).toHaveTextContent('1');
    expect(screen.getByRole('img', { name: 'Coffee Rush thumbnail' })).toHaveAttribute(
      'src',
      'https://cf.geekdo-images.com/coffee-thumb.jpg'
    );
    expect(screen.getByText('Coffee Rush')).toBeInTheDocument();
    expect(screen.getByText('base_game')).toBeInTheDocument();
    expect(screen.getByText('2023')).toBeInTheDocument();
    expect(screen.getByText('7.37125')).toBeInTheDocument();
  });

  it('imports a BGG item directly from the items list and opens its details', async () => {
    const user = userEvent.setup();
    const importedItem = {
      bgg_id: 377061,
      bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush',
      canonical_name: 'Coffee Rush',
      id: '77',
      item_type: 'base_game',
      status: 'active'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/items' && !init?.method) {
        return jsonResponse([]);
      }
      if (path === '/items/import-from-bgg' && init?.method === 'POST') {
        return jsonResponse(importedItem, 201);
      }
      if (path === '/items/77/store-items' || path === '/items/77/relationships') {
        return jsonResponse([]);
      }
      if (path === '/items/77/taxonomy') {
        return jsonResponse({ categories: [], families: [], mechanics: [] });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ItemsPage />);

    await screen.findByRole('table', { name: 'Items' });
    await user.click(screen.getByRole('button', { name: 'Import item from BGG' }));
    const dialog = screen.getByRole('dialog', { name: 'Import Item from BGG' });
    expect(within(dialog).getByRole('button', { name: 'Import Item' })).toBeDisabled();
    await user.type(within(dialog).getByLabelText('BGG ID'), '377061');
    await user.click(within(dialog).getByRole('button', { name: 'Import Item' }));

    expect(await screen.findByRole('heading', { name: 'Item Details' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('Coffee Rush')).toBeInTheDocument();
    expect(await screen.findByText('Item imported from BGG.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Import Item from BGG' })).not.toBeInTheDocument();

    const postCall = fetchMock.mock.calls.find(
      ([input, init]) => pathOf(String(input)) === '/items/import-from-bgg' && init?.method === 'POST'
    );
    expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({ bgg_id: '377061' });
  });

  it('loads cached BGG alternate names when opening an item from the table and saves changes', async () => {
    const user = userEvent.setup();
    const item = {
      bgg_id: 377061,
      bgg_last_sync_at: '2026-05-29T09:53:38.466Z',
      bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush',
      canonical_name: 'Coffee Rush',
      canonical_name_es: 'Cafe Barista',
      complexity: '1.75',
      created_at: '2026-05-29T09:53:38.466Z',
      description: 'Serve coffee fast.',
      description_es: 'Sirve cafe rapido.',
      id: '1',
      image_url: 'https://cf.geekdo-images.com/coffee.jpg',
      image_url_es: 'https://cf.geekdo-images.com/coffee-es.jpg',
      item_type: 'base_game',
      max_minutes: 45,
      max_players: 4,
      min_age: 8,
      min_minutes: 30,
      min_players: 2,
      normalized_name: 'coffee rush',
      normalized_name_es: 'cafe barista',
      parent_item_id: null,
      rating: '7.37125',
      status: 'active',
      updated_at: '2026-05-29T09:53:38.466Z',
      year_published: 2023
    };
    const itemDetails = { ...item, bgg_alternate_names: ['Cafe Barista', 'Cafe Barista Actualizado'] };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/items' && !init?.method) {
        return jsonResponse([item]);
      }
      if (pathOf(url) === '/items/1' && !init?.method) {
        return jsonResponse(itemDetails);
      }
      if (pathOf(url) === '/items/1/store-items') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/1/relationships') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/1/taxonomy') {
        return jsonResponse({
          categories: [],
          families: [],
          mechanics: []
        });
      }
      if (pathOf(url) === '/items/1' && init?.method === 'PATCH') {
        return jsonResponse({
          ...itemDetails,
          canonical_name: 'Coffee Rush Updated',
          canonical_name_es: 'Nombre manual',
          description: 'Updated description',
          description_es: 'Descripcion actualizada',
          image_url_es: 'https://cf.geekdo-images.com/coffee-es-updated.jpg',
          normalized_name_es: 'nombre manual'
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ItemsPage />);

    const titleCells = await screen.findAllByText('Coffee Rush');
    await user.dblClick(titleCells[0]);

    expect(await screen.findByRole('heading', { name: 'Item Details' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('https://boardgamegeek.com/boardgame/377061/coffee-rush')).toBeInTheDocument();
    expect(screen.getByLabelText('Rating')).toHaveValue('7.37125');
    expect(screen.getByRole('img', { name: 'Coffee Rush item image' })).toHaveAttribute(
      'src',
      'https://cf.geekdo-images.com/coffee.jpg'
    );
    expect(screen.getByRole('img', { name: 'Coffee Rush Spanish item image' })).toHaveAttribute(
      'src',
      'https://cf.geekdo-images.com/coffee-es.jpg'
    );
    expect(screen.getByRole('combobox', { name: 'Canonical Name ES' })).toHaveValue('Cafe Barista');
    const normalizedNameEs = screen.getByLabelText('Normalized Name ES');
    const generateDescription = screen.getByRole('button', { name: 'Generate Spanish item description' });
    const description = screen.getByLabelText('Description');
    const descriptionEs = screen.getByLabelText('Description ES');
    const itemType = screen.getByLabelText('Item Type');
    const shortDescription = screen.getByLabelText('Short Description');

    expect(normalizedNameEs.compareDocumentPosition(generateDescription)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(generateDescription.compareDocumentPosition(description)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(description.compareDocumentPosition(descriptionEs)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(descriptionEs.compareDocumentPosition(itemType)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    fireEvent.change(screen.getByLabelText('Canonical Name'), { target: { value: 'Coffee Rush Updated' } });
    await user.click(screen.getByRole('combobox', { name: 'Canonical Name ES' }));
    expect(await screen.findByRole('option', { name: 'Cafe Barista' })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: 'Cafe Barista Actualizado' }));
    expect(screen.getByRole('combobox', { name: 'Canonical Name ES' })).toHaveValue('Cafe Barista Actualizado');
    expect(screen.getByLabelText('Normalized Name ES')).toHaveValue('cafe barista actualizado');
    await user.clear(screen.getByRole('combobox', { name: 'Canonical Name ES' }));
    await user.type(screen.getByRole('combobox', { name: 'Canonical Name ES' }), 'Nombre manual');
    await user.click(screen.getByRole('button', { name: 'Generate normalized Spanish name' }));
    expect(screen.getByLabelText('Normalized Name ES')).toHaveValue('nombre manual');
    fireEvent.change(screen.getByLabelText('Image URL ES'), {
      target: { value: 'https://cf.geekdo-images.com/coffee-es-updated.jpg' }
    });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Updated description' } });
    fireEvent.change(screen.getByLabelText('Description ES'), { target: { value: 'Descripcion actualizada' } });
    fireEvent.change(shortDescription, { target: { value: 'Serve your café customers before time runs out.' } });
    expect(screen.getByLabelText('BGG Owned')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('BGG Language Dependence')).toHaveAttribute('readonly');
    await user.click(screen.getByRole('button', { name: 'Save Item' }));

    expect(await screen.findByText('Item saved.')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Coffee Rush Updated')).toBeInTheDocument();

    const patchCall = fetchMock.mock.calls.find(([url, init]) => pathOf(String(url)) === '/items/1' && init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      canonical_name: 'Coffee Rush Updated',
      canonical_name_es: 'Nombre manual',
      description: 'Updated description',
      description_es: 'Descripcion actualizada',
      short_description: 'Serve your café customers before time runs out.',
      image_url_es: 'https://cf.geekdo-images.com/coffee-es-updated.jpg',
      normalized_name_es: 'nombre manual'
    });
    expect(JSON.parse(String(patchCall?.[1]?.body))).not.toHaveProperty('owned');
    expect(JSON.parse(String(patchCall?.[1]?.body))).not.toHaveProperty('language_dependence');

    await user.click(screen.getByRole('button', { name: 'Back to Items' }));

    expect(await screen.findByText('Coffee Rush Updated')).toBeInTheDocument();
  }, 60000);

  it('returns to the table after an item load fails and reopens the item even if linked data fails', async () => {
    const user = userEvent.setup();
    const item = { id: '77', canonical_name: 'Coffee Rush' };
    let detailStatus = 500;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const path = pathOf(String(input));
      if (path === '/items') {
        return jsonResponse([item]);
      }
      if (path === '/items/77') {
        return jsonResponse(item, detailStatus);
      }
      if (path === '/items/77/store-items' || path === '/items/77/relationships') {
        return jsonResponse([]);
      }
      if (path === '/items/77/taxonomy') {
        return jsonResponse(null, 500);
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    render(<ItemsPage />);

    await user.dblClick(await screen.findByText('Coffee Rush'));
    expect(await screen.findByText('Item could not be loaded.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Back to Items' }));

    detailStatus = 200;
    await user.dblClick(await screen.findByText('Coffee Rush'));
    expect(await screen.findByRole('heading', { name: 'Item Details' })).toBeInTheDocument();
    expect(await screen.findByText('Linked item data could not be loaded.')).toBeInTheDocument();
  });

  it('generates the Spanish normalized name from the Spanish canonical name', async () => {
    const user = userEvent.setup();
    const item = {
      canonical_name: 'Coffee Rush',
      canonical_name_es: '',
      description: '',
      description_es: '',
      id: '77',
      image_url: 'https://cf.geekdo-images.com/coffee.jpg',
      item_type: 'base_game',
      normalized_name: 'coffee rush',
      normalized_name_es: '',
      status: 'active'
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (pathOf(url) === '/items/77') {
        return jsonResponse(item);
      }
      if (pathOf(url) === '/items/77/store-items') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/relationships') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/taxonomy') {
        return jsonResponse({
          categories: [],
          families: [],
          mechanics: []
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ItemsPage selectedItemId="77" />);

    const canonicalNameEs = await screen.findByLabelText('Canonical Name ES');
    fireEvent.change(canonicalNameEs, { target: { value: 'Las Ruínas Perdidas de Arnak: Expedición!' } });
    await user.click(screen.getByRole('button', { name: 'Generate normalized Spanish name' }));

    expect(screen.getByLabelText('Normalized Name ES')).toHaveValue('las ruinas perdidas de arnak expedicion');
  });

  it('regenerates and saves a Spanish description from item details', async () => {
    const user = userEvent.setup();
    const generatedDescription = 'Sirve pedidos de cafe antes de que se acabe el tiempo.';
    const generatedShortDescription = 'Prepara cafés contra reloj.';
    const item = {
      bgg_id: 377061,
      bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush',
      canonical_name: 'Coffee Rush',
      canonical_name_es: 'Cafe Barista',
      description: 'Complete customer orders before time runs out.',
      description_es: 'Descripcion anterior.',
      id: '77',
      image_url: 'https://cf.geekdo-images.com/coffee.jpg',
      item_type: 'base_game',
      normalized_name: 'coffee rush',
      short_description: null,
      status: 'active'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/items/77' && !init?.method) {
        return jsonResponse(item);
      }
      if (pathOf(url) === '/items/77/store-items') {
        return jsonResponse([
          {
            description: 'Vive la emocion de una cafeteria llena de pedidos y aromas.',
            id: '3365',
            item_id: '77',
            source_url: 'https://store.mx/products/coffee-rush',
            title: 'Cafe Barista'
          }
        ]);
      }
      if (pathOf(url) === '/items/77/relationships') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/taxonomy') {
        return jsonResponse({
          categories: [],
          families: [],
          mechanics: []
        });
      }
      if (pathOf(url) === '/admin/description-generations' && init?.method === 'POST') {
        return jsonResponse({
          description_es: generatedDescription,
          short_description: generatedShortDescription,
          metadata: {},
          model: 'gpt-4.1-mini',
          prompt_version: 'description-generator-v1'
        });
      }
      if (pathOf(url) === '/items/77' && init?.method === 'PATCH') {
        return jsonResponse({
          ...item,
          description_es: generatedDescription,
          short_description: generatedShortDescription
        });
      }
      if (pathOf(url) === '/items') {
        return jsonResponse([]);
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ItemsPage selectedItemId="77" />);

    const generateButton = await screen.findByRole('button', { name: 'Generate Spanish item description' });
    expect(generateButton).toBeEnabled();
    await user.click(generateButton);

    await waitFor(() => {
      const generationCall = fetchMock.mock.calls.find(([input]) => pathOf(String(input)) === '/admin/description-generations');
      expect(generationCall).toBeDefined();
      expect(JSON.parse(String(generationCall?.[1]?.body))).toEqual({
        boardgame_name: 'Cafe Barista',
        description_1: 'Complete customer orders before time runs out.',
        description_2: 'Vive la emocion de una cafeteria llena de pedidos y aromas.'
      });
    });

    const patchCall = fetchMock.mock.calls.find(([url, init]) => pathOf(String(url)) === '/items/77' && init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      canonical_name: 'Coffee Rush',
      description: 'Complete customer orders before time runs out.',
      description_es: generatedDescription,
      generated_short_description: generatedShortDescription
    });
    expect(JSON.parse(String(patchCall?.[1]?.body))).not.toHaveProperty('short_description');
    expect(await screen.findByText('Spanish item description saved.')).toBeInTheDocument();
    expect(screen.getByLabelText('Description ES')).toHaveValue(generatedDescription);
    expect(screen.getByLabelText('Short Description')).toHaveValue(generatedShortDescription);
  });

  it('generates a Spanish description from item details when only the item description exists', async () => {
    const user = userEvent.setup();
    const generatedDescription = 'Explora una galaxia de decisiones tacticas con cartas y personajes memorables.';
    const generatedShortDescription = 'Disputa el control de la galaxia.';
    const manualShortDescription = 'Diseña un mazo para conquistar la galaxia.';
    const item = {
      bgg_id: 419398,
      bgg_url: 'https://boardgamegeek.com/boardgame/419398/star-wars-unlimited-shadows-galaxy',
      canonical_name: 'Star Wars: Unlimited - Shadows of the Galaxy',
      canonical_name_es: '',
      description: 'A tactical card game set in the Star Wars galaxy.',
      description_es: '',
      id: '2247',
      item_type: 'expansion',
      normalized_name: 'star wars unlimited shadows of the galaxy',
      status: 'active'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/items/2247' && !init?.method) {
        return jsonResponse(item);
      }
      if (pathOf(url) === '/items/2247/store-items') {
        return jsonResponse([
          {
            description: '',
            id: '4656',
            item_id: '2247',
            source_url: 'https://store.mx/products/star-wars-unlimited',
            title: 'Star Wars Unlimited Shadows of the Galaxy'
          }
        ]);
      }
      if (pathOf(url) === '/items/2247/relationships') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/2247/taxonomy') {
        return jsonResponse({
          categories: [],
          families: [],
          mechanics: []
        });
      }
      if (pathOf(url) === '/admin/description-generations' && init?.method === 'POST') {
        return jsonResponse({
          description_es: generatedDescription,
          short_description: generatedShortDescription,
          metadata: {},
          model: 'gpt-6.1-terra',
          prompt_version: 'description-generator-v1'
        });
      }
      if (pathOf(url) === '/items/2247' && init?.method === 'PATCH') {
        return jsonResponse({
          ...item,
          description_es: generatedDescription,
          short_description: manualShortDescription
        });
      }
      if (pathOf(url) === '/items') {
        return jsonResponse([]);
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ItemsPage selectedItemId="2247" />);

    const generateButton = await screen.findByRole('button', { name: 'Generate Spanish item description' });
    fireEvent.change(screen.getByLabelText('Short Description'), { target: { value: manualShortDescription } });
    expect(generateButton).toBeEnabled();
    await user.click(generateButton);

    await waitFor(() => {
      const generationCall = fetchMock.mock.calls.find(([input]) => pathOf(String(input)) === '/admin/description-generations');
      expect(generationCall).toBeDefined();
      expect(JSON.parse(String(generationCall?.[1]?.body))).toEqual({
        boardgame_name: 'Star Wars: Unlimited - Shadows of the Galaxy',
        description_1: 'A tactical card game set in the Star Wars galaxy.',
        description_2: ''
      });
    });

    expect(await screen.findByText('Spanish item description saved.')).toBeInTheDocument();
    const patchCall = fetchMock.mock.calls.find(([url, init]) => pathOf(String(url)) === '/items/2247' && init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      description_es: generatedDescription,
      generated_short_description: generatedShortDescription,
      short_description: manualShortDescription
    });
    expect(screen.getByLabelText('Short Description')).toHaveValue(manualShortDescription);
  });

  it.each([
    { view: 'desktop', mobile: false },
    { view: 'mobile', mobile: true }
  ])('renders linked store items and their thumbnails on $view', async ({ mobile }) => {
    if (mobile) {
      vi.stubGlobal('matchMedia', (query: string) => ({
        addEventListener: vi.fn(),
        matches: query.includes('max-width'),
        removeEventListener: vi.fn()
      }));
    }

    const item = {
      bgg_id: 377061,
      bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush',
      canonical_name: 'Coffee Rush',
      id: '77',
      image_url: 'https://cf.geekdo-images.com/coffee.jpg',
      item_type: 'base_game',
      normalized_name: 'coffee rush',
      status: 'active'
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (pathOf(url) === '/items/77') {
        return jsonResponse(item);
      }
      if (pathOf(url) === '/items/77/store-items') {
        return jsonResponse([
          {
            availability: 'in_stock',
            id: '3365',
            image_url: 'https://store.mx/products/coffee-rush-box.jpg',
            item_id: '77',
            language: 'es',
            last_updated: '2026-05-29T09:53:38.466Z',
            price: '799.00',
            source_url: 'https://store.mx/products/coffee-rush',
            status: 'LISTED',
            store_domain: 'caravanagameshop.com',
            store_name: 'Caravana Game Shop',
            title: 'Coffee Rush'
          },
          {
            id: '3366',
            image_url: null,
            item_id: '77',
            store_name: 'Another Game Shop',
            title: 'Coffee Rush Spanish Edition'
          }
        ]);
      }
      if (pathOf(url) === '/items/77/relationships') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/taxonomy') {
        return jsonResponse({
          categories: [],
          families: [],
          mechanics: []
        });
      }
      if (pathOf(url) === '/items') {
        return jsonResponse([]);
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ItemsPage selectedItemId="77" />);

    expect(await screen.findByRole('heading', { name: 'Item Details' })).toBeInTheDocument();

    const storeItems = within(mobile
      ? await screen.findByRole('list', { name: 'Linked store items cards' })
      : await screen.findByRole('table', { name: 'Linked store items' }));
    const candidateLink = storeItems.getByRole('link', { name: 'Coffee Rush' });
    expect(candidateLink).toHaveAttribute('href', '#listings?id=3365');
    expect(storeItems.getByRole('button', { name: 'Unlink Coffee Rush at Caravana Game Shop' })).toBeVisible();
    expect(storeItems.queryByRole('button', { name: /cover.*Coffee Rush/ })).not.toBeInTheDocument();
    expect(storeItems.getByText('Caravana Game Shop')).toBeInTheDocument();
    expect(storeItems.getByText('LISTED')).toBeInTheDocument();
    if (!mobile) {
      expect(storeItems.getByText('799.00')).toBeInTheDocument();
    }

    const candidate = within(candidateLink.closest('dd, td')!);
    const thumbnail = candidate.getByRole('img', { name: 'Coffee Rush store image' });
    expect(thumbnail).toBeVisible();
    expect(thumbnail).toHaveAttribute('src', 'https://store.mx/products/coffee-rush-box.jpg');
    expect(thumbnail).toHaveAttribute('loading', 'lazy');

    const candidateWithoutImage = storeItems.getByRole('link', { name: 'Coffee Rush Spanish Edition' });
    expect(candidateWithoutImage.closest('dd, td')?.querySelector('img')).toBeNull();

    fireEvent.error(thumbnail);
    expect(candidate.queryByRole('img')).not.toBeInTheDocument();
    expect(candidateLink).toBeVisible();
  });

  it('unlinks only the selected store item after confirmation and retry, preserving unsaved edits', async () => {
    const user = userEvent.setup();
    const item = { id: '77', canonical_name: 'Coffee Rush', canonical_name_es: 'Cafe Barista', item_type: 'base_game' };
    const storeItems = [
      { id: '3365', item_id: '77', title: 'Coffee Rush', store_name: 'Caravana Game Shop', listing_status: 'LISTED' },
      { id: '3366', item_id: '77', title: 'Coffee Rush', store_domain: 'another-store.mx', listing_status: 'LISTED' }
    ];
    let resolveUnlink!: (response: Response) => void;
    const unlinkResponse = new Promise<Response>((resolve) => { resolveUnlink = resolve; });
    let attempts = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/items/77/store-items/3365' && init?.method === 'DELETE') {
        attempts += 1;
        if (attempts === 1) return new Response(null, { status: 500 });
        return unlinkResponse;
      }
      if (path === '/items/77/store-items') return jsonResponse(storeItems);
      if (path === '/items/77') return jsonResponse(item);
      if (path === '/items/77/relationships') return jsonResponse([]);
      if (path === '/items/77/taxonomy') return jsonResponse({ categories: [], families: [], mechanics: [] });
      throw new Error(`Unexpected request: ${path}`);
    });

    render(<ItemsPage detailOnly selectedItemId="77" />);

    const table = within(await screen.findByRole('table', { name: 'Linked store items' }));
    const unlinkButton = table.getByRole('button', { name: 'Unlink Coffee Rush at Caravana Game Shop' });
    const findDialog = () => screen.findByRole('dialog', { name: 'Unlink store item' });
    fireEvent.change(screen.getByLabelText('Canonical Name ES'), { target: { value: 'Unsaved Spanish title' } });

    await user.click(unlinkButton);
    await user.click(within(await findDialog()).getByRole('button', { name: 'Cancel' }));
    expect(attempts).toBe(0);

    await user.click(unlinkButton);
    const dialog = within(await findDialog());
    const confirmation = dialog.getByText(/Coffee Rush at Caravana Game Shop.*return to PENDING/);
    expect(confirmation).toHaveTextContent('the offer will pause for its other catalog items until the listing has a primary item again and is approved.');
    await user.click(dialog.getByRole('button', { name: 'Unlink' }));
    expect(await dialog.findByText('Store item could not be unlinked.')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Unlink' }));

    expect(dialog.getByRole('button', { name: 'Unlinking...' })).toBeDisabled();
    expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toEqual(
      Array.from({ length: 2 }, () => [
        'http://127.0.0.1:4001/items/77/store-items/3365',
        expect.objectContaining({ method: 'DELETE' })
      ])
    );

    resolveUnlink(jsonResponse({ id: '3365' }));
    expect(await screen.findByText('Store item unlinked.')).toBeInTheDocument();
    expect(await table.findByRole('button', { name: 'Unlink Coffee Rush at another-store.mx' })).toBeVisible();
    expect(table.queryByRole('button', { name: 'Unlink Coffee Rush at Caravana Game Shop' })).not.toBeInTheDocument();
    expect(table.getByRole('link', { name: 'Coffee Rush' })).toHaveAttribute('href', '#listings?id=3366');
    expect(screen.getByLabelText('Canonical Name ES')).toHaveValue('Unsaved Spanish title');
  });

  it('keeps a reassigned store item visible after a stale unlink completes', async () => {
    const user = userEvent.setup();
    let resolveUnlink!: (response: Response) => void;
    const unlinkResponse = new Promise<Response>((resolve) => { resolveUnlink = resolve; });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/items/77/store-items/3365' && init?.method === 'DELETE') return unlinkResponse;
      if (path === '/items/77') return jsonResponse({ id: '77', canonical_name: 'Coffee Rush' });
      if (path === '/items/78') return jsonResponse({ id: '78', canonical_name: 'Coffee Rush Deluxe' });
      if (path === '/items/77/store-items') {
        return jsonResponse([{ id: '3365', item_id: '77', title: 'Original listing' }]);
      }
      if (path === '/items/78/store-items') {
        return jsonResponse([{ id: '3365', item_id: '78', title: 'Reassigned listing' }]);
      }
      if (path.endsWith('/relationships')) return jsonResponse([]);
      if (path.endsWith('/taxonomy')) return jsonResponse({ categories: [], families: [], mechanics: [] });
      throw new Error(`Unexpected request: ${path}`);
    });

    const { rerender } = render(<ItemsPage detailOnly selectedItemId="77" />);
    await user.click(await screen.findByRole('button', { name: 'Unlink Original listing' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Unlink' }));
    expect(screen.getByRole('button', { name: 'Unlinking...' })).toBeDisabled();

    rerender(<ItemsPage detailOnly selectedItemId="78" />);
    await screen.findByRole('link', { name: 'Reassigned listing' });
    await act(async () => resolveUnlink(jsonResponse({ id: '3365' })));

    expect(screen.getByRole('link', { name: 'Reassigned listing' })).toBeVisible();
    expect(screen.queryByText('Store item unlinked.')).not.toBeInTheDocument();
  });

  it('starts a local cover workflow from the item image', async () => {
    const user = userEvent.setup();
    const item = {
      bgg_id: 377061,
      bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush',
      canonical_name: 'Coffee Rush',
      id: '77',
      image_url: 'https://cf.geekdo-images.com/coffee.jpg',
      item_type: 'base_game',
      normalized_name: 'coffee rush',
      status: 'active'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/items/77') {
        return jsonResponse(item);
      }
      if (pathOf(url) === '/items/77/store-items') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/relationships') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/taxonomy') {
        return jsonResponse({
          categories: [],
          families: [],
          mechanics: []
        });
      }
      if (pathOf(url) === '/admin/local-cover-workflows/items' && init?.method === 'POST') {
        return jsonResponse(
          {
            error: null,
            expected_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.es.webp',
            expected_paths: [
              'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.en.webp',
              'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.es.webp'
            ],
            filename: 'coffeerush.es.webp',
            item_id: 77,
            public_url: 'https://ludora.s3.us-east-2.amazonaws.com/boardgame/coffeerush.es.webp',
            source_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.source.jpg',
            status: 'waiting_for_edit',
            store_item_id: null,
            target_field: null,
            workflow_id: 'cover-item-77'
          },
          202
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ItemsPage selectedItemId="77" />);

    await screen.findByRole('heading', { name: 'Item Details' });
    expect(screen.getByRole('button', { name: 'Flatten cover for Coffee Rush' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Start cover workflow from item image for Coffee Rush' }));

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:4001/admin/local-cover-workflows/items', {
      body: JSON.stringify({ item_id: '77' }),
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      method: 'POST'
    });
    expect(await screen.findByText('Cover workflow started for coffeerush.es.webp.')).toBeInTheDocument();
    expect(screen.getByText('C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.en.webp')).toBeInTheDocument();
    expect(screen.getByText('C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.es.webp')).toBeInTheDocument();
  });

  it('renders categories mechanics and families linked to the selected item', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (pathOf(url) === '/items/77') {
        return jsonResponse({
          bgg_id: 377061,
          bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush',
          canonical_name: 'Coffee Rush',
          id: '77',
          image_url: 'https://cf.geekdo-images.com/coffee.jpg',
          item_type: 'base_game',
          normalized_name: 'coffee rush',
          status: 'active'
        });
      }
      if (pathOf(url) === '/items/77/store-items') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/relationships') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/taxonomy') {
        return jsonResponse({
          categories: [{ id: '1', value: 'Economic', value_es: 'Economico' }],
          families: [{ id: '2', value: 'Food & Drink: Coffee', value_es: 'Cafe' }],
          mechanics: [{ id: '3', value: 'Contracts', value_es: 'Contratos' }]
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ItemsPage selectedItemId="77" />);

    expect(await screen.findByRole('heading', { name: 'Item Details' })).toBeInTheDocument();
    expect(screen.getByText('Categories')).toBeInTheDocument();
    expect(screen.getByText('Economico')).toBeInTheDocument();
    expect(screen.getByText('Mechanics')).toBeInTheDocument();
    expect(screen.getByText('Contratos')).toBeInTheDocument();
    expect(screen.getByText('Families')).toBeInTheDocument();
    expect(screen.getByText('Cafe')).toBeInTheDocument();
  });

  it('renders item relationships and adds a new relationship', async () => {
    const user = userEvent.setup();
    const item = {
      bgg_id: 377061,
      bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush',
      canonical_name: 'Coffee Rush',
      id: '77',
      image_url: 'https://cf.geekdo-images.com/coffee.jpg',
      item_type: 'base_game',
      normalized_name: 'coffee rush',
      status: 'active'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/items' && new URL(url).searchParams.get('filter_name') === 'Original de Café') {
        return jsonResponse([
          item,
          null,
          { id: 'invalid', canonical_name: 'Invalid result' },
          { id: '89', canonical_name: '  ' },
          { id: '88', canonical_name: 'Coffee Rush Original', canonical_name_es: 'Original de Café' }
        ]);
      }
      if (pathOf(url) === '/items/77') {
        return jsonResponse(item);
      }
      if (pathOf(url) === '/items/77/store-items') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/taxonomy') {
        return jsonResponse({
          categories: [],
          families: [],
          mechanics: []
        });
      }
      if (pathOf(url) === '/items/77/relationships' && !init?.method) {
        return jsonResponse([
          {
            direction: 'incoming',
            id: '100',
            item_a_id: '12',
            item_b_id: '77',
            link_type: 'extension',
            related_item_id: '12',
            related_item_name: 'Coffee Rush Deluxe',
            related_item_name_es: '',
            source: 'bgg',
            source_ref: '377061'
          }
        ]);
      }
      if (pathOf(url) === '/items/77/relationships' && init?.method === 'POST') {
        return jsonResponse(
          {
            direction: 'incoming',
            id: '101',
            item_a_id: '88',
            item_b_id: '77',
            link_type: 'implementation',
            related_item_id: '88',
            related_item_name: 'Coffee Rush Original',
            related_item_name_es: '',
            source: 'admin',
            source_ref: ''
          },
          201
        );
      }
      if (pathOf(url) === '/items/77/relationships/100' && init?.method === 'DELETE') {
        return jsonResponse({
          direction: 'incoming',
          id: '100',
          item_a_id: '12',
          item_b_id: '77',
          link_type: 'extension',
          related_item_id: '12',
          related_item_name: 'Coffee Rush Deluxe',
          related_item_name_es: '',
          source: 'bgg',
          source_ref: '377061'
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ItemsPage selectedItemId="77" />);

    const relationshipsTable = await screen.findByRole('table', { name: 'Item relationships' });
    expect(within(relationshipsTable).getByText('Coffee Rush Deluxe')).toBeInTheDocument();
    expect(within(relationshipsTable).getByText('Extended by')).toBeInTheDocument();

    const addRelationshipForm = screen.getByRole('form', { name: 'Add item relationship' });
    expect(within(addRelationshipForm).queryByLabelText('Direction')).not.toBeInTheDocument();
    expect(within(addRelationshipForm).queryByLabelText('Source')).not.toBeInTheDocument();
    expect(within(addRelationshipForm).queryByLabelText('Source Ref')).not.toBeInTheDocument();

    await user.click(within(addRelationshipForm).getByRole('combobox', { name: /relationship type/i }));
    await user.click(screen.getByRole('option', { name: 'Implemented by' }));
    const relatedItem = within(addRelationshipForm).getByRole('combobox', { name: 'Related Item' });
    const addButton = within(addRelationshipForm).getByRole('button', { name: 'Add Relationship' });
    await user.type(relatedItem, 'Original de Café');

    const option = await screen.findByRole('option', { name: /Coffee Rush Original.*Original de Café.*#88/i });
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1);
    expect(addButton).toBeDisabled();
    fireEvent.submit(addRelationshipForm);
    expect(fetchMock.mock.calls.some(([url, init]) =>
      pathOf(String(url)) === '/items/77/relationships' && init?.method === 'POST'
    )).toBe(false);

    await user.click(option);
    await user.click(addButton);

    expect(await screen.findByText('Relationship added.')).toBeInTheDocument();
    expect(relatedItem).toHaveValue('');
    expect(addButton).toBeDisabled();
    expect(within(relationshipsTable).getByText('Coffee Rush Original')).toBeInTheDocument();
    expect(within(relationshipsTable).getByText('Implemented by')).toBeInTheDocument();

    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => pathOf(String(url)) === '/items/77/relationships' && init?.method === 'POST'
    );
    expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
      direction: 'incoming',
      link_type: 'implementation',
      related_item_id: '88',
      source: 'admin',
      source_ref: ''
    });

    await user.click(within(relationshipsTable).getByRole('button', { name: 'Delete relationship Coffee Rush Deluxe' }));

    expect(await screen.findByText('Relationship deleted.')).toBeInTheDocument();
    await waitFor(() => expect(within(relationshipsTable).queryByText('Coffee Rush Deluxe')).not.toBeInTheDocument());

    const deleteCall = fetchMock.mock.calls.find(
      ([url, init]) => pathOf(String(url)) === '/items/77/relationships/100' && init?.method === 'DELETE'
    );
    expect(deleteCall?.[1]).toEqual({ credentials: 'include', method: 'DELETE' });
  });

  it('refreshes taxonomy after adding an implementation relationship', async () => {
    const user = userEvent.setup();
    let taxonomyRequests = 0;
    const item = {
      bgg_id: 377061,
      bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush-dice',
      canonical_name: 'Coffee Rush Dice',
      id: '77',
      image_url: 'https://cf.geekdo-images.com/coffee-dice.jpg',
      item_type: 'base_game',
      normalized_name: 'coffee rush dice',
      status: 'active'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/items' && new URL(url).searchParams.get('filter_id') === '88') {
        return jsonResponse([
          { id: 88, canonical_name: 'Coffee Rush Original' },
          { id: '188', canonical_name: 'Coffee Rush Original' }
        ]);
      }
      if (pathOf(url) === '/items/77') {
        return jsonResponse(item);
      }
      if (pathOf(url) === '/items/77/store-items') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/relationships' && !init?.method) {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/taxonomy') {
        taxonomyRequests += 1;
        return jsonResponse(
          taxonomyRequests === 1
            ? {
                categories: [],
                families: [],
                mechanics: []
              }
            : {
                categories: [{ id: '1', value: 'Economic', value_es: 'Economico' }],
                families: [{ id: '2', value: 'Food & Drink: Coffee', value_es: 'Cafe' }],
                mechanics: [{ id: '3', value: 'Contracts', value_es: 'Contratos' }]
              }
        );
      }
      if (pathOf(url) === '/items/77/relationships' && init?.method === 'POST') {
        return jsonResponse(
          {
            direction: 'outgoing',
            id: '101',
            item_a_id: '77',
            item_b_id: '88',
            link_type: 'implementation',
            related_item_id: '88',
            related_item_name: 'Coffee Rush Original',
            related_item_name_es: '',
            source: 'admin',
            source_ref: ''
          },
          201
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ItemsPage selectedItemId="77" />);

    expect(await screen.findByRole('heading', { name: 'Item Details' })).toBeInTheDocument();
    expect(screen.getByText('No linked categories.')).toBeInTheDocument();

    const addRelationshipForm = screen.getByRole('form', { name: 'Add item relationship' });
    await user.click(within(addRelationshipForm).getByRole('combobox', { name: /relationship type/i }));
    await user.click(screen.getByRole('option', { name: 'Implements' }));
    await user.type(within(addRelationshipForm).getByRole('combobox', { name: 'Related Item' }), '#88');
    await user.click(await screen.findByRole('option', { name: /Coffee Rush.*#88$/i }));
    await user.click(within(addRelationshipForm).getByRole('button', { name: 'Add Relationship' }));

    expect(await screen.findByText('Relationship added.')).toBeInTheDocument();
    expect(await screen.findByText('Economico')).toBeInTheDocument();
    expect(screen.getByText('Contratos')).toBeInTheDocument();
    expect(screen.getByText('Cafe')).toBeInTheDocument();
    expect(taxonomyRequests).toBe(2);

    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => pathOf(String(url)) === '/items/77/relationships' && init?.method === 'POST'
    );
    expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
      direction: 'outgoing',
      link_type: 'implementation',
      related_item_id: '88',
      source: 'admin',
      source_ref: ''
    });
  });

  it('replaces reciprocal implementation relationships after adding an implementation relationship', async () => {
    const user = userEvent.setup();
    const item = {
      bgg_id: 377061,
      bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush-dice',
      canonical_name: 'Coffee Rush Dice',
      id: '77',
      image_url: 'https://cf.geekdo-images.com/coffee-dice.jpg',
      item_type: 'base_game',
      normalized_name: 'coffee rush dice',
      status: 'active'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/items' && new URL(url).searchParams.get('filter_id') === '88') {
        return jsonResponse([
          { id: 88, canonical_name: 'Coffee Rush Original' },
          { id: '188', canonical_name: 'Coffee Rush Original' }
        ]);
      }
      if (pathOf(url) === '/items/77') {
        return jsonResponse(item);
      }
      if (pathOf(url) === '/items/77/store-items') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/taxonomy') {
        return jsonResponse({
          categories: [],
          families: [],
          mechanics: []
        });
      }
      if (pathOf(url) === '/items/77/relationships' && !init?.method) {
        return jsonResponse([
          {
            direction: 'incoming',
            id: '100',
            item_a_id: '88',
            item_b_id: '77',
            link_type: 'implementation',
            related_item_id: '88',
            related_item_name: 'Coffee Rush Original',
            related_item_name_es: '',
            source: 'admin',
            source_ref: ''
          }
        ]);
      }
      if (pathOf(url) === '/items/77/relationships' && init?.method === 'POST') {
        return jsonResponse(
          {
            direction: 'outgoing',
            id: '101',
            item_a_id: '77',
            item_b_id: '88',
            link_type: 'implementation',
            related_item_id: '88',
            related_item_name: 'Coffee Rush Original',
            related_item_name_es: '',
            source: 'admin',
            source_ref: ''
          },
          201
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ItemsPage selectedItemId="77" />);

    const relationshipsTable = await screen.findByRole('table', { name: 'Item relationships' });
    expect(within(relationshipsTable).getByText('Implemented by')).toBeInTheDocument();

    const addRelationshipForm = screen.getByRole('form', { name: 'Add item relationship' });
    await user.click(within(addRelationshipForm).getByRole('combobox', { name: /relationship type/i }));
    await user.click(screen.getByRole('option', { name: 'Implements' }));
    await user.type(within(addRelationshipForm).getByRole('combobox', { name: 'Related Item' }), '#88');
    await user.click(await screen.findByRole('option', { name: /Coffee Rush.*#88$/i }));
    await user.click(within(addRelationshipForm).getByRole('button', { name: 'Add Relationship' }));

    expect(await screen.findByText('Relationship added.')).toBeInTheDocument();
    await waitFor(() => expect(within(relationshipsTable).queryByText('Implemented by')).not.toBeInTheDocument());
    expect(within(relationshipsTable).getByText('Implements')).toBeInTheDocument();
    expect(within(relationshipsTable).getAllByText('Coffee Rush Original')).toHaveLength(1);

    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => pathOf(String(url)) === '/items/77/relationships' && init?.method === 'POST'
    );
    expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
      direction: 'outgoing',
      link_type: 'implementation',
      related_item_id: '88',
      source: 'admin',
      source_ref: ''
    });
  });

  it('replaces reciprocal extension relationships after adding an extension relationship', async () => {
    const user = userEvent.setup();
    const item = {
      bgg_id: 377061,
      bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush-expansion',
      canonical_name: 'Coffee Rush Expansion',
      id: '77',
      image_url: 'https://cf.geekdo-images.com/coffee-expansion.jpg',
      item_type: 'expansion',
      normalized_name: 'coffee rush expansion',
      status: 'active'
    };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (pathOf(url) === '/items' && new URL(url).searchParams.get('filter_id') === '88') {
        return jsonResponse([{ id: '88', canonical_name: 'Coffee Rush' }]);
      }
      if (pathOf(url) === '/items/77') {
        return jsonResponse(item);
      }
      if (pathOf(url) === '/items/77/store-items') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/taxonomy') {
        return jsonResponse({
          categories: [],
          families: [],
          mechanics: []
        });
      }
      if (pathOf(url) === '/items/77/relationships' && !init?.method) {
        return jsonResponse([
          {
            direction: 'incoming',
            id: '100',
            item_a_id: '88',
            item_b_id: '77',
            link_type: 'extension',
            related_item_id: '88',
            related_item_name: 'Coffee Rush',
            related_item_name_es: '',
            source: 'admin',
            source_ref: ''
          }
        ]);
      }
      if (pathOf(url) === '/items/77/relationships' && init?.method === 'POST') {
        return jsonResponse(
          {
            direction: 'outgoing',
            id: '101',
            item_a_id: '77',
            item_b_id: '88',
            link_type: 'extension',
            related_item_id: '88',
            related_item_name: 'Coffee Rush',
            related_item_name_es: '',
            source: 'admin',
            source_ref: ''
          },
          201
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<ItemsPage selectedItemId="77" />);

    const relationshipsTable = await screen.findByRole('table', { name: 'Item relationships' });
    expect(within(relationshipsTable).getByText('Extended by')).toBeInTheDocument();

    const addRelationshipForm = screen.getByRole('form', { name: 'Add item relationship' });
    await user.type(within(addRelationshipForm).getByRole('combobox', { name: 'Related Item' }), '#88');
    await user.click(await screen.findByRole('option', { name: /Coffee Rush.*#88$/i }));
    await user.click(within(addRelationshipForm).getByRole('button', { name: 'Add Relationship' }));

    expect(await screen.findByText('Relationship added.')).toBeInTheDocument();
    await waitFor(() => expect(within(relationshipsTable).queryByText('Extended by')).not.toBeInTheDocument());
    expect(within(relationshipsTable).getByText('Extends')).toBeInTheDocument();
    expect(within(relationshipsTable).getAllByText('Coffee Rush')).toHaveLength(1);

    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => pathOf(String(url)) === '/items/77/relationships' && init?.method === 'POST'
    );
    expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
      direction: 'outgoing',
      link_type: 'extension',
      related_item_id: '88',
      source: 'admin',
      source_ref: ''
    });
  });

  it('keeps newer relationship search results when an older request finishes later', async () => {
    const user = userEvent.setup();
    const item = { id: '77', canonical_name: 'Coffee Rush', item_type: 'base_game' };
    let resolveOlderSearch!: (response: Response) => void;
    const olderSearch = new Promise<Response>((resolve) => { resolveOlderSearch = resolve; });
    const olderSearchStarted = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const { pathname, searchParams } = new URL(String(input));
      if (pathname === '/items/77') return jsonResponse(item);
      if (pathname === '/items/77/store-items' || pathname === '/items/77/relationships') return jsonResponse([]);
      if (pathname === '/items/77/taxonomy') return jsonResponse({ categories: [], families: [], mechanics: [] });
      if (pathname === '/items' && searchParams.get('filter_name') === 'Coffee') {
        olderSearchStarted();
        return olderSearch;
      }
      if (pathname === '/items' && searchParams.get('filter_name') === '#Tea') {
        return jsonResponse([{ id: '91', canonical_name: '#Tea Garden' }]);
      }
      throw new Error(`Unexpected request: ${input}`);
    });

    render(<ItemsPage detailOnly selectedItemId="77" />);

    const addRelationshipForm = within(await screen.findByRole('form', { name: 'Add item relationship' }));
    const relatedItem = addRelationshipForm.getByRole('combobox', { name: 'Related Item' });
    await user.type(relatedItem, 'Coffee');
    await waitFor(() => expect(olderSearchStarted).toHaveBeenCalled());

    await user.clear(relatedItem);
    await user.type(relatedItem, '#Tea');
    expect(await screen.findByRole('option', { name: /#Tea Garden.*#91/i })).toBeInTheDocument();
    await act(async () => { resolveOlderSearch(jsonResponse([{ id: '88', canonical_name: 'Coffee Rush Original' }])); });
    expect(screen.queryByRole('option', { name: /Coffee Rush Original/i })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: /#Tea Garden.*#91/i })).toBeInTheDocument();
  });

  it('keeps the chosen related item after a failed save in the embedded item review', async () => {
    const user = userEvent.setup();
    const item = { id: '77', canonical_name: 'Coffee Rush', item_type: 'base_game' };
    let resolveSave!: (response: Response) => void;
    const saveResponse = new Promise<Response>((resolve) => { resolveSave = resolve; });
    const saveRelationship = vi.fn(() => saveResponse);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const { pathname, searchParams } = new URL(String(input));
      if (pathname === '/items/77') return jsonResponse(item);
      if (pathname === '/items/77/relationships' && init?.method === 'POST') return saveRelationship();
      if (pathname === '/items/77/store-items' || pathname === '/items/77/relationships') return jsonResponse([]);
      if (pathname === '/items/77/taxonomy') return jsonResponse({ categories: [], families: [], mechanics: [] });
      if (pathname === '/items' && searchParams.get('filter_id') === '88') {
        return jsonResponse([
          { id: '88', canonical_name: 'Coffee Rush Original' },
          { id: '188', canonical_name: 'Coffee Rush Original' }
        ]);
      }
      throw new Error(`Unexpected request: ${input}`);
    });

    render(<ItemsPage detailOnly detailVariant="review" selectedItemId="77" />);

    const form = await screen.findByRole('form', { name: 'Add item relationship' });
    const relatedItem = within(form).getByRole('combobox', { name: 'Related Item' });
    const addButton = within(form).getByRole('button', { name: 'Add Relationship' });
    await user.type(relatedItem, '#88');
    const option = await screen.findByRole('option', { name: /Coffee Rush Original.*#88$/i });
    const selectedLabel = option.textContent;
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1);
    await user.click(option);
    await user.click(addButton);

    expect(within(form).getByRole('button', { name: 'Adding...' })).toBeDisabled();
    fireEvent.submit(form);
    expect(saveRelationship).toHaveBeenCalledTimes(1);
    await act(async () => { resolveSave(new Response(null, { status: 500 })); });

    expect(await within(form).findByText('Relationship could not be added.')).toBeInTheDocument();
    expect(relatedItem).toHaveValue(selectedLabel);
    expect(addButton).toBeEnabled();
    await user.type(relatedItem, 'X');
    expect(addButton).toBeDisabled();
  });

  it('shows full BGG edition titles, filters by nickname, and imports the keyboard selection', async () => {
    const user = userEvent.setup();
    const editionTitle = 'Sword Art Online Board Game: Sword of Fellows Deluxe Collector Edition with Kickstarter Extras';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const path = pathOf(String(input));
      if (path === '/items/77') return jsonResponse({
        id: '77', bgg_id: 220368, canonical_name: 'Sword of Fellows', item_type: 'base_game', is_version: false,
        image_url: 'https://cf.geekdo-images.com/base.jpg'
      });
      if (path === '/items/77/bgg-versions') return jsonResponse([
        { bgg_id: 350656, name: editionTitle, nickname: 'English deluxe edition', thumbnail_url: 'https://cf.geekdo-images.com/cover.jpg', item_id: null },
        { bgg_id: 343409, name: 'Sword of Fellows', nickname: 'Japanese edition', item_id: null }
      ]);
      if (path === '/items/import-bgg-version') return jsonResponse({ id: '99', is_version: true });
      if (path === '/items/77/taxonomy') return jsonResponse({ categories: [], families: [], mechanics: [] });
      return jsonResponse([]);
    });
    render(<ItemsPage selectedItemId="77" />);

    const picker = await screen.findByRole('combobox', { name: 'Versions' });
    expect(fetchMock.mock.calls.some(([input]) => pathOf(String(input)) === '/items/77/bgg-versions')).toBe(false);
    expect(screen.getByRole('link', { name: 'Open image' }).compareDocumentPosition(picker) &
      Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(picker);
    const option = await screen.findByRole('option', { name: /English deluxe edition/ });
    expect(within(option).getByText(editionTitle)).toBeInTheDocument();
    expect(within(option).getByText('English deluxe edition')).toBeInTheDocument();
    expect(option.querySelector('img')).toHaveAttribute('src', 'https://cf.geekdo-images.com/cover.jpg');
    expect(screen.getByRole('option', { name: /Japanese edition/ })).toBeInTheDocument();

    await user.type(picker, 'English deluxe');
    expect(screen.queryByRole('option', { name: /Japanese edition/ })).not.toBeInTheDocument();
    await user.keyboard('{ArrowDown}{Enter}');
    await user.click(screen.getByRole('button', { name: 'Import' }));
    expect(await screen.findByRole('link', { name: 'Open item' })).toHaveAttribute('href', '#items?id=99');
    expect(fetchMock.mock.calls.find(([input]) => pathOf(String(input)) === '/items/import-bgg-version')?.[1]?.body)
      .toBe(JSON.stringify({ parent_bgg_id: 220368, version_bgg_id: 350656 }));
  });

  it('distinguishes accessory editions without nicknames and links the selected edition to BGG', async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const path = pathOf(String(input));
      if (path === '/items/77') return jsonResponse({
        id: '77', bgg_id: 427113, canonical_name: 'Crane Car', item_type: 'expansion', is_accessory: true, is_version: false
      });
      if (path === '/items/77/bgg-versions') return jsonResponse([
        { bgg_id: 725124, bgg_type: 'bgaccessoryversion', name: 'Crane Car', nickname: '', item_id: null },
        { bgg_id: 725445, bgg_type: 'bgaccessoryversion', name: 'Crane Car', nickname: '', item_id: null }
      ]);
      if (path === '/items/77/taxonomy') return jsonResponse({ categories: [], families: [], mechanics: [] });
      return jsonResponse([]);
    });
    render(<ItemsPage selectedItemId="77" />);

    await user.click(await screen.findByRole('combobox', { name: 'Versions' }));
    const option = await screen.findByRole('option', { name: 'Crane Car Edition #725124' });
    expect(screen.getByRole('option', { name: 'Crane Car Edition #725445' })).toBeInTheDocument();
    await user.click(option);
    expect(screen.getByRole('link', { name: 'Open edition on BGG' })).toHaveAttribute(
      'href', 'https://boardgamegeek.com/bgaccessoryversion/725124'
    );
    expect(screen.getByRole('button', { name: 'Import' })).toBeEnabled();
  });

  it('opens the item form directly from a selected item id', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (pathOf(url) === '/items/77') {
        return jsonResponse({
          bgg_id: 377061,
          bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush',
          canonical_name: 'Coffee Rush',
          id: '77',
          image_url: 'https://cf.geekdo-images.com/coffee.jpg',
          item_type: 'base_game',
          normalized_name: 'coffee rush',
          status: 'active'
        });
      }
      if (pathOf(url) === '/items/77/store-items') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/relationships') {
        return jsonResponse([]);
      }
      if (pathOf(url) === '/items/77/taxonomy') {
        return jsonResponse({
          categories: [],
          families: [],
          mechanics: []
        });
      }
      if (pathOf(url) === '/items') {
        return jsonResponse([]);
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { rerender } = render(<ItemsPage selectedItemId="77" />);

    expect(await screen.findByRole('heading', { name: 'Item Details' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('Coffee Rush')).toBeInTheDocument();

    rerender(<ItemsPage />);

    expect(await screen.findByRole('table', { name: 'Items' })).toBeInTheDocument();
  });

  it('unlinks store items after confirmation while preserving unsaved item edits', async () => {
    const user = userEvent.setup();
    const item = { id: '77', canonical_name: 'Coffee Rush', canonical_name_es: 'Cafe Barista', item_type: 'base_game' };
    const storeItem = { id: '3365', item_id: '77', title: 'Coffee Rush at the store', listing_status: 'APPROVED' };
    const relationship = {
      id: '100', item_a_id: '12', item_b_id: '77', direction: 'incoming', link_type: 'extension',
      related_item_id: '12', related_item_name: 'Coffee Rush Deluxe', source: 'bgg'
    };
    let resolveUnlink!: (response: Response) => void;
    const unlinkResponse = new Promise<Response>((resolve) => { resolveUnlink = resolve; });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/items/77/store-items' && init?.method === 'DELETE') return unlinkResponse;
      if (path === '/items/77/store-items') return jsonResponse([storeItem]);
      if (path === '/items/77') return jsonResponse(item);
      if (path === '/items/77/relationships') return jsonResponse([relationship]);
      if (path === '/items/77/taxonomy') return jsonResponse({ categories: [], families: [], mechanics: [] });
      throw new Error(`Unexpected request: ${path}`);
    });

    render(<ItemsPage detailOnly selectedItemId="77" />);

    const unlinkButton = await screen.findByRole('button', { name: 'Unlink all store items' });
    const startUnlink = () => user.click(unlinkButton);
    const findDialog = () => screen.findByRole('dialog', { name: 'Unlink all store items' });
    const canonicalNameEs = screen.getByLabelText('Canonical Name ES');
    fireEvent.change(canonicalNameEs, { target: { value: 'Unsaved Spanish title' } });

    await startUnlink();
    await user.click(within(await findDialog()).getByRole('button', { name: 'Cancel' }));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
    const storeTable = await screen.findByRole('table', { name: 'Linked store items' });
    expect(within(storeTable).getByText('Coffee Rush at the store')).toBeInTheDocument();

    await startUnlink();
    const dialog = await findDialog();
    expect(within(dialog).getByText(/PENDING/)).toBeInTheDocument();
    expect(within(dialog).getByText(/additional links/i)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Unlink all store items' }));
    expect(within(dialog).getByRole('button', { name: 'Unlinking...' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toEqual([
      [expect.stringMatching(/\/items\/77\/store-items$/), expect.objectContaining({ method: 'DELETE' })]
    ]);

    resolveUnlink(jsonResponse({ id: '77', reset_store_item_count: 1, deleted_additional_link_count: 1 }));

    expect(await screen.findByText('All store items unlinked.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(within(storeTable).queryByText('Coffee Rush at the store')).not.toBeInTheDocument();
    expect(screen.getByText('Coffee Rush Deluxe')).toBeInTheDocument();
    expect(screen.getByLabelText('Canonical Name ES')).toHaveValue('Unsaved Spanish title');
  });

  it('allows retrying unlink when there are no visible primary store items', async () => {
    const user = userEvent.setup();
    const item = { id: '77', canonical_name: 'Coffee Rush', item_type: 'base_game' };
    let attempts = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/items/77/store-items' && init?.method === 'DELETE') {
        attempts += 1;
        if (attempts === 1) return new Response(null, { status: 500 });
        return jsonResponse({ id: '77', reset_store_item_count: 1, deleted_additional_link_count: 1 });
      }
      if (path === '/items/77') return jsonResponse(item);
      if (path === '/items/77/store-items' || path === '/items/77/relationships') return jsonResponse([]);
      if (path === '/items/77/taxonomy') return jsonResponse({ categories: [], families: [], mechanics: [] });
      throw new Error(`Unexpected request: ${path}`);
    });

    render(<ItemsPage detailOnly selectedItemId="77" />);

    await user.click(await screen.findByRole('button', { name: 'Unlink all store items' }));
    const dialog = screen.getByRole('dialog', { name: 'Unlink all store items' });
    await user.click(within(dialog).getByRole('button', { name: 'Unlink all store items' }));
    expect(await within(dialog).findByText('Store items could not be unlinked.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Unlink all store items' }));
    expect(await screen.findByText('All store items unlinked.')).toBeInTheDocument();
    expect(attempts).toBe(2);
  });

  it('shows the short description in the embedded item review', async () => {
    const item = { id: '77', canonical_name: 'Coffee Rush', item_type: 'base_game', short_description: 'Prepara bebidas contra reloj.' };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const path = pathOf(String(input));
      if (path === '/items/77') return jsonResponse(item);
      if (path === '/items/77/store-items') return jsonResponse([{ id: '3365', item_id: '77', title: 'Coffee Rush at the store' }]);
      if (path === '/items/77/relationships') return jsonResponse([]);
      if (path === '/items/77/taxonomy') return jsonResponse({ categories: [], families: [], mechanics: [] });
      throw new Error(`Unexpected request: ${path}`);
    });

    render(<ItemsPage detailOnly detailVariant="review" selectedItemId="77" />);

    expect(await screen.findByLabelText('Short Description')).toHaveValue('Prepara bebidas contra reloj.');
    expect(await screen.findByRole('heading', { name: 'Linked Store Items' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Coffee Rush at the store' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Unlink/ })).not.toBeInTheDocument();
  });

  it('confirms catalog item deletion and returns to the refreshed items table', async () => {
    const user = userEvent.setup();
    const onClearSelectedItemId = vi.fn();
    const item = {
      canonical_name: 'Coffee Rush',
      id: '77',
      item_type: 'base_game',
      normalized_name: 'coffee rush',
      status: 'active'
    };
    let isDeleted = false;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = pathOf(String(input));
      if (path === '/items' && !init?.method) {
        return jsonResponse(isDeleted ? [] : [item]);
      }
      if (path === '/items/77' && init?.method === 'DELETE') {
        isDeleted = true;
        return jsonResponse({
          ...item,
          deleted_additional_link_count: 1,
          reset_store_item_count: 2
        });
      }
      if (path === '/items/77') {
        return jsonResponse(item);
      }
      if (path === '/items/77/store-items' || path === '/items/77/relationships') {
        return jsonResponse([]);
      }
      if (path === '/items/77/taxonomy') {
        return jsonResponse({
          categories: [],
          families: [],
          mechanics: []
        });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    render(<ItemsPage onClearSelectedItemId={onClearSelectedItemId} selectedItemId="77" />);

    expect(await screen.findByRole('heading', { name: 'Item Details' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Delete Item' }));

    const confirmation = screen.getByRole('dialog', { name: 'Delete Item' });
    expect(within(confirmation).getByText(/returned to PENDING/i)).toBeInTheDocument();
    expect(within(confirmation).getByText(/store items themselves will not be deleted/i)).toBeInTheDocument();
    await user.click(within(confirmation).getByRole('button', { name: 'Delete Item' }));

    expect(await screen.findByRole('table', { name: 'Items' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Coffee Rush')).not.toBeInTheDocument());
    expect(onClearSelectedItemId).toHaveBeenCalledTimes(1);
    expect(
      fetchMock.mock.calls.some(([input, init]) => pathOf(String(input)) === '/items/77' && init?.method === 'DELETE')
    ).toBe(true);
  });
});

function pathOf(url: string) {
  return new URL(url).pathname;
}

function jsonResponse(data: unknown, status = 200) {
  return new Response(
    JSON.stringify({
      data,
      meta: {
        page: 0,
        page_size: 100,
        total: Array.isArray(data) ? data.length : 1
      }
    }),
    {
      headers: { 'Content-Type': 'application/json' },
      status
    }
  );
}
