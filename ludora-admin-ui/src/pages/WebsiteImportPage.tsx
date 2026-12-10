import {
  Alert, Box, Button, Checkbox, CircularProgress, FormControlLabel, Link, MenuItem, Paper, Stack, TextField, Typography
} from '@mui/material';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { adminApi, WebsiteImportConflict } from '../api/client';
import {
  websiteNumberFields, type WebsiteCatalogOption, type WebsiteDuplicate, type WebsiteGameType, type WebsiteImportCapture,
  type WebsiteImportSuggestion, type WebsiteNamedChoice, type WebsiteReviewedGame
} from '../api/websiteImportTypes';
import { WebsiteNamedPicker, WebsiteParentPicker, WebsiteTaxonomyPicker } from './WebsiteCatalogPickers';
import { WebsiteEvidenceQuote } from './WebsiteEvidenceQuote';

type Draft = {
  title: string;
  spanishTitle: string;
  itemType: WebsiteGameType | '';
  description: string;
  descriptionEs: string;
  shortDescription: string;
  numbers: Record<(typeof websiteNumberFields)[number][0], string>;
  coverIndex: number | null;
  parent: WebsiteCatalogOption | null;
  publishers: WebsiteNamedChoice[];
  designers: WebsiteNamedChoice[];
  artists: WebsiteNamedChoice[];
  categories: WebsiteCatalogOption[];
  mechanics: WebsiteCatalogOption[];
};

function makeDraft(suggestion?: WebsiteImportSuggestion | null): Draft {
  return {
    title: suggestion?.title ?? '',
    spanishTitle: '',
    itemType: suggestion?.itemType ?? '',
    description: suggestion?.description ?? '',
    descriptionEs: '',
    shortDescription: '',
    numbers: Object.fromEntries(websiteNumberFields.map(([field]) => [field, String(suggestion?.[field] ?? '')])) as Draft['numbers'],
    coverIndex: suggestion?.coverIndex ?? null,
    parent: null,
    publishers: suggestion?.publishers ?? [],
    designers: suggestion?.designers ?? [],
    artists: suggestion?.artists ?? [],
    categories: [],
    mechanics: []
  };
}

function namedInputs(values: WebsiteNamedChoice[]) {
  return values.map((value) => typeof value === 'string' ? { name: value } : { id: value.id });
}

function itemLink(id: string): string {
  return '#items?id=' + encodeURIComponent(id);
}

