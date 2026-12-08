export type WebsiteGameType = 'base_game' | 'expansion';
export const websiteNumberFields = [
  ['year', 'Publication year'], ['minPlayers', 'Minimum players'], ['maxPlayers', 'Maximum players'],
  ['minMinutes', 'Minimum play time (minutes)'], ['maxMinutes', 'Maximum play time (minutes)'], ['minAge', 'Minimum age']
] as const;
type WebsiteNumbers = Record<(typeof websiteNumberFields)[number][0], number | null>;
export type WebsiteCatalogOption = { id: string; name: string; aliases?: string[] };
export type WebsiteNamedChoice = WebsiteCatalogOption | string;
export type WebsiteLookupKind = 'parent' | 'publisher' | 'contributor' | 'category' | 'mechanic';

export type WebsiteImportSuggestion = WebsiteNumbers & {
  status: 'ready' | 'ambiguous' | 'insufficient';
  title: string | null;
  description: string | null;
  language: string | null;
  itemType: WebsiteGameType | null;
  coverIndex: number | null;
  publishers: string[];
  designers: string[];
  artists: string[];
  categoryNames: string[];
  mechanicNames: string[];
  evidence: Record<string, string | null>;
};

export type WebsiteImportCapture = {
  sourceUrl: string;
  title: string;
  text: string;
  selection: string;
  headings: string[];
  metadata: { key: string; value: string }[];
  images: string[];
  expiresAt: string;
  suggestion: WebsiteImportSuggestion | null;
};

export type WebsiteDuplicate = { id: string; title: string; sourceMatch: boolean; titleMatch: boolean };
export type WebsiteReviewedTitles = { title: string; spanishTitle: string };
type NamedInput = { name: string } | { id: string };

export type WebsiteReviewedGame = WebsiteNumbers & WebsiteReviewedTitles & {
  description: string;
  descriptionEs: string;
  shortDescription: string;
  itemType: WebsiteGameType;
  parentId: string | null;
  coverIndex: number | null;
  publishers: NamedInput[];
  designers: NamedInput[];
  artists: NamedInput[];
  categoryIds: string[];
  mechanicIds: string[];
  confirmed: boolean;
};
