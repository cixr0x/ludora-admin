import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WebsiteImportPage } from './WebsiteImportPage';

afterEach(() => vi.unstubAllGlobals());

const suggestion = {
  status: 'ambiguous', title: 'River Market', description: null, language: 'en', itemType: 'base_game',
  year: null, minPlayers: 2, maxPlayers: 4, minMinutes: null, maxMinutes: null, minAge: null,
  publishers: [], designers: [], artists: [], categoryNames: [], mechanicNames: [], coverIndex: null,
  evidence: { minPlayers: '2–4 players' }
};
const capture = {
  sourceUrl: 'https://publisher.example/game', title: 'River Market', text: '2–4 players',
  selection: '', headings: [], metadata: [], images: [], expiresAt: ''
};

it('requires confirmation, shows source evidence and conflicts, and saves the edited draft', async () => {
  const onOpenItem = vi.fn();
  const request = vi.fn(async (input: string, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/duplicates')) return Response.json({ data: [
      { id: '15', title: 'Existing game', sourceMatch: false, titleMatch: true }
    ] });
    if (path.endsWith('/options')) return Response.json({ data: [
      { id: '7', name: 'River Studio', aliases: ['Old River Press'] }
    ] });
    if (path.endsWith('/save')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        title: 'Reviewed game', confirmed: true, publishers: [{ id: '7' }]
      });
      return Response.json({ data: { id: '16' } }, { status: 201 });
    }
    return Response.json({ data: { ...capture, suggestion: { ...suggestion, publishers: ['Old River Press'] } } });
  });
  vi.stubGlobal('fetch', request);
  render(<WebsiteImportPage id="capture-1" onOpenItem={onOpenItem} />);
  expect(await screen.findByRole('spinbutton', { name: 'Minimum players' })).toHaveAccessibleDescription('2–4 players');
  expect(await screen.findByRole('link', { name: 'Existing game' })).toHaveAttribute('href', '#items?id=15');
  const save = screen.getByRole('button', { name: 'Save draft' });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByRole('combobox', { name: 'Publishers' }), { target: { value: 'Old River Press' } });
  fireEvent.click(await screen.findByRole('option', { name: 'River Studio (#7)' }));
  expect(screen.queryByText('Old River Press')).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Reviewed game' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'I reviewed the title and item type' }));
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
  expect(await screen.findByRole('button', { name: 'Open saved item' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Open saved item' }));
  expect(onOpenItem).toHaveBeenCalledWith('16');
});

it('preserves manual edits after retrying failed extraction and fills untouched fields', async () => {
  const extract = vi.fn()
    .mockReturnValueOnce(Response.json({ error: { message: 'Website extraction failed. Retry the extraction or enter the draft manually.' } }, { status: 502 }))
    .mockReturnValueOnce(Response.json({ data: suggestion }));
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/extract')) return extract();
    if (path.endsWith('/duplicates') || path.endsWith('/client-errors')) return Response.json({ data: [] });
    return Response.json({ data: { ...capture, suggestion: null } });
  }));
  render(<WebsiteImportPage id="capture-2" onOpenItem={vi.fn()} />);
  const retry = await screen.findByRole('button', { name: 'Retry extraction' });
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Hand-edited title' } });
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Minimum age' }), { target: { value: '12' } });
  fireEvent.click(retry);
  expect(await screen.findByRole('spinbutton', { name: 'Minimum players' })).toHaveValue(2);
  expect(screen.getByRole('spinbutton', { name: 'Minimum age' })).toHaveValue(12);
  expect(screen.getByLabelText('Title')).toHaveValue('Hand-edited title');
});

it('keeps a Spanish extract in the source field and generates Spanish copy only on request', async () => {
  const sourceDescription = 'Reúne mercancías y comercia en el mercado del río.';
  const generatedDescription = 'Intercambia mercancías para dominar el mercado.';
  const generate = vi.fn((_body: unknown) => Response.json({
    data: { description_es: generatedDescription, short_description: 'Comercia en el mercado.' }
  }));
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/extract')) return Response.json({
      data: { ...suggestion, status: 'ready', language: 'es-MX', description: sourceDescription }
    });
    if (path.endsWith('/description-generations')) return generate(JSON.parse(String(init?.body)));
    if (path.endsWith('/duplicates')) return Response.json({ data: [] });
    return Response.json({ data: { ...capture, suggestion: null } });
  }));
  render(<WebsiteImportPage id="capture-3" onOpenItem={vi.fn()} />);

  const source = await screen.findByRole('textbox', { name: 'Source description' });
  const spanish = screen.getByRole('textbox', { name: 'Spanish description' });
  expect(source).toHaveValue(sourceDescription);
  expect(spanish).toHaveValue('');
  expect(generate).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Generate Spanish description' }));
  await waitFor(() => expect(spanish).toHaveValue(generatedDescription));
  expect(source).toHaveValue(sourceDescription);
  expect(generate).toHaveBeenCalledExactlyOnceWith({
    boardgame_name: 'River Market', description_1: sourceDescription, description_2: ''
  });
});