function taskError(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function WebsiteImportPage({ id, onOpenItem }: { id?: string; onOpenItem: (id: string) => void }) {
  return (
    <Stack spacing={2}>
      <Typography variant="h4" component="h1">Import a website game</Typography>
      {id ? <WebsiteImportReview key={id} id={id} onOpenItem={onOpenItem} /> : (
        <Alert severity="info">Open a publisher’s game page and click the Ludora website import extension.</Alert>
      )}
    </Stack>
  );
}

function WebsiteImportReview({ id, onOpenItem }: { id: string; onOpenItem: (id: string) => void }) {
  const [capture, setCapture] = useState<WebsiteImportCapture>();
  const [loadError, setLoadError] = useState('');
  const [suggestion, setSuggestion] = useState<WebsiteImportSuggestion | null>(null);
  const [draft, setDraft] = useState(makeDraft);
  const [confirmed, setConfirmed] = useState(false);
  const [extracting, setExtracting] = useState(true);
  const [extractionError, setExtractionError] = useState('');
  const [generating, setGenerating] = useState(false);
  const [descriptionError, setDescriptionError] = useState('');
  const [duplicates, setDuplicates] = useState<{ key: string; rows: WebsiteDuplicate[]; error?: string }>();
  const [duplicateRetry, setDuplicateRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [conflictId, setConflictId] = useState('');
  const [savedId, setSavedId] = useState('');
  const edited = useRef(new Set<keyof Draft | keyof Draft['numbers']>());

  function applySuggestion(value: WebsiteImportSuggestion) {
    setSuggestion(value);
    const editedFields = edited.current;
    setDraft((current) => {
      const next = makeDraft(value);
      for (const field of Object.keys(next) as (keyof Draft)[]) {
        if (field !== 'numbers' && editedFields.has(field)) Object.assign(next, { [field]: current[field] });
      }
      for (const [field] of websiteNumberFields) {
        if (editedFields.has(field)) next.numbers[field] = current.numbers[field];
      }
      return next;
    });
    if (!editedFields.has('title') || !editedFields.has('itemType')) setConfirmed(false);
  }

  useEffect(() => {
    const controller = new AbortController();
    void adminApi.getWebsiteImport(id, controller.signal).then(async (value) => {
      if (controller.signal.aborted) return;
      setCapture(value);
      if (value.suggestion) {
        applySuggestion(value.suggestion);
        setExtracting(false);
        return;
      }
      await extract(controller.signal);
    }, (error: unknown) => {
      if (!controller.signal.aborted) setLoadError(taskError(error, 'Could not open the website capture.'));
    });
    return () => controller.abort();
  }, [id]);

  async function extract(signal?: AbortSignal) {
    setExtractionError('');
    setExtracting(true);
    try {
      const result = await adminApi.extractWebsiteImport(id);
      if (!signal?.aborted) applySuggestion(result);
    } catch (error) {
      if (!signal?.aborted) setExtractionError(taskError(error, 'Could not extract the game details.'));
    } finally {
      if (!signal?.aborted) setExtracting(false);
    }
  }

  const candidateTitle = draft.title.trim();
  const candidateSpanishTitle = draft.spanishTitle.trim();
  const duplicateKey = JSON.stringify([candidateTitle, candidateSpanishTitle]);
  useEffect(() => {
    if (!capture || extracting) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void adminApi.checkWebsiteDuplicates(id, { title: candidateTitle, spanishTitle: candidateSpanishTitle }, controller.signal)
        .then((rows) => {
          if (!controller.signal.aborted) setDuplicates({ key: duplicateKey, rows });
        }, (error: unknown) => {
          if (!controller.signal.aborted) setDuplicates({ key: duplicateKey, rows: [], error: taskError(error, 'Could not check duplicates.') });
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [id, capture, extracting, duplicateKey, duplicateRetry, candidateTitle, candidateSpanishTitle]);

  function change<K extends keyof Draft>(field: K, value: Draft[K]) {
    edited.current.add(field);
    setDraft((current) => ({ ...current, [field]: value }));
    if (['title', 'spanishTitle', 'itemType'].includes(field)) {
      setConfirmed(false);
      setConflictId('');
      setSaveError('');
    }
  }

  function changeNumber(field: keyof Draft['numbers'], value: string) {
    edited.current.add(field);
    setDraft((current) => ({ ...current, numbers: { ...current.numbers, [field]: value } }));
  }

  async function generateSpanish() {
    setGenerating(true);
    setDescriptionError('');
    try {
      const generated = await adminApi.generateDescription({
        boardgame_name: candidateSpanishTitle || candidateTitle, description_1: draft.description.trim(), description_2: ''
      });
      edited.current.add('descriptionEs');
      edited.current.add('shortDescription');
      setDraft((current) => ({
        ...current, descriptionEs: generated.description_es, shortDescription: current.shortDescription || generated.short_description
      }));
    } catch (error) {
      setDescriptionError(taskError(error, 'Could not generate the Spanish description.'));
    } finally {
      setGenerating(false);
    }
  }

  const busy = extracting || generating || saving || Boolean(savedId);
  const currentDuplicates = duplicates?.key === duplicateKey ? duplicates : undefined;
  const canSave = !busy && confirmed && !!candidateTitle && !!draft.itemType && !!currentDuplicates && !currentDuplicates.error;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || !draft.itemType) return;
    setSaving(true);
    setSaveError('');
    setConflictId('');
    const numbers = Object.fromEntries(websiteNumberFields.map(([field]) => {
      const value = draft.numbers[field].trim();
      return [field, value ? Number(value) : null];
    })) as Pick<WebsiteReviewedGame, keyof Draft['numbers']>;
    try {
      const saved = await adminApi.saveWebsiteImport(id, {
        ...numbers,
        title: candidateTitle, spanishTitle: candidateSpanishTitle, description: draft.description,
        descriptionEs: draft.descriptionEs, shortDescription: draft.shortDescription, itemType: draft.itemType,
        parentId: draft.itemType === 'expansion' ? draft.parent?.id ?? null : null,
        coverIndex: draft.coverIndex, publishers: namedInputs(draft.publishers), designers: namedInputs(draft.designers),
        artists: namedInputs(draft.artists), categoryIds: draft.categories.map(({ id }) => id),
        mechanicIds: draft.mechanics.map(({ id }) => id), confirmed
      });
      setSavedId(saved.id);
    } catch (error) {
      setSaveError(taskError(error, 'Could not save the reviewed draft.'));
      if (error instanceof WebsiteImportConflict) setConflictId(error.itemId);
    } finally {
      setSaving(false);
    }
  }

  if (loadError) return <Alert severity="error">{loadError}</Alert>;
  if (!capture) return <CircularProgress aria-label="Loading website capture" />;
  const evidence = suggestion?.evidence ?? {};

  return (
    <Stack spacing={2}>
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Stack spacing={1}>
          <Link href={capture.sourceUrl} target="_blank" rel="noopener noreferrer" sx={{ overflowWrap: 'anywhere' }}>
            {capture.title || capture.sourceUrl}
          </Link>
          <Box component="details">
            <Box component="summary" sx={{ cursor: 'pointer' }}>Captured page text</Box>
            {capture.selection && <Typography sx={{ mt: 1 }} variant="subtitle2">Selected text</Typography>}
            {capture.selection && <Typography sx={{ overflowWrap: 'anywhere' }}>{capture.selection}</Typography>}
            <Typography sx={{ mt: 1, maxHeight: 260, overflow: 'auto', overflowWrap: 'anywhere' }}>
              {capture.text || 'No page text was captured.'}
            </Typography>
          </Box>
        </Stack>
      </Paper>
      {extracting && <Alert severity="info">Extracting game details from the captured page…</Alert>}
      {extractionError && (
        <Alert severity="warning" action={<Button color="inherit" disabled={busy} onClick={() => void extract()}>Retry extraction</Button>}>
          {extractionError}
        </Alert>
      )}
      {suggestion?.status === 'ambiguous' && (
        <Alert severity="warning">The page may describe several games. Review the title and item type, or capture again with text selected for one game.</Alert>
      )}
      {suggestion?.status === 'insufficient' && (
        <Alert severity="warning">The page had limited game details. Add the facts you can verify.</Alert>
      )}
      {!extracting && (
        <Box component="form" onSubmit={save}>
          <Stack spacing={2}>
            <Paper variant="outlined" sx={{ p: 2 }}>
              <Stack spacing={2}>
                <Typography variant="h6" component="h2">Game details</Typography>
                <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' } }}>
                  <TextField label="Title" value={draft.title} disabled={busy} inputProps={{ maxLength: 200 }}
                    helperText={evidence.title && <WebsiteEvidenceQuote quote={evidence.title} label="Title" />}
                    onChange={(event) => change('title', event.target.value)} />
                  <TextField label="Spanish title" value={draft.spanishTitle} disabled={busy} inputProps={{ maxLength: 200 }}
                    onChange={(event) => change('spanishTitle', event.target.value)} />
                  <TextField select label="Item type" value={draft.itemType} disabled={busy}
                    helperText={evidence.itemType && <WebsiteEvidenceQuote quote={evidence.itemType} label="Item type" />}
                    onChange={(event) => change('itemType', event.target.value as Draft['itemType'])}>
                    <MenuItem value="">Choose an item type</MenuItem>
                    <MenuItem value="base_game">Base game</MenuItem>
                    <MenuItem value="expansion">Expansion</MenuItem>
                  </TextField>
                  {draft.itemType === 'expansion' && (
                    <WebsiteParentPicker id={id} value={draft.parent} disabled={busy} onChange={(parent) => change('parent', parent)} />
                  )}
                </Box>
                <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr', lg: '1fr 1fr 1fr' } }}>
                  {websiteNumberFields.map(([field, label]) => (
                    <TextField key={field} label={label} type="number" disabled={busy} value={draft.numbers[field]}
                      helperText={evidence[field] && <WebsiteEvidenceQuote quote={evidence[field]} label={label} />}
                      inputProps={{ step: 1, min: field === 'minAge' ? 0 : 1 }}
                      onChange={(event) => changeNumber(field, event.target.value)} />
                  ))}
                </Box>
                <TextField multiline minRows={3} label="Source description" value={draft.description} disabled={busy}
                  helperText={evidence.description ? (
                    <>
                      {suggestion?.language && `${suggestion.language} · `}
                      <WebsiteEvidenceQuote quote={evidence.description} label="Source description" />
                    </>
                  ) : suggestion?.language}
                  inputProps={{ maxLength: 6000 }} onChange={(event) => change('description', event.target.value)} />
                {descriptionError && <Alert severity="error">{descriptionError}</Alert>}
                <Box>
                  <Button variant="outlined" disabled={busy || !candidateTitle || !draft.description.trim()} onClick={() => void generateSpanish()}>
                    {generating ? 'Generating Spanish description…' : 'Generate Spanish description'}
                  </Button>
                </Box>
                <TextField multiline minRows={3} label="Spanish description" value={draft.descriptionEs} disabled={busy}
                  inputProps={{ maxLength: 6000 }} onChange={(event) => change('descriptionEs', event.target.value)} />
                <TextField label="Spanish short description" value={draft.shortDescription} disabled={busy}
                  inputProps={{ maxLength: 500 }} onChange={(event) => change('shortDescription', event.target.value)} />
              </Stack>
            </Paper>
            {capture.images.length > 0 && <WebsiteCoverPicker id={id} count={capture.images.length} value={draft.coverIndex}
              disabled={busy} onChange={(cover) => change('coverIndex', cover)} />}
            <Paper variant="outlined" sx={{ p: 2 }}>
              <Stack spacing={2}>
                <Typography variant="h6" component="h2">Credits and classification</Typography>
                <WebsiteNamedPicker id={id} kind="publisher" label="Publishers" value={draft.publishers} disabled={busy}
                  evidence={evidence.publishers} onChange={(publishers) => change('publishers', publishers)} />
                <WebsiteNamedPicker id={id} kind="contributor" label="Designers" value={draft.designers} disabled={busy}
                  evidence={evidence.designers} onChange={(designers) => change('designers', designers)} />
                <WebsiteNamedPicker id={id} kind="contributor" label="Artists" value={draft.artists} disabled={busy}
                  evidence={evidence.artists} onChange={(artists) => change('artists', artists)} />
                <WebsiteTaxonomyPicker id={id} kind="category" label="Categories" value={draft.categories} disabled={busy}
                  suggestions={suggestion?.categoryNames ?? []} evidence={evidence.categoryNames} onChange={(categories) => change('categories', categories)} />
                <WebsiteTaxonomyPicker id={id} kind="mechanic" label="Mechanics" value={draft.mechanics} disabled={busy}
                  suggestions={suggestion?.mechanicNames ?? []} evidence={evidence.mechanicNames} onChange={(mechanics) => change('mechanics', mechanics)} />
              </Stack>
            </Paper>
            <Paper variant="outlined" sx={{ p: 2 }}>
              <Stack spacing={1}>
                <Typography variant="h6" component="h2">Possible duplicates</Typography>
                {!currentDuplicates ? <Typography color="text.secondary">Checking the source and titles…</Typography> :
                  currentDuplicates.error ? (
                    <Alert severity="warning" action={<Button color="inherit" onClick={() => {
                      setDuplicates(undefined);
                      setDuplicateRetry((attempt) => attempt + 1);
                    }}>Retry duplicate check</Button>}>{currentDuplicates.error}</Alert>
                  ) : currentDuplicates.rows.length ? (
                    <Box component="ul" sx={{ my: 0, pl: 2 }}>
                      {currentDuplicates.rows.map((item) => <li key={item.id}>
                        <Link href={itemLink(item.id)} target="_blank" rel="noopener noreferrer">{item.title}</Link>
                        {' · '}{item.sourceMatch && item.titleMatch ? 'Same source and matching title' :
                          item.sourceMatch ? 'Same source' : 'Matching title'}
                      </li>)}
                    </Box>
                  ) : <Typography color="text.secondary">No matching items found.</Typography>}
                <FormControlLabel control={<Checkbox checked={confirmed} disabled={busy}
                  onChange={(event) => setConfirmed(event.target.checked)} />} label="I reviewed the title and item type" />
                {saveError && <Alert severity="error">
                  {saveError} {conflictId && <Link href={itemLink(conflictId)}>Open existing item</Link>}
                </Alert>}
                {savedId ? (
                  <Alert severity="success" action={<Button color="inherit" onClick={() => onOpenItem(savedId)}>Open saved item</Button>}>
                    Catalog draft saved.
                  </Alert>
                ) : (
                  <Box><Button variant="contained" type="submit" disabled={!canSave}>{saving ? 'Saving draft…' : 'Save draft'}</Button></Box>
                )}
              </Stack>
            </Paper>
          </Stack>
        </Box>
      )}
    </Stack>
  );
}

function WebsiteCoverPicker({ id, count, value, disabled, onChange }: {
  id: string;
  count: number;
  value: number | null;
  disabled: boolean;
  onChange: (value: number | null) => void;
}) {
  const [failed, setFailed] = useState<Set<number>>(() => new Set());
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack spacing={1}>
        <Typography variant="h6" component="h2">Cover</Typography>
        <Stack direction="row" gap={1} flexWrap="wrap">
          <Button variant={value === null ? 'contained' : 'outlined'} aria-pressed={value === null} disabled={disabled}
            onClick={() => onChange(null)}>No cover</Button>
          {Array.from({ length: count }, (_, index) => (
            <Button key={index} aria-label={'Cover candidate ' + (index + 1) + (failed.has(index) ? ' unavailable' : '')}
              aria-pressed={index === value} variant={index === value ? 'contained' : 'outlined'}
              disabled={disabled || failed.has(index)} onClick={() => onChange(index)}>
              {failed.has(index) ? 'Unavailable' : (
                <Box component="img" alt="" src={adminApi.websiteCoverUrl(id, index)} referrerPolicy="no-referrer" loading="lazy"
                  onError={() => {
                    setFailed((current) => new Set(current).add(index));
                    if (index === value) onChange(null);
                  }}
                  sx={{ display: 'block', width: 92, height: 92, objectFit: 'contain' }} />
              )}
            </Button>
          ))}
        </Stack>
      </Stack>
    </Paper>
  );
}
