import { describe, expect, it } from 'vitest';

import { keyFor, normalizeCoverFilename, publicUrlFor } from './coverStorage.js';

describe('cover storage', () => {
  it('prefers the Spanish normalized name when naming a cover', () => {
    expect(normalizeCoverFilename({
      canonical_name: "Don't Get Got",
      canonical_name_es: 'No Te Pilles',
      normalized_name: 'dont get got',
      normalized_name_es: 'No Te Pilles: Edición Española'
    })).toBe('notepillesedicionespanola.webp');
  });

  it('ignores blank names, normalizes punctuation and falls back when the name has no filename characters', () => {
    expect(normalizeCoverFilename({ normalized_name_es: '  ', canonical_name: 'Café & Co.' })).toBe('cafeandco.webp');
    expect(normalizeCoverFilename({ canonical_name: '!!!' })).toBe('cover.webp');
  });

  it('preserves nested storage prefixes and encodes the public URL by path segment', () => {
    const key = keyFor(' /covers/board games/ ', '77-cafe.es.abc123.webp');
    expect(key).toBe('covers/board games/77-cafe.es.abc123.webp');
    expect(publicUrlFor('https://cdn.example/', key)).toBe('https://cdn.example/covers/board%20games/77-cafe.es.abc123.webp');
    expect(keyFor('', 'game.webp')).toBe('game.webp');
  });
});
