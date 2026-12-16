export type CoverStorageConfig = {
  publicBaseUrl: string;
  s3Bucket: string;
  s3Prefix: string;
  s3Region: string;
};

export type CoverItemNames = {
  canonical_name?: string | null;
  canonical_name_es?: string | null;
  normalized_name?: string | null;
  normalized_name_es?: string | null;
};

export function normalizeCoverFilename(names: CoverItemNames): string {
  const source = [names.normalized_name_es, names.normalized_name, names.canonical_name_es, names.canonical_name]
    .map((value) => value?.trim())
    .find(Boolean) ?? 'cover';
  const compact = source
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-zA-Z0-9]+/g, '')
    .toLowerCase();
  return `${compact || 'cover'}.webp`;
}

export function keyFor(prefix: string, filename: string): string {
  const cleanPrefix = prefix.trim().replace(/^\/+|\/+$/g, '');
  return cleanPrefix ? `${cleanPrefix}/${filename}` : filename;
}

export function publicUrlFor(baseUrl: string, key: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${key.split('/').map(encodeURIComponent).join('/')}`;
}
