import { websiteError } from './websiteCapture.js';

export const numericFields = ['year', 'minPlayers', 'maxPlayers', 'minMinutes', 'maxMinutes', 'minAge'] as const;
type NumericField = (typeof numericFields)[number];
export type WebsiteNumbers = Record<NumericField, number | null>;
export type ItemType = 'base_game' | 'expansion';

const limits: Record<NumericField, [number, number]> = {
  year: [1, 9999], minPlayers: [1, 10_000], maxPlayers: [1, 10_000],
  minMinutes: [1, 10_000], maxMinutes: [1, 10_000], minAge: [0, 120]
};

export function parseWebsiteNumbers(body: Record<string, unknown>): WebsiteNumbers {
  const fields = Object.fromEntries(numericFields.map((field) =>
    [field, boundedNumber(body[field], ...limits[field], field)]
  )) as WebsiteNumbers;
  for (const [lower, upper] of [['minPlayers', 'maxPlayers'], ['minMinutes', 'maxMinutes']] as const) {
    const min = fields[lower];
    const max = fields[upper];
    if (min !== null && max !== null && min > max) throw websiteError(400, lower + ' must be at most ' + upper + '.');
  }
  return fields;
}

export function boundedNumber(value: unknown, min: number, max: number, field: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw websiteError(400, field + ' must be a whole number between ' + min + ' and ' + max + ', or blank.');
  }
  return value;
}

export function parseItemType(value: unknown, allowBlank: true): ItemType | null;
export function parseItemType(value: unknown, allowBlank?: false): ItemType;
export function parseItemType(value: unknown, allowBlank = false): ItemType | null {
  if (value === 'base_game' || value === 'expansion' || (allowBlank && value === null)) return value;
  throw websiteError(400, 'Choose a base game or an expansion.');
}
