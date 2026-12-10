import { Alert, Autocomplete, Button, Stack, TextField } from '@mui/material';
import { useEffect, useState } from 'react';
import { adminApi } from '../api/client';
import type { WebsiteCatalogOption, WebsiteLookupKind, WebsiteNamedChoice } from '../api/websiteImportTypes';
import { WebsiteEvidenceQuote } from './WebsiteEvidenceQuote';

const lookupError = 'Lookup failed. Edit the search to try again.';

function useCatalogOptions(id: string, kind: WebsiteLookupKind, query: string) {
  const [result, setResult] = useState<{ query: string; options: WebsiteCatalogOption[]; failed?: boolean }>();
  useEffect(() => {
    if (!query.trim()) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void adminApi.getWebsiteImportOptions(id, kind, query.trim().slice(0, 140), controller.signal)
        .then((options) => {
          if (!controller.signal.aborted) setResult({ query, options });
        }, () => {
          if (!controller.signal.aborted) setResult({ query, options: [], failed: true });
        });
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [id, kind, query]);
  const current = query === result?.query ? result : undefined;
  return { options: current?.options ?? [], failed: current?.failed, loading: Boolean(query.trim()) && !current };
}

type PickerCommon = { id: string; label: string; disabled: boolean; evidence?: string | null };
const displayName = (value: WebsiteNamedChoice) => typeof value === 'string' ? value : value.name;
const optionMatches = (option: WebsiteCatalogOption, value: WebsiteNamedChoice) =>
  typeof value !== 'string' && value.id === option.id;
const optionKey = (option: WebsiteNamedChoice) => typeof option === 'string' ? option : option.id;
const normalizedCreditName = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();

export function WebsiteNamedPicker({ id, kind, label, value, disabled, evidence, onChange }: PickerCommon & {
  kind: 'publisher' | 'contributor';
  value: WebsiteNamedChoice[];
  onChange: (value: WebsiteNamedChoice[]) => void;
}) {
  const [query, setQuery] = useState('');
  const { options, loading, failed } = useCatalogOptions(id, kind, query);
  return (
    <Autocomplete
      multiple freeSolo disabled={disabled} value={value} inputValue={query}
      options={options} loading={loading}
      filterOptions={(values) => values}
      getOptionLabel={displayName} getOptionKey={optionKey} isOptionEqualToValue={optionMatches}
      onInputChange={(_event, next) => setQuery(next)}
      onChange={(_event, next) => {
        const chosenNames = new Set(next.flatMap((entry) =>
          typeof entry === 'string' ? [] : [entry.name, ...(entry.aliases ?? [])].map(normalizedCreditName)));
        onChange(next.filter((entry) => typeof entry !== 'string' ||
          (entry.trim() && !chosenNames.has(normalizedCreditName(entry)))).slice(0, 15));
      }}
      renderOption={(props, option) => {
        const { key, ...attributes } = props;
        return <li key={key} {...attributes}>{option.name} (#{option.id})</li>;
      }}
      renderInput={(params) => <TextField {...params} label={label} error={failed}
        helperText={failed ? lookupError : evidence ?
          <WebsiteEvidenceQuote quote={evidence} label={label} /> : 'Search the catalog or press Enter to add a name.'} />}
    />
  );
}

export function WebsiteTaxonomyPicker({ id, kind, label, value, disabled, suggestions, evidence, onChange }: PickerCommon & {
  kind: 'category' | 'mechanic';
  value: WebsiteCatalogOption[];
  suggestions: string[];
  onChange: (value: WebsiteCatalogOption[]) => void;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const { options, loading, failed } = useCatalogOptions(id, kind, query);
  return (
    <Stack spacing={1}>
      {suggestions.length > 0 && (
        <Stack direction="row" gap={1} flexWrap="wrap">
          {suggestions.map((suggestion) => (
            <Button key={suggestion} size="small" variant="outlined" disabled={disabled}
              onClick={() => { setQuery(suggestion); setOpen(true); }}>{suggestion}</Button>
          ))}
        </Stack>
      )}
      <Autocomplete
        multiple disabled={disabled} value={value} inputValue={query} open={open}
        onOpen={() => setOpen(true)} onClose={() => setOpen(false)}
        options={options} loading={loading}
        filterOptions={(values) => values}
        getOptionLabel={displayName} getOptionKey={optionKey} isOptionEqualToValue={optionMatches}
        noOptionsText={query.trim() ? 'No matching catalog entries' : 'Enter a name to search'}
        onInputChange={(_event, next, reason) => { if (reason !== 'blur') setQuery(next); }}
        onChange={(_event, next) => onChange(next.slice(0, 20))}
        renderInput={(params) => <TextField {...params} label={label} error={failed}
          helperText={failed ? lookupError : evidence && <WebsiteEvidenceQuote quote={evidence} label={label} />} />}
      />
    </Stack>
  );
}

export function WebsiteParentPicker({ id, value, disabled, onChange }: {
  id: string;
  value: WebsiteCatalogOption | null;
  disabled: boolean;
  onChange: (value: WebsiteCatalogOption | null) => void;
}) {
  const [query, setQuery] = useState('');
  const { options, loading, failed } = useCatalogOptions(id, 'parent', query);
  return (
    <Stack spacing={1}>
      {failed && <Alert severity="warning">Base game lookup failed. Edit the search to try again.</Alert>}
      <Autocomplete
        disabled={disabled} value={value} inputValue={query} options={options} loading={loading}
        filterOptions={(values) => values}
        getOptionLabel={displayName} getOptionKey={optionKey} isOptionEqualToValue={optionMatches}
        noOptionsText={query.trim() ? 'No matching base games' : 'Enter a name to search'}
        onInputChange={(_event, next) => setQuery(next)}
        onChange={(_event, next) => onChange(next)}
        renderInput={(params) => <TextField {...params} label="Base game (optional)" />}
      />
    </Stack>
  );
}
