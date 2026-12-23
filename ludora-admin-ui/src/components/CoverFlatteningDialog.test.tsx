import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CoverFlatteningWorkflow } from '../api/client';
import { CoverFlatteningDialog } from './CoverFlatteningDialog';

const aiCandidate = {
  aspect_ratio: 0.75,
  aspect_ratio_method: 'edge_average',
  construction: 'AI-selected corners',
  height: 500,
  index: 4,
  square_snapped: false,
  vanishing_confidence: 0,
  width: 375
};

const manualCandidate = {
  ...aiCandidate,
  aspect_ratio: 0.8,
  construction: 'manual corner selection',
  index: 3,
  width: 400
};

const itemWorkflow: CoverFlatteningWorkflow = {
  automatic_error: null,
  candidates: [],
  created_at: '2026-07-11T12:00:00.000Z',
  expires_at: '2026-07-11T12:30:00.000Z',
  item_id: 77,
  perspective: null,
  source_field: 'image_url',
  store_item_id: null,
  workflow_id: 'flatten-77'
};

describe('CoverFlatteningDialog', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn((blob: Blob) => blob.type === 'image/jpeg' ? 'blob:source' : 'blob:cover-candidate'),
      revokeObjectURL: vi.fn()
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('generates from a selected review source and uses the existing preview and save controls', async () => {
    const workflow = { ...itemWorkflow, source_field: 'image_url_es', workflow_id: 'flatten-ai' };
    let generation = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/cover-flattening-workflows/items')) {
        return jsonResponse({ data: workflow }, 201);
      }
      if (url.endsWith('/flatten-ai/source')) {
        return imageResponse('source');
      }
      if (url.endsWith('/flatten-ai/ai-candidate')) {
        return jsonResponse({ data: { ...workflow, candidates: [{ ...aiCandidate, index: 4 + generation++ }] } }, 201);
      }
      if (/\/flatten-ai\/candidates\/[45]$/.test(url)) {
        return imageResponse('candidate');
      }
      if (url.endsWith('/flatten-ai/accept')) {
        return jsonResponse({ data: { item_id: 77, target_field: 'image_url_es' } });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const onAccepted = vi.fn();

    render(
      <CoverFlatteningDialog
        request={{
          id: '920',
          itemId: '77',
          kind: 'review',
          sources: [
            { field: 'store_item_image', url: 'https://store.example/box.jpg' },
            { field: 'image_url_es', url: 'https://catalog.example/box-es.jpg' }
          ],
          title: 'AI box'
        }}
        onAccepted={onAccepted}
        onClose={() => undefined}
      />
    );

    expect(screen.queryByRole('button', { name: 'Generate candidates' })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('Item Spanish image'));
    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));

    expect(await screen.findByAltText('AI-flattened cover candidate')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'AI candidate' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Select points manually' })).toBeEnabled();
    const startRequest = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/cover-flattening-workflows/items'));
    expect(JSON.parse(String(startRequest?.[1]?.body))).toEqual({
      item_id: '77',
      skip_automatic: true,
      source_field: 'image_url_es'
    });

    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));
    expect(await screen.findByTestId('trim-preview-image-5')).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/source'))).toHaveLength(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:source');
    expect(screen.getByRole('radio', { name: 'AI candidate' })).toBeChecked();
    fireEvent.click(screen.getByLabelText('Spanish image', { selector: 'input' }));
    fireEvent.click(screen.getByRole('button', { name: 'Accept candidate' }));
    await waitFor(() => expect(onAccepted).toHaveBeenCalledWith({ item_id: 77, target_field: 'image_url_es' }));
    const acceptRequest = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/flatten-ai/accept'));
    expect(JSON.parse(String(acceptRequest?.[1]?.body))).toMatchObject({ candidate_index: 5 });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:source');
  });

  it.each(['Cancel', 'unmount'] as const)('%s ends pending AI generation before reopening the same store item', async (close) => {
    const workflow = {
      ...itemWorkflow,
      source_field: 'store_item_image',
      store_item_id: 920,
      workflow_id: 'flatten-1'
    };
    let completeAi!: (response: Response) => void;
    const pendingAi = new Promise<Response>((resolve) => { completeAi = resolve; });
    let started = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/cover-flattening-workflows/store-items')) {
        return jsonResponse({ data: { ...workflow, workflow_id: `flatten-${++started}` } }, 201);
      }
      if (url.endsWith('/flatten-1/ai-candidate')) {
        return pendingAi;
      }
      if (url.endsWith('/flatten-2/ai-candidate')) {
        return jsonResponse({ data: { ...workflow, workflow_id: 'flatten-2', candidates: [aiCandidate] } }, 201);
      }
      if (url.endsWith('/flatten-1') && init?.method === 'DELETE') {
        return jsonResponse({ data: { cancelled: true } });
      }
      if (url.endsWith('/source')) {
        return imageResponse('source');
      }
      if (url.endsWith('/flatten-2/candidates/4')) {
        return imageResponse('candidate');
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const request = { id: '920', kind: 'store_item' as const, title: 'Store box' };
    const onClose = vi.fn();
    const onAccepted = vi.fn();
    const renderDialog = (activeRequest: typeof request | null) => (
      <CoverFlatteningDialog request={activeRequest} onAccepted={onAccepted} onClose={onClose} />
    );
    const { rerender, unmount } = render(renderDialog(request));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Select points manually' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));
    expect(await screen.findByText('Detecting the front cover corners with AI…')).toBeInTheDocument();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ store_item_id: '920', skip_automatic: true });
    const generateButton = screen.getByRole('button', { name: 'Generate with AI' });
    expect(generateButton).toBeDisabled();
    fireEvent.click(generateButton);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/ai-candidate'))).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Select points manually' })).toBeDisabled();
    if (close === 'Cancel') {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(onClose).toHaveBeenCalledOnce();
      rerender(renderDialog(null));
      rerender(renderDialog(request));
    } else {
      unmount();
      render(renderDialog(request));
    }
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/cover-flattening-workflows/flatten-1'),
      expect.objectContaining({ method: 'DELETE' })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));
    expect(await screen.findByAltText('AI-flattened cover candidate')).toBeInTheDocument();
    await act(async () => {
      completeAi(jsonResponse({
        data: { ...workflow, candidates: [aiCandidate] }
      }, 201));
      await pendingAi;
    });

    expect(screen.getByRole('radio', { name: 'AI candidate' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Generate with AI' })).toBeEnabled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/flatten-1/candidates/4'))).toBe(false);
  });

  it('retries a failed original preview without losing the candidate or repeating the AI request', async () => {
    let sourceAttempts = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/source') && ++sourceAttempts === 1) {
        return jsonResponse({ error: { message: 'Original temporarily unavailable.' } }, 503);
      }
      return itemWorkflowResponse(url);
    });
    render(
      <CoverFlatteningDialog
        request={{
          id: '77',
          kind: 'item',
          sources: [{ field: 'image_url', url: 'https://example.com/box.jpg' }],
          title: 'Coffee Rush'
        }}
        onAccepted={() => undefined}
        onClose={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));
    const generated = await screen.findByAltText('AI-flattened cover candidate');
    expect(await screen.findByText('Original temporarily unavailable.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByAltText('Original cover')).toHaveAttribute('src', 'blob:source');
    expect(screen.queryByText('Original temporarily unavailable.')).not.toBeInTheDocument();
    expect(screen.getByAltText('AI-flattened cover candidate')).toBe(generated);
    expect(screen.getByRole('radio', { name: 'AI candidate' })).toBeChecked();
    expect(sourceAttempts).toBe(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/ai-candidate'))).toHaveLength(1);
  });

  it('uses a fullscreen, stacked workflow layout below the md breakpoint', async () => {
    useMobileViewport();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => itemWorkflowResponse(String(input)));

    render(
      <CoverFlatteningDialog
        request={{
          id: '77',
          kind: 'item',
          sources: [{ field: 'image_url', url: 'https://example.com/box.jpg' }],
          title: 'Mobile Box'
        }}
        onAccepted={() => undefined}
        onClose={() => undefined}
      />
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Select points manually' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));
    expect(
      await screen.findByAltText('AI-flattened cover candidate', {}, { timeout: 10_000 })
    ).toBeInTheDocument();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
      item_id: '77', source_field: 'image_url', skip_automatic: true
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/ai-candidate'))).toHaveLength(1);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveClass('MuiDialog-paperFullScreen');

    const ratioGroup = screen.getByLabelText('Square (1:1)', { selector: 'input' }).closest('[role="radiogroup"]');
    const orientationGroup = screen.getByLabelText('Horizontal', { selector: 'input' }).closest('[role="radiogroup"]');
    const targetGroup = screen.getByLabelText('Spanish image', { selector: 'input' }).closest('[role="radiogroup"]');
    expect(ratioGroup).not.toHaveClass('MuiFormGroup-row');
    expect(orientationGroup).not.toHaveClass('MuiFormGroup-row');
    expect(targetGroup).not.toHaveClass('MuiFormGroup-row');

    const actions = dialog.querySelector('.MuiDialogActions-root');
    expect(actions).toHaveStyle({ alignItems: 'stretch', flexDirection: 'column' });
    expect(screen.getByRole('button', { name: 'Accept candidate' })).toHaveStyle({ minHeight: '44px', width: '100%' });
  });

  it('resets manual trim when the same cover workflow is reopened', async () => {
    let workflowNumber = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/admin/cover-flattening-workflows/items')) {
        workflowNumber += 1;
      }
      return itemWorkflowResponse(url, { ...itemWorkflow, workflow_id: `flatten-reset-${workflowNumber}` });
    });
    const request = {
      id: '77',
      kind: 'item' as const,
      sources: [{ field: 'image_url' as const, url: 'https://example.com/box.jpg' }],
      title: 'Reset Box'
    };
    const { rerender } = render(
      <CoverFlatteningDialog request={request} onAccepted={() => undefined} onClose={() => undefined} />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));
    expect(await screen.findByText('0.0%')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Increase trim by 0.1%' }));
    expect(screen.getByText('0.1%')).toBeInTheDocument();

    rerender(<CoverFlatteningDialog request={null} onAccepted={() => undefined} onClose={() => undefined} />);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    rerender(<CoverFlatteningDialog request={request} onAccepted={() => undefined} onClose={() => undefined} />);

    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));
    await waitFor(() => {
      const starts = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/admin/cover-flattening-workflows/items'));
      expect(starts).toHaveLength(2);
    });
    expect(await screen.findByText('0.0%')).toBeInTheDocument();
  });

  it('compares the original with the AI result and applies edits only to the saved candidate', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/admin/cover-flattening-workflows/flatten-77/accept')) {
        return jsonResponse({
          data: {
            item_id: 77,
            optimized_size_bytes: 88_000,
            public_url: 'https://cdn.example/boardgame/cover.es.hash.webp',
            s3_key: 'boardgame/cover.es.hash.webp',
            target_field: 'image_url_es'
          }
        });
      }
      return itemWorkflowResponse(url, { ...itemWorkflow, source_field: 'image_url_es' });
    });
    const onAccepted = vi.fn();

    render(
      <CoverFlatteningDialog
        request={{
          id: '77',
          kind: 'item',
          sources: [
            { field: 'image_url', url: 'https://example.com/en.jpg' },
            { field: 'image_url_es', url: 'https://example.com/es.jpg' }
          ],
          title: 'Coffee Rush'
        }}
        onAccepted={onAccepted}
        onClose={() => undefined}
      />
    );

    fireEvent.click(screen.getByLabelText('Spanish image', { selector: 'input' }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));

    const original = await screen.findByAltText('Original cover');
    const generated = await screen.findByAltText('AI-flattened cover candidate');
    expect(screen.getAllByRole('img')).toEqual([original, generated]);
    expect(original).toHaveAttribute('src', 'blob:source');
    expect(generated).toHaveAttribute('src', 'blob:cover-candidate');
    expect(screen.getByText(/375 × 500 · ratio 0.750 · edge estimate/)).toBeInTheDocument();
    expect(screen.getByTestId('aspect-ratio-preview-4')).toHaveStyle({ aspectRatio: '0.75' });
    expect(screen.getByText('0.0%')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decrease trim by 0.1%' })).toBeDisabled();
    expect(generated).toHaveStyle({ transform: 'scale(1)' });
    fireEvent.click(screen.getByRole('button', { name: 'Increase trim by 0.1%' }));
    expect(screen.getByText('0.1%')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decrease trim by 0.1%' })).toBeEnabled();
    expect(generated).toHaveStyle({
      transform: `scale(${375 / 373}, ${500 / 498})`
    });
    fireEvent.click(screen.getByLabelText('4:5', { selector: 'input' }));
    fireEvent.click(screen.getByLabelText('Horizontal', { selector: 'input' }));
    expect(screen.getByText(/623 × 498 · ratio 1.250 · reviewer override/)).toBeInTheDocument();
    expect(original).toHaveStyle({ objectFit: 'contain' });
    expect(getComputedStyle(original).transform).not.toEqual(getComputedStyle(generated).transform);
    expect(screen.getByTestId('aspect-ratio-preview-4')).toHaveStyle({
      aspectRatio: '1.25',
      width: 'min(100%, 700px)'
    });
    fireEvent.click(screen.getByLabelText('Square (1:1)', { selector: 'input' }));
    expect(screen.getByText(/498 × 498 · ratio 1.000 · reviewer override/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('3:4', { selector: 'input' }));
    fireEvent.click(screen.getByLabelText('Vertical', { selector: 'input' }));
    expect(screen.getByText(/374 × 498 · ratio 0.750 · reviewer override/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('1:2 (0.5)', { selector: 'input' }));
    expect(screen.getByText(/249 × 498 · ratio 0.500 · reviewer override/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('1:3 (0.33)', { selector: 'input' }));
    expect(screen.getByText(/166 × 498 · ratio 0.333 · reviewer override/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Spanish image', { selector: 'input' }));
    fireEvent.click(screen.getByRole('button', { name: 'Accept candidate' }));

    await waitFor(() => expect(onAccepted).toHaveBeenCalledTimes(1));
    expect(onAccepted.mock.calls[0]?.[0]).toMatchObject({
      public_url: 'https://cdn.example/boardgame/cover.es.hash.webp',
      target_field: 'image_url_es'
    });
    const startRequest = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/admin/cover-flattening-workflows/items'));
    expect(JSON.parse(String(startRequest?.[1]?.body))).toEqual({
      item_id: '77', source_field: 'image_url_es', skip_automatic: true
    });
    const acceptRequest = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/flatten-77/accept'));
    expect(JSON.parse(String(acceptRequest?.[1]?.body))).toMatchObject({
      aspect_ratio: 1 / 3,
      candidate_index: 4,
      trim_fraction: 0.001
    });
  });

  it.each([
    [
      'Store item cover',
      '/admin/cover-flattening-workflows/store-items',
      { store_item_id: '920' },
      'store_item_image'
    ],
    [
      'Item image',
      '/admin/cover-flattening-workflows/items',
      { item_id: '77', source_field: 'image_url' },
      'image_url'
    ],
    [
      'Item Spanish image',
      '/admin/cover-flattening-workflows/items',
      { item_id: '77', source_field: 'image_url_es' },
      'image_url_es'
    ]
  ] as const)('starts the selected review source: %s', async (sourceLabel, endpoint, expectedBody, sourceField) => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => itemWorkflowResponse(String(input), {
      ...itemWorkflow,
      source_field: sourceField,
      store_item_id: sourceField === 'store_item_image' ? 920 : null
    }));

    render(
      <CoverFlatteningDialog
        request={{
          id: '920',
          itemId: '77',
          kind: 'review',
          sources: [
            { field: 'store_item_image', url: 'https://store.example/coffee-rush.jpg' },
            { field: 'image_url', url: 'https://catalog.example/coffee-rush.jpg' },
            { field: 'image_url_es', url: 'https://catalog.example/cafe-barista.jpg' }
          ],
          title: 'Cafe Barista'
        }}
        onAccepted={() => undefined}
        onClose={() => undefined}
      />
    );

    expect(screen.getByLabelText('Store item cover', { selector: 'input' })).toBeInTheDocument();
    expect(screen.getByLabelText('Item image', { selector: 'input' })).toBeInTheDocument();
    expect(screen.getByLabelText('Item Spanish image', { selector: 'input' })).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(sourceLabel, { selector: 'input' }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));

    expect(await screen.findByAltText('AI-flattened cover candidate')).toBeInTheDocument();
    const startRequest = fetchMock.mock.calls.find(([url]) => String(url).endsWith(endpoint));
    expect(JSON.parse(String(startRequest?.[1]?.body))).toEqual({ ...expectedBody, skip_automatic: true });
  });

  it('starts manual corner selection from the chosen source without requesting an AI candidate', async () => {
    const workflow: CoverFlatteningWorkflow = { ...itemWorkflow, source_field: 'image_url_es' };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/flatten-77/manual-candidate')) {
        return jsonResponse({ data: { ...workflow, candidates: [manualCandidate] } });
      }
      if (url.endsWith('/flatten-77/candidates/3')) {
        return imageResponse('candidate');
      }
      return itemWorkflowResponse(url, workflow);
    });

    render(
      <CoverFlatteningDialog
        request={{
          id: '77',
          kind: 'item',
          sources: [
            { field: 'image_url', url: 'https://example.com/box.jpg' },
            { field: 'image_url_es', url: 'https://example.com/box-es.jpg' }
          ],
          title: 'Coffee Rush'
        }}
        onAccepted={() => undefined}
        onClose={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole('radio', { name: 'Spanish image' }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Select points manually' }));

    expect(await screen.findByAltText('Source box image for Coffee Rush')).toHaveAttribute('src', 'blob:source');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
      item_id: '77', source_field: 'image_url_es', skip_automatic: true
    });
    await selectManualCorner(30, 40);
    await selectManualCorner(190, 40);
    await selectManualCorner(190, 100);
    await selectManualCorner(30, 100);
    fireEvent.click(screen.getByRole('button', { name: 'Generate manual candidate' }));

    expect(await screen.findByAltText('Flattened cover candidate 3')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Manual candidate' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Generate with AI' })).toBeEnabled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/ai-candidate'))).toBe(false);
  });

  it('selects four source points, cancels back without deleting, and generates manual candidate 3', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/admin/cover-flattening-workflows/flatten-77/manual-candidate')) {
        return jsonResponse({ data: { ...itemWorkflow, candidates: [manualCandidate, aiCandidate] } });
      }
      if (url.endsWith('/admin/cover-flattening-workflows/flatten-77/candidates/3')) {
        return imageResponse('candidate');
      }
      return itemWorkflowResponse(url);
    });

    render(
      <CoverFlatteningDialog
        request={{
          id: '77',
          kind: 'item',
          sources: [{ field: 'image_url', url: 'https://example.com/box.jpg' }],
          title: 'Coffee Rush'
        }}
        onAccepted={() => undefined}
        onClose={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));
    expect(await screen.findByAltText('AI-flattened cover candidate')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Select points manually' }));
    expect(screen.getByAltText('Source box image for Coffee Rush')).toHaveAttribute('src', 'blob:source');
    await selectManualCorner(30, 40);
    const escapedZoom = await beginManualZoom(190, 40);
    fireEvent.keyDown(escapedZoom, { key: 'Escape' });
    expect(screen.getByTestId('manual-cover-point-surface')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url, init]) =>
      String(url).endsWith('/flatten-77') && init?.method === 'DELETE'
    )).toBe(false);
    await beginManualZoom(190, 40);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel manual selection' }));

    expect(screen.getByAltText('AI-flattened cover candidate')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url, init]) =>
      String(url).endsWith('/flatten-77') && init?.method === 'DELETE'
    )).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Select points manually' }));
    const generateButton = screen.getByRole('button', { name: 'Generate manual candidate' });
    expect(generateButton).toBeDisabled();
    await selectManualCorner(30, 40);
    await selectManualCorner(190, 40);
    await selectManualCorner(190, 100);
    await selectManualCorner(30, 100);
    expect(generateButton).toBeEnabled();
    fireEvent.click(generateButton);

    expect(await screen.findByAltText('Flattened cover candidate 3')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Manual candidate' })).toBeChecked();
    expect(screen.getByAltText('Original cover')).toHaveAttribute('src', 'blob:source');
    expect(screen.queryByAltText('AI-flattened cover candidate')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'AI candidate' }));
    expect(await screen.findByAltText('AI-flattened cover candidate')).toBeInTheDocument();
    expect(screen.queryByAltText('Flattened cover candidate 3')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/source'))).toHaveLength(1);
    const manualRequest = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/manual-candidate'));
    expect(manualRequest?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(manualRequest?.[1]?.body))).toEqual({
      points: [
        { x: 0.1, y: 0.2 },
        { x: 0.9, y: 0.2 },
        { x: 0.9, y: 0.8 },
        { x: 0.1, y: 0.8 }
      ]
    });
  });

  it.each([
    ['/ai-candidate', 'AI could not identify all four front cover corners.'],
    ['/candidates/4', 'AI preview unavailable.']
  ])('can save a manually selected cover when %s fails', async (failedEndpoint, error) => {
    const onAccepted = vi.fn();
    const aiFailed = failedEndpoint === '/ai-candidate';
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(failedEndpoint)) {
        return jsonResponse({ error: { message: error } }, 422);
      }
      if (url.endsWith('/flatten-77/manual-candidate')) {
        const candidates = aiFailed ? [manualCandidate] : [manualCandidate, aiCandidate];
        return jsonResponse({ data: { ...itemWorkflow, candidates } });
      }
      if (url.endsWith('/flatten-77/candidates/3')) {
        return imageResponse('candidate');
      }
      if (url.endsWith('/flatten-77/accept')) {
        return jsonResponse({ data: { item_id: 77, target_field: 'image_url' } });
      }
      return itemWorkflowResponse(url);
    });

    render(
      <CoverFlatteningDialog
        request={{
          id: '77',
          kind: 'item',
          sources: [{ field: 'image_url', url: 'https://example.com/box.jpg' }],
          title: 'Fallback Box'
        }}
        onAccepted={onAccepted}
        onClose={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Generate with AI' }));
    expect(await screen.findByText(error)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate with AI' })).toBeEnabled();
    if (aiFailed) {
      expect(screen.queryByText('Output aspect ratio')).not.toBeInTheDocument();
      expect(screen.queryByText('Save selected candidate as')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Accept candidate' })).not.toBeInTheDocument();
    }

    const selectManuallyButton = screen.getByRole('button', { name: 'Select points manually' });
    expect(selectManuallyButton).toBeEnabled();
    fireEvent.click(selectManuallyButton);
    await selectManualCorner(30, 40, 'Fallback Box');
    await selectManualCorner(190, 40, 'Fallback Box');
    await selectManualCorner(190, 100, 'Fallback Box');
    await selectManualCorner(30, 100, 'Fallback Box');
    fireEvent.click(screen.getByRole('button', { name: 'Generate manual candidate' }));

    expect(await screen.findByAltText('Flattened cover candidate 3')).toBeInTheDocument();
    expect(screen.queryByText(error)).not.toBeInTheDocument();
    expect(screen.getByText('Output aspect ratio')).toBeInTheDocument();
    expect(screen.getByText('Save selected candidate as')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Image', { selector: 'input' }));
    fireEvent.click(screen.getByRole('button', { name: 'Accept candidate' }));
    await waitFor(() => expect(onAccepted).toHaveBeenCalledWith({ item_id: 77, target_field: 'image_url' }));
    const acceptRequest = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/flatten-77/accept'));
    expect(JSON.parse(String(acceptRequest?.[1]?.body))).toMatchObject({ candidate_index: 3 });
  });
});

function itemWorkflowResponse(url: string, workflow = itemWorkflow) {
  if (url.endsWith('/cover-flattening-workflows/items') || url.endsWith('/cover-flattening-workflows/store-items')) {
    return jsonResponse({ data: workflow }, 201);
  }
  if (url.endsWith(`/${workflow.workflow_id}/source`)) {
    return imageResponse('source');
  }
  if (url.endsWith(`/${workflow.workflow_id}/ai-candidate`)) {
    return jsonResponse({ data: { ...workflow, candidates: [aiCandidate] } }, 201);
  }
  if (url.endsWith(`/${workflow.workflow_id}/candidates/4`)) {
    return imageResponse('candidate');
  }
  throw new Error(`Unexpected request: ${url}`);
}

async function manualPointSurface(imageTitle = 'Coffee Rush'): Promise<HTMLElement> {
  await screen.findByAltText(`Source box image for ${imageTitle}`);
  const surface = screen.getByTestId('manual-cover-point-surface');
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(manualSurfaceRectangle());
  return surface;
}

async function beginManualZoom(clientX: number, clientY: number, imageTitle = 'Coffee Rush'): Promise<HTMLElement> {
  const surface = await manualPointSurface(imageTitle);
  fireEvent.click(surface, { clientX, clientY });
  const zoomSurface = screen.getByTestId('manual-cover-zoom-surface');
  vi.spyOn(zoomSurface, 'getBoundingClientRect').mockReturnValue(manualSurfaceRectangle());
  return zoomSurface;
}

async function selectManualCorner(clientX: number, clientY: number, imageTitle = 'Coffee Rush'): Promise<void> {
  const zoomSurface = await beginManualZoom(clientX, clientY, imageTitle);
  fireEvent.click(zoomSurface, { clientX: 110, clientY: 70 });
}

function manualSurfaceRectangle(): DOMRect {
  return {
    bottom: 120,
    height: 100,
    left: 10,
    right: 210,
    toJSON: () => ({}),
    top: 20,
    width: 200,
    x: 10,
    y: 20
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    headers: { 'Content-Type': 'application/json' },
    status
  });
}

function imageResponse(body: string): Response {
  return new Response(body, {
    headers: { 'Content-Type': body === 'source' ? 'image/jpeg' : 'image/png' },
    status: 200
  });
}

function useMobileViewport() {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches: query.includes('max-width:899.95px'),
      media: query,
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn()
    }))
  );
}
