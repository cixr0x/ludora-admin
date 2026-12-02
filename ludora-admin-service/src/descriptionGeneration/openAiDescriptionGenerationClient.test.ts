import OpenAI from 'openai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createOpenAiDescriptionGenerationClient, parseDescriptionGenerationOutput } from './openAiDescriptionGenerationClient.js';

const createResponse = vi.hoisted(() => vi.fn());

vi.mock('openai', () => ({
  default: vi.fn(function OpenAIMock() {
    return {
      responses: {
        create: createResponse
      }
    };
  })
}));

describe('OpenAI description generation client output parsing', () => {
  beforeEach(() => {
    vi.mocked(OpenAI).mockClear();
    createResponse.mockReset();
  });

  it('uses the fixed CodexAPI compatibility key', () => {
    createOpenAiDescriptionGenerationClient({ baseURL: 'http://127.0.0.1:3001/v1' });

    expect(OpenAI).toHaveBeenCalledWith({
      apiKey: 'codexapi-local',
      baseURL: 'http://127.0.0.1:3001/v1',
      maxRetries: 0
    });
  });

  it('requests both Spanish descriptions in a single structured response', async () => {
    const client = createOpenAiDescriptionGenerationClient({ baseURL: 'http://127.0.0.1:3001/v1' });
    createResponse.mockResolvedValue({
      output_text: JSON.stringify({
        descriptionEs: 'Prepara los pedidos de tus clientes.',
        shortDescription: 'Prepara bebidas contra reloj.',
        metadata: { sourceBalance: 'mixed', warnings: [] }
      })
    });

    await expect(client.generate(
      { boardgameName: 'Coffee Rush', description1: 'Serve customers.', description2: 'Race against time.' },
      { model: 'test-model', promptVersion: 'test-prompt' }
    )).resolves.toMatchObject({
      descriptionEs: 'Prepara los pedidos de tus clientes.',
      shortDescription: 'Prepara bebidas contra reloj.'
    });
    expect(createResponse).toHaveBeenCalledTimes(1);
    expect(createResponse).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: expect.stringMatching(/Serve customers\.[\s\S]*Race against time\./) })
      ]),
      text: { format: expect.objectContaining({ schema: expect.objectContaining({ required: ['descriptionEs', 'shortDescription', 'metadata'] }) }) }
    }));
  });

  it('normalizes metadata arrays when the model returns scalar values', () => {
    const result = parseDescriptionGenerationOutput(
      JSON.stringify({
        descriptionEs:
          'En Coffee Rush, la cafeteria se llena de pedidos y cada ingrediente cuenta para convertir el caos en una victoria deliciosa.',
        shortDescription: '  Prepara bebidas contra reloj.  ',
        metadata: {
          sourceBalance: 'balanced',
          warnings: 'No se mencionaron premios ni componentes no presentes en las fuentes.'
        }
      })
    );

    expect(result).toEqual({
      descriptionEs:
        'En Coffee Rush, la cafeteria se llena de pedidos y cada ingrediente cuenta para convertir el caos en una victoria deliciosa.',
      shortDescription: 'Prepara bebidas contra reloj.',
      metadata: {
        sourceBalance: 'balanced',
        warnings: ['No se mencionaron premios ni componentes no presentes en las fuentes.']
      }
    });
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['non-string', 123],
    ['blank', '   '],
    ['leading line break', '\nPrepara bebidas.'],
    ['carriage return', 'Primera\rSegunda'],
    ['line feed', 'Primera\nSegunda'],
    ['vertical tab', 'Primera\vSegunda'],
    ['form feed', 'Primera\fSegunda'],
    ['next line', 'Primera\u0085Segunda'],
    ['line separator', 'Primera\u2028Segunda'],
    ['paragraph separator', 'Primera\u2029Segunda'],
    ['NUL', 'Primera\u0000Segunda'],
    ['over 160 code points', '🎲'.repeat(161)]
  ])(
    'rejects an invalid generated short description (%s)',
    (_label, shortDescription) => {
      const output = JSON.stringify({ descriptionEs: 'Prepara los pedidos de tus clientes.', shortDescription });
      expect(() => parseDescriptionGenerationOutput(output)).toThrow('invalid short description');
    }
  );

  it('accepts a short description with exactly 160 Unicode code points', () => {
    const shortDescription = '🎲'.repeat(160);
    const result = parseDescriptionGenerationOutput(JSON.stringify({ descriptionEs: 'Lanza los dados.', shortDescription }));
    expect(result.shortDescription).toBe(shortDescription);
  });

  it('rejects an empty full description even when the short description is valid', () => {
    const output = JSON.stringify({ descriptionEs: '  ', shortDescription: 'Lanza los dados.' });
    expect(() => parseDescriptionGenerationOutput(output)).toThrow('empty Spanish description');
  });
});
