// Operation history has the submitted URLs but may have no store platform.
export function affiliateListUrls(value: string): string[] {
  const entries = value.split(',').map((entry) => entry.trim());
  return entries.every((entry) => /^https:\/\/(?:meli\.la|(?:www\.)?mercadolibre\.com\.mx)\//i.test(entry))
    ? entries : [];
}
