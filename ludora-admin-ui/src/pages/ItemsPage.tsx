import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import AddIcon from '@mui/icons-material/Add';
import AutoFixHighIcon from '@mui/icons-material/AutoFixHigh';
import DeleteIcon from '@mui/icons-material/Delete';
import ImageSearchIcon from '@mui/icons-material/ImageSearch';
import SaveIcon from '@mui/icons-material/Save';
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Link,
  MenuItem,
  Paper,
  Stack,
  TextField,
  Tooltip,
  Typography
} from '@mui/material';
import { Fragment, type FormEvent, type MouseEvent, useEffect, useId, useRef, useState } from 'react';
import {
  adminApi,
  type AdminRecord,
  type ItemRelationshipInput,
  type ItemTaxonomy,
  type LocalCoverWorkflow,
  type PagedRows,
  type TableQuery,
  type UnlinkItemStoreItemsResult
} from '../api/client';
import { BggVersionPicker } from '../components/BggVersionPicker';
import { CATALOG_ITEM_SEARCH_LIMIT } from '../components/catalogItemSearch';
import { CoverFlatteningDialog, type CoverFlatteningRequest } from '../components/CoverFlatteningDialog';
import { DataTable, type DataTableColumn } from '../components/DataTable';
import { FloatingSuccessAlert } from '../components/FloatingSuccessAlert';
import { useInfiniteServerRows, useServerTableState } from '../components/useServerTableState';

type LoadState = 'loading' | 'ready' | 'error';
type ViewMode = 'form' | 'table';
type ItemDetailVariant = 'standard' | 'review';

const emptyItemTaxonomy: ItemTaxonomy = {
  categories: [],
  families: [],
  mechanics: []
};

type ItemDetailField = {
  gridColumn?: { md?: string; xs?: string };
  key: string;
  label: string;
  multiline?: boolean;
  readOnly?: boolean;
};

function field(record: AdminRecord, keys: string[], fallback = '-') {
  const value = keys.map((key) => record[key]).find((candidate) => candidate !== undefined && candidate !== null && candidate !== '');
  return value === undefined ? fallback : String(value);
}

function detailValue(record: AdminRecord, key: string) {
  const value = record[key];
  if (value === undefined || value === null) {
    return '';
  }
  if (Array.isArray(value) || typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

function textValue(record: AdminRecord, key: string) {
  return detailValue(record, key).trim();
}

function firstTextValue(record: AdminRecord, keys: string[]) {
  return keys.map((key) => textValue(record, key)).find((value) => value !== '') ?? '';
}

function stringListValue(record: AdminRecord, key: string) {
  const value = record[key];
  if (!Array.isArray(value)) {
    return [];
  }
  return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))];
}

function firstLinkedStoreDescription(storeItems: AdminRecord[]) {
  return storeItems.map((storeItem) => textValue(storeItem, 'description')).find((description) => description !== '') ?? '';
}

function normalizeItemName(value: string) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

function namedFormTextControl(form: HTMLFormElement, name: string) {
  const control = form.elements.namedItem(name);
  if (control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) {
    return control;
  }
  return null;
}

function numericField(record: AdminRecord, keys: string[]) {
  const value = field(record, keys, '');
  const numericValue = Number(value);
  return Number.isFinite(numericValue) ? numericValue : null;
}

function playersLabel(record: AdminRecord) {
  const minPlayers = field(record, ['min_players'], '');
  const maxPlayers = field(record, ['max_players'], '');
  if (minPlayers && maxPlayers) {
    return minPlayers === maxPlayers ? minPlayers : `${minPlayers}-${maxPlayers}`;
  }
  return minPlayers || maxPlayers || '-';
}

function minutesLabel(record: AdminRecord) {
  const minMinutes = field(record, ['min_minutes'], '');
  const maxMinutes = field(record, ['max_minutes'], '');
  if (minMinutes && maxMinutes) {
    return minMinutes === maxMinutes ? minMinutes : `${minMinutes}-${maxMinutes}`;
  }
  return minMinutes || maxMinutes || '-';
}

function bggLink(record: AdminRecord) {
  const bggUrl = field(record, ['bgg_url'], '');
  const bggId = field(record, ['bgg_id'], '');
  if (!bggUrl && !bggId) {
    return '-';
  }

  return (
    <Link href={bggUrl || `https://boardgamegeek.com/boardgame/${bggId}`} rel="noreferrer" target="_blank">
      {bggId || 'BGG'}
    </Link>
  );
}

const thumbnailSx = {
  bgcolor: 'grey.100',
  border: 1,
  borderColor: 'divider',
  borderRadius: 1,
  display: 'block',
  height: 44,
  objectFit: 'contain',
  width: 44
} as const;

function itemThumbnail(record: AdminRecord) {
  const imageUrl = field(record, ['image_url'], '');
  const itemName = field(record, ['canonical_name'], 'Item');
  if (!imageUrl) {
    return '-';
  }

  return (
    <Box
      alt={`${itemName} thumbnail`}
      component="img"
      src={imageUrl}
      sx={thumbnailSx}
    />
  );
}

function storeLabel(record: AdminRecord) {
  return field(record, ['store_name', 'store_domain', 'store_id']);
}

function storeListingLabel(record: AdminRecord) {
  const title = field(record, ['title'], 'Store item');
  const store = firstTextValue(record, ['store_name', 'store_domain']);
  return store ? `${title} at ${store}` : title;
}

function LinkedStoreItemThumbnail({ imageUrl, title }: { imageUrl: string; title: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return null;
  }

  return (
    <Box
      alt={`${title} store image`}
      component="img"
      loading="lazy"
      src={imageUrl}
      sx={{ ...thumbnailSx, flexShrink: 0 }}
      onError={() => setFailed(true)}
    />
  );
}

function linkedCandidateTitle(record: AdminRecord) {
  const id = field(record, ['id'], '');
  const imageUrl = textValue(record, 'image_url');
  const title = field(record, ['title'], 'Candidate');

  return (
    <Stack alignItems="center" direction="row" spacing={1} sx={{ overflowWrap: 'anywhere' }}>
      {imageUrl ? <LinkedStoreItemThumbnail key={imageUrl} imageUrl={imageUrl} title={title} /> : null}
      {id ? <Link href={`#listings?id=${encodeURIComponent(id)}`}>{title}</Link> : title}
    </Stack>
  );
}

function relatedItemFormLink(record: AdminRecord) {
  const id = field(record, ['related_item_id'], '');
  const name = field(record, ['related_item_name'], 'Related item');
  if (!id) {
    return name;
  }

  return <Link href={`#items?id=${encodeURIComponent(id)}`}>{name}</Link>;
}

const itemDetailFields: ItemDetailField[] = [
  { key: 'id', label: 'ID', readOnly: true },
  { gridColumn: { md: 'span 2' }, key: 'canonical_name', label: 'Canonical Name' },
  { gridColumn: { md: 'span 2' }, key: 'normalized_name', label: 'Normalized Name' },
  { gridColumn: { md: 'span 2' }, key: 'canonical_name_es', label: 'Canonical Name ES' },
  { gridColumn: { md: 'span 2' }, key: 'normalized_name_es', label: 'Normalized Name ES' },
  { gridColumn: { md: '1 / -1' }, key: 'short_description', label: 'Short Description' },
  { gridColumn: { md: '1 / -1' }, key: 'description', label: 'Description', multiline: true },
  { gridColumn: { md: '1 / -1' }, key: 'description_es', label: 'Description ES', multiline: true },
  { key: 'item_type', label: 'Item Type' },
  { key: 'is_accessory', label: 'Accessory', readOnly: true },
  { key: 'is_rpg', label: 'RPG', readOnly: true },
  { key: 'parent_item_id', label: 'Parent Item ID' },
  { key: 'bgg_id', label: 'BGG ID' },
  { gridColumn: { md: 'span 2' }, key: 'bgg_url', label: 'BGG URL' },
  { gridColumn: { md: 'span 2' }, key: 'source_website_url', label: 'Source website', readOnly: true },
  { key: 'bgg_last_sync_at', label: 'BGG Last Sync At', readOnly: true },
  { key: 'year_published', label: 'Year Published' },
  { key: 'rating', label: 'Rating' },
  { key: 'owned', label: 'BGG Owned', readOnly: true },
  { key: 'language_dependence', label: 'BGG Language Dependence', readOnly: true },
  { key: 'min_players', label: 'Min Players' },
  { key: 'max_players', label: 'Max Players' },
  { key: 'min_minutes', label: 'Min Minutes' },
  { key: 'max_minutes', label: 'Max Minutes' },
  { key: 'complexity', label: 'Complexity' },
  { key: 'min_age', label: 'Min Age' },
  { gridColumn: { md: 'span 2' }, key: 'image_url', label: 'Image URL' },
  { gridColumn: { md: 'span 2' }, key: 'image_url_es', label: 'Image URL ES' },
  { key: 'status', label: 'Status' },
  { key: 'created_at', label: 'Created At', readOnly: true },
  { key: 'updated_at', label: 'Updated At', readOnly: true }
];

const itemReviewDetailFields = itemDetailFields.filter((detailField) =>
  [
    'canonical_name',
    'normalized_name',
    'canonical_name_es',
    'normalized_name_es',
    'bgg_id',
    'short_description',
    'description',
    'description_es',
    'image_url',
    'image_url_es'
  ].includes(detailField.key)
);

function emptyItemsPage(query: TableQuery): Promise<PagedRows<AdminRecord>> {
  return Promise.resolve({
    page: query.page ?? 0,
    pageSize: query.pageSize ?? 0,
    rows: [],
    total: 0
  });
}

function fetchLinkedItemData(itemId: string) {
  return Promise.all([
    adminApi.getItemRelationships(itemId),
    adminApi.getItemStoreItems(itemId),
    adminApi.getItemTaxonomy(itemId)
  ]);
}

const itemColumns: DataTableColumn<AdminRecord>[] = [
  {
    filterValue: (row) => field(row, ['id']),
    id: 'id',
    label: 'ID',
    minWidth: 80,
    render: (row) => field(row, ['id']),
    sortValue: (row) => numericField(row, ['id']) ?? field(row, ['id'])
  },
  {
    filterable: false,
    id: 'image_url',
    label: 'Image',
    minWidth: 72,
    render: (row) => itemThumbnail(row),
    sortable: false
  },
  {
    filterValue: (row) => field(row, ['canonical_name']),
    id: 'canonical_name',
    label: 'Name',
    minWidth: 220,
    render: (row) => field(row, ['canonical_name']),
    sortValue: (row) => field(row, ['canonical_name'])
  },
  {
    filterValue: (row) => field(row, ['canonical_name_es']),
    id: 'canonical_name_es',
    label: 'Name ES',
    minWidth: 220,
    render: (row) => field(row, ['canonical_name_es']),
    sortValue: (row) => field(row, ['canonical_name_es'])
  },
  {
    filterValue: (row) => field(row, ['item_type']),
    id: 'item_type',
    label: 'Type',
    minWidth: 130,
    render: (row) => field(row, ['item_type']),
    sortValue: (row) => field(row, ['item_type'])
  },
  {
    filterable: false,
    id: 'is_rpg',
    label: 'RPG',
    minWidth: 80,
    render: (row) => {
      if (typeof row.is_rpg !== 'boolean') return '-';
      return row.is_rpg ? 'Yes' : 'No';
    },
    sortable: false
  },
  {
    filterValue: (row) => field(row, ['bgg_id']),
    id: 'bgg_id',
    label: 'BGG',
    minWidth: 100,
    render: (row) => bggLink(row),
    sortValue: (row) => numericField(row, ['bgg_id']) ?? field(row, ['bgg_id'])
  },
  {
    filterValue: (row) => field(row, ['year_published']),
    id: 'year_published',
    label: 'Year',
    minWidth: 90,
    render: (row) => field(row, ['year_published']),
    sortValue: (row) => numericField(row, ['year_published']) ?? field(row, ['year_published'])
  },
  {
    filterValue: (row) => field(row, ['rating']),
    id: 'rating',
    label: 'Rating',
    minWidth: 100,
    render: (row) => field(row, ['rating']),
    sortValue: (row) => numericField(row, ['rating']) ?? field(row, ['rating'])
  },
  {
    filterValue: (row) => playersLabel(row),
    id: 'players',
    label: 'Players',
    minWidth: 100,
    render: (row) => playersLabel(row),
    sortValue: (row) => numericField(row, ['min_players']) ?? playersLabel(row)
  },
  {
    filterValue: (row) => minutesLabel(row),
    id: 'min_minutes',
    label: 'Minutes',
    minWidth: 110,
    render: (row) => minutesLabel(row),
    sortValue: (row) => numericField(row, ['min_minutes']) ?? minutesLabel(row)
  },
  {
    filterValue: (row) => field(row, ['min_age']),
    id: 'min_age',
    label: 'Age',
    minWidth: 80,
    render: (row) => field(row, ['min_age']),
    sortValue: (row) => numericField(row, ['min_age']) ?? field(row, ['min_age'])
  },
  {
    filterValue: (row) => field(row, ['complexity']),
    id: 'complexity',
    label: 'Complexity',
    minWidth: 120,
    render: (row) => field(row, ['complexity']),
    sortValue: (row) => numericField(row, ['complexity']) ?? field(row, ['complexity'])
  },
  {
    filterValue: (row) => field(row, ['status']),
    id: 'status',
    label: 'Status',
    minWidth: 110,
    render: (row) => <Chip label={field(row, ['status'])} size="small" variant="outlined" />,
    sortValue: (row) => field(row, ['status'])
  },
  {
    filterValue: (row) => field(row, ['updated_at']),
    id: 'updated_at',
    label: 'Updated',
    minWidth: 190,
    render: (row) => field(row, ['updated_at']),
    sortValue: (row) => field(row, ['updated_at'])
  }
];

const baseLinkedCandidateColumns: DataTableColumn<AdminRecord>[] = [
  {
    filterValue: (row) => field(row, ['title']),
    id: 'title',
    label: 'Candidate',
    minWidth: 220,
    mobilePreview: true,
    render: (row) => linkedCandidateTitle(row),
    sortValue: (row) => field(row, ['title'])
  },
  {
    filterValue: (row) => storeLabel(row),
    id: 'store',
    label: 'Store',
    minWidth: 190,
    render: (row) => storeLabel(row),
    sortValue: (row) => storeLabel(row)
  },
  {
    filterValue: (row) => field(row, ['status']),
    id: 'status',
    label: 'Status',
    minWidth: 140,
    render: (row) => field(row, ['status']),
    sortValue: (row) => field(row, ['status'])
  },
  {
    filterValue: (row) => field(row, ['price', 'raw_price']),
    id: 'price',
    label: 'Price',
    minWidth: 110,
    render: (row) => field(row, ['price', 'raw_price']),
    sortValue: (row) => numericField(row, ['price']) ?? field(row, ['price', 'raw_price'])
  },
  {
    filterValue: (row) => field(row, ['store_active']),
    id: 'store_active',
    label: 'Item visibility',
    minWidth: 150,
    render: (row) => field(row, ['store_active'], '') === 'false' ? 'Hidden' : 'Visible',
    sortValue: (row) => field(row, ['store_active'])
  },
  {
    filterValue: (row) => field(row, ['availability']),
    id: 'availability',
    label: 'Product availability',
    minWidth: 140,
    render: (row) => field(row, ['availability']),
    sortValue: (row) => field(row, ['availability'])
  },
  {
    filterValue: (row) => field(row, ['language']),
    id: 'language',
    label: 'Language',
    minWidth: 110,
    render: (row) => field(row, ['language']),
    sortValue: (row) => field(row, ['language'])
  },
  {
    filterValue: (row) => field(row, ['last_updated']),
    id: 'last_updated',
    label: 'Updated',
    minWidth: 190,
    render: (row) => field(row, ['last_updated']),
    sortValue: (row) => field(row, ['last_updated'])
  }
];

function linkedCandidateColumns(onUnlink?: (row: AdminRecord) => void): DataTableColumn<AdminRecord>[] {
  if (!onUnlink) {
    return baseLinkedCandidateColumns;
  }

  return [
    ...baseLinkedCandidateColumns,
    {
      align: 'center',
      filterable: false,
      id: 'actions',
      label: 'Actions',
      mobilePreview: true,
      minWidth: 90,
      render: (row) => (
        <Button
          aria-label={`Unlink ${storeListingLabel(row)}`}
          color="error"
          disabled={!field(row, ['id'], '')}
          size="small"
          type="button"
          onClick={() => onUnlink(row)}
        >
          Unlink
        </Button>
      ),
      sortable: false
    }
  ];
}

type RelationshipChoice = {
  direction: NonNullable<ItemRelationshipInput['direction']>;
  label: string;
  link_type: 'extension' | 'implementation';
  value: string;
};

const relationshipChoices: RelationshipChoice[] = [
  { direction: 'outgoing', label: 'Extends', link_type: 'extension', value: 'extension_outgoing' },
  { direction: 'incoming', label: 'Extended by', link_type: 'extension', value: 'extension_incoming' },
  { direction: 'outgoing', label: 'Implements', link_type: 'implementation', value: 'implementation_outgoing' },
  { direction: 'incoming', label: 'Implemented by', link_type: 'implementation', value: 'implementation_incoming' }
];

const baseItemRelationshipColumns: DataTableColumn<AdminRecord>[] = [
  {
    filterValue: (row) => relationshipTypeLabel(row),
    id: 'relationship_type',
    label: 'Relationship Type',
    minWidth: 170,
    render: (row) => <Chip label={relationshipTypeLabel(row)} size="small" variant="outlined" />,
    sortValue: (row) => relationshipTypeLabel(row)
  },
  {
    filterValue: (row) => field(row, ['related_item_name']),
    id: 'related_item_name',
    label: 'Related Item',
    minWidth: 240,
    render: (row) => relatedItemFormLink(row),
    sortValue: (row) => field(row, ['related_item_name'])
  },
  {
    filterValue: (row) => field(row, ['related_item_id']),
    id: 'related_item_id',
    label: 'Related ID',
    minWidth: 110,
    render: (row) => field(row, ['related_item_id']),
    sortValue: (row) => numericField(row, ['related_item_id']) ?? field(row, ['related_item_id'])
  },
  {
    filterValue: (row) => field(row, ['created_at']),
    id: 'created_at',
    label: 'Created',
    minWidth: 190,
    render: (row) => field(row, ['created_at']),
    sortValue: (row) => field(row, ['created_at'])
  }
];

function itemRelationshipColumns({
  deletingRelationshipId,
  onDeleteRelationship
}: {
  deletingRelationshipId: string;
  onDeleteRelationship: (record: AdminRecord) => void;
}): DataTableColumn<AdminRecord>[] {
  return [
    ...baseItemRelationshipColumns,
    {
      align: 'center',
      filterable: false,
      id: 'actions',
      label: 'Actions',
      mobilePreview: true,
      minWidth: 90,
      render: (row) => (
        <RelationshipDeleteAction
          deletingRelationshipId={deletingRelationshipId}
          record={row}
          onDeleteRelationship={onDeleteRelationship}
        />
      ),
      sortable: false
    }
  ];
}

function RelationshipDeleteAction({
  deletingRelationshipId,
  onDeleteRelationship,
  record
}: {
  deletingRelationshipId: string;
  onDeleteRelationship: (record: AdminRecord) => void;
  record: AdminRecord;
}) {
  const relationshipId = field(record, ['id'], '');
  const relatedItemName = field(record, ['related_item_name'], 'relationship');
  const isDeleting = relationshipId !== '' && relationshipId === deletingRelationshipId;
  const isDisabled = !relationshipId || isDeleting;

  return (
    <Tooltip title="Delete relationship">
      <span>
        <IconButton
          aria-label={`Delete relationship ${relatedItemName}`}
          color="error"
          disabled={isDisabled}
          size="small"
          sx={{ p: 0.5 }}
          onClick={(event) => {
            event.stopPropagation();
            onDeleteRelationship(record);
          }}
        >
          {isDeleting ? <CircularProgress size={18} /> : <DeleteIcon fontSize="small" />}
        </IconButton>
      </span>
    </Tooltip>
  );
}

type ItemsPageProps = {
  detailOnly?: boolean;
  detailVariant?: ItemDetailVariant;
  onClearSelectedItemId?: () => void;
  onItemSaved?: (item: AdminRecord) => void;
  refreshToken?: number;
  selectedItemId?: string;
};

export function ItemsPage({
  detailOnly = false,
  detailVariant = 'standard',
  onClearSelectedItemId,
  onItemSaved,
  refreshToken = 0,
  selectedItemId
}: ItemsPageProps = {}) {
  const [detailState, setDetailState] = useState<LoadState>('ready');
  const [itemTaxonomy, setItemTaxonomy] = useState<ItemTaxonomy>(emptyItemTaxonomy);
  const [itemRelationships, setItemRelationships] = useState<AdminRecord[]>([]);
  const [linkedStoreItems, setLinkedStoreItems] = useState<AdminRecord[]>([]);
  const [relatedState, setRelatedState] = useState<LoadState>('ready');
  const [selectedItem, setSelectedItem] = useState<AdminRecord | null>(null);
  const [tableItemId, setTableItemId] = useState('');
  const [viewMode, setViewMode] = useState<ViewMode>('table');
  const [isAddingRelationship, setIsAddingRelationship] = useState(false);
  const [deletingRelationshipId, setDeletingRelationshipId] = useState('');
  const [isGeneratingDescription, setIsGeneratingDescription] = useState(false);
  const [isBggImportDialogOpen, setIsBggImportDialogOpen] = useState(false);
  const [isImportingBggItem, setIsImportingBggItem] = useState(false);
  const [bggImportId, setBggImportId] = useState('');
  const [bggImportError, setBggImportError] = useState('');
  const [localCoverWorkflow, setLocalCoverWorkflow] = useState<LocalCoverWorkflow | null>(null);
  const [localCoverWorkflowError, setLocalCoverWorkflowError] = useState('');
  const [relationshipError, setRelationshipError] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saveMessage, setSaveMessage] = useState('');
  const [startingItemCoverWorkflowId, setStartingItemCoverWorkflowId] = useState('');
  const [coverFlatteningRequest, setCoverFlatteningRequest] = useState<CoverFlatteningRequest | null>(null);
  const table = useServerTableState('canonical_name');
  const { hasMore, isLoadingMore, loadMore, rows, setRows, state, totalRows } = useInfiniteServerRows(
    table,
    detailOnly ? emptyItemsPage : adminApi.getItemsPage
  );
  const activeItemId = selectedItemId || tableItemId;

  useEffect(() => {
    setSelectedItem(null);
    setDetailState(activeItemId ? 'loading' : 'ready');
    setItemTaxonomy(emptyItemTaxonomy);
    setItemRelationships([]);
    setLinkedStoreItems([]);
    setRelatedState(activeItemId ? 'loading' : 'ready');
    setRelationshipError('');
    setDeletingRelationshipId('');
    setLocalCoverWorkflow(null);
    setLocalCoverWorkflowError('');
    setIsDeleting(false);
    setSaveError('');
    setSaveMessage('');
    setStartingItemCoverWorkflowId('');
    setViewMode(activeItemId ? 'form' : 'table');
    if (!activeItemId) {
      return;
    }
    if (selectedItemId) {
      setTableItemId('');
    }

    let ignore = false;
    const itemRequest = adminApi.getItem(activeItemId);
    const linkedDataRequest = fetchLinkedItemData(activeItemId)
      .then(([relationships, storeItems, taxonomy]) => {
        if (!ignore) {
          setItemRelationships(relationships);
          setLinkedStoreItems(storeItems);
          setItemTaxonomy(taxonomy);
          setRelatedState('ready');
        }
      })
      .catch((error) => {
        if (!ignore) {
          setRelatedState('error');
        }
        if (selectedItemId) {
          throw error;
        }
      });

    const detailRequest = selectedItemId
      ? Promise.all([itemRequest, linkedDataRequest]).then(([item]) => item)
      : itemRequest;
    detailRequest
      .then((item) => {
        if (!ignore) {
          setSelectedItem(item);
          setDetailState('ready');
        }
      })
      .catch(() => {
        if (!ignore) {
          setDetailState('error');
        }
      });

    return () => {
      ignore = true;
    };
  }, [activeItemId, refreshToken, selectedItemId]);

  function handleBackToItems() {
    setTableItemId('');
    setSelectedItem(null);
    setDetailState('ready');
    setItemTaxonomy(emptyItemTaxonomy);
    setItemRelationships([]);
    setLinkedStoreItems([]);
    setRelatedState('ready');
    setRelationshipError('');
    setDeletingRelationshipId('');
    setLocalCoverWorkflow(null);
    setLocalCoverWorkflowError('');
    setSaveError('');
    setSaveMessage('');
    setStartingItemCoverWorkflowId('');
    setViewMode('table');
    onClearSelectedItemId?.();
  }

  async function handleSaveItem(input: AdminRecord) {
    if (!selectedItem) {
      return;
    }

    const itemId = field(selectedItem, ['id'], '');
    setIsSaving(true);
    setSaveError('');
    setSaveMessage('');

    try {
      const savedItem = await adminApi.updateItem(itemId, input);
      setRows((currentRows) => currentRows.map((row, index) => (field(row, ['id'], String(index)) === itemId ? savedItem : row)));
      setSelectedItem(savedItem);
      setSaveMessage('Item saved.');
      onItemSaved?.(savedItem);
    } catch {
      setSaveError('Item could not be saved.');
    } finally {
      setIsSaving(false);
    }
  }

  async function handleGenerateSpanishDescription(input: AdminRecord) {
    if (!selectedItem) {
      return;
    }

    const itemId = field(selectedItem, ['id'], '');
    const itemName = firstTextValue(input, ['canonical_name_es', 'canonical_name']);
    const itemDescription = textValue(input, 'description');
    const storeItemDescription = firstLinkedStoreDescription(linkedStoreItems);

    if (!itemId || !itemName || (!itemDescription && !storeItemDescription)) {
      return;
    }

    setIsGeneratingDescription(true);
    setSaveError('');
    setSaveMessage('');

    try {
      const generated = await adminApi.generateDescription({
        boardgame_name: itemName,
        description_1: itemDescription,
        description_2: storeItemDescription
      });
      const savedItem = await adminApi.updateItem(itemId, {
        ...input,
        description_es: generated.description_es,
        generated_short_description: generated.short_description
      });

      setRows((currentRows) => currentRows.map((row, index) => (field(row, ['id'], String(index)) === itemId ? savedItem : row)));
      setSelectedItem(savedItem);
      setSaveMessage('Spanish item description saved.');
    } catch {
      setSaveError('Spanish item description could not be saved.');
    } finally {
      setIsGeneratingDescription(false);
    }
  }

  async function loadLinkedItemData(itemId: string) {
    setItemTaxonomy(emptyItemTaxonomy);
    setItemRelationships([]);
    setLinkedStoreItems([]);
    setRelationshipError('');
    setDeletingRelationshipId('');
    setStartingItemCoverWorkflowId('');
    setRelatedState('loading');

    try {
      const [relationships, storeItems, taxonomy] = await fetchLinkedItemData(itemId);
      setItemRelationships(relationships);
      setLinkedStoreItems(storeItems);
      setItemTaxonomy(taxonomy);
      setRelatedState('ready');
    } catch {
      setRelatedState('error');
    }
  }

  async function handleCreateRelationship(input: ItemRelationshipInput): Promise<boolean> {
    if (!selectedItem) {
      return false;
    }

    const itemId = field(selectedItem, ['id'], '');
    setIsAddingRelationship(true);
    setRelationshipError('');
    setSaveMessage('');

    try {
      const createdRelationship = await adminApi.createItemRelationship(itemId, input);
      setItemRelationships((currentRelationships) =>
        upsertRecordById(
          currentRelationships.filter((relationship) => !isReciprocalRelationship(relationship, createdRelationship)),
          createdRelationship
        )
      );
      if (field(createdRelationship, ['link_type']) === 'implementation' && field(createdRelationship, ['direction']) === 'outgoing') {
        try {
          setItemTaxonomy(await adminApi.getItemTaxonomy(itemId));
        } catch {
          // The relationship was saved; keep the form success path even if the follow-up refresh fails.
        }
      }
      setSaveMessage('Relationship added.');
      return true;
    } catch {
      setRelationshipError('Relationship could not be added.');
      return false;
    } finally {
      setIsAddingRelationship(false);
    }
  }

  async function handleDeleteRelationship(record: AdminRecord) {
    if (!selectedItem) {
      return;
    }

    const itemId = field(selectedItem, ['id'], '');
    const relationshipId = field(record, ['id'], '');
    if (!itemId || !relationshipId) {
      return;
    }

    setDeletingRelationshipId(relationshipId);
    setRelationshipError('');
    setSaveMessage('');

    try {
      await adminApi.deleteItemRelationship(itemId, relationshipId);
      setItemRelationships((currentRelationships) =>
        currentRelationships.filter((relationship, index) => field(relationship, ['id'], String(index)) !== relationshipId)
      );
      setSaveMessage('Relationship deleted.');
    } catch {
      setRelationshipError('Relationship could not be deleted.');
    } finally {
      setDeletingRelationshipId('');
    }
  }

  async function handleStartItemLocalCoverWorkflow(item: AdminRecord) {
    const itemId = field(item, ['id'], '');
    if (!itemId) {
      return;
    }

    setStartingItemCoverWorkflowId(itemId);
    setLocalCoverWorkflow(null);
    setLocalCoverWorkflowError('');
    setSaveMessage('');

    try {
      const workflow = await adminApi.startItemLocalCoverWorkflow(itemId);
      setLocalCoverWorkflow(workflow);
    } catch {
      setLocalCoverWorkflowError('Cover workflow could not be started.');
    } finally {
      setStartingItemCoverWorkflowId('');
    }
  }

  async function handleDeleteItem() {
    if (!selectedItem || isDeleting) {
      return false;
    }

    const itemId = field(selectedItem, ['id'], '');
    setIsDeleting(true);
    setSaveError('');
    setSaveMessage('');

    try {
      await adminApi.deleteItem(itemId);
      setRows((currentRows) => currentRows.filter((row, index) => field(row, ['id'], String(index)) !== itemId));
      handleBackToItems();
      table.refresh();
      return true;
    } catch {
      setSaveError('Item could not be deleted.');
      return false;
    } finally {
      setIsDeleting(false);
    }
  }

  async function handleUnlinkStoreItems(itemId: string) {
    const result = await adminApi.unlinkItemStoreItems(itemId);
    // A completed request must not clear the links loaded for a different item.
    setLinkedStoreItems((current) => (current === linkedStoreItems ? [] : current));
    return result;
  }

  async function handleUnlinkStoreItem(itemId: string, storeItemId: string) {
    await adminApi.unlinkItemStoreItem(itemId, storeItemId);
    setLinkedStoreItems((current) => {
      const remaining = current.filter((row) =>
        field(row, ['id'], '') !== storeItemId || field(row, ['item_id'], '') !== itemId
      );
      return remaining.length === current.length ? current : remaining;
    });
  }

  function handleStartItemCoverFlattening(item: AdminRecord) {
    const itemId = field(item, ['id'], '');
    const sources = [
      { field: 'image_url' as const, url: field(item, ['image_url'], '') },
      { field: 'image_url_es' as const, url: field(item, ['image_url_es'], '') }
    ].filter((source) => source.url);
    if (!itemId || sources.length === 0) {
      return;
    }
    setCoverFlatteningRequest({
      id: itemId,
      kind: 'item',
      sources,
      title: field(item, ['canonical_name_es', 'canonical_name'], 'Item')
    });
  }

  async function handleImportBggItem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const bggId = bggImportId.trim();
    if (!/^\d+$/.test(bggId) || Number(bggId) <= 0) {
      setBggImportError('BGG ID must be a positive integer.');
      return;
    }

    setIsImportingBggItem(true);
    setBggImportError('');
    setSaveMessage('');

    try {
      const importedItem = await adminApi.importItemFromBggId(bggId);
      const itemId = field(importedItem, ['id'], '');
      if (!itemId) {
        throw new Error('The imported item did not include an ID.');
      }

      setRows((currentRows) => upsertRecordById(currentRows, importedItem));
      setSelectedItem(importedItem);
      setDetailState('ready');
      setViewMode('form');
      setIsBggImportDialogOpen(false);
      setBggImportId('');
      setSaveMessage('Item imported from BGG.');
      table.refresh();
      await loadLinkedItemData(itemId);
    } catch (error) {
      setBggImportError(error instanceof Error ? error.message : 'Item could not be imported from BGG.');
    } finally {
      setIsImportingBggItem(false);
    }
  }

  return (
    <Stack spacing={2}>
      {!detailOnly ? (
        <Stack
          alignItems={{ sm: 'center', xs: 'stretch' }}
          direction={{ sm: 'row', xs: 'column' }}
          justifyContent="space-between"
          spacing={1.5}
        >
          <Box>
            <Typography variant="h5" sx={{ fontSize: '1.25rem', fontWeight: 700 }}>
              Items
            </Typography>
            <Typography color="text.secondary" variant="body2">
              Curated catalog items available to the platform.
            </Typography>
          </Box>
          {viewMode === 'table' ? (
            <Button
              disabled={isImportingBggItem}
              startIcon={isImportingBggItem ? <CircularProgress size={18} /> : <AddIcon />}
              type="button"
              variant="contained"
              onClick={() => {
                setBggImportError('');
                setIsBggImportDialogOpen(true);
              }}
            >
              {isImportingBggItem ? 'Importing...' : 'Import item from BGG'}
            </Button>
          ) : null}
          {viewMode === 'form' && detailState !== 'ready' ? (
            <Button onClick={handleBackToItems} startIcon={<ArrowBackIcon />} type="button" variant="outlined">
              Back to Items
            </Button>
          ) : null}
        </Stack>
      ) : null}

      <Dialog
        fullWidth
        maxWidth="xs"
        open={isBggImportDialogOpen}
        onClose={() => {
          if (!isImportingBggItem) {
            setIsBggImportDialogOpen(false);
            setBggImportError('');
          }
        }}
      >
        <Box component="form" onSubmit={handleImportBggItem}>
          <DialogTitle>Import Item from BGG</DialogTitle>
          <DialogContent>
            <Typography color="text.secondary" variant="body2" sx={{ mb: 1 }}>
              Enter the BoardGameGeek ID. Existing catalog items with the same BGG ID may be refreshed.
            </Typography>
            {bggImportError ? <Alert severity="error" sx={{ mb: 1 }}>{bggImportError}</Alert> : null}
            <TextField
              autoFocus
              disabled={isImportingBggItem}
              fullWidth
              inputProps={{ inputMode: 'numeric' }}
              label="BGG ID"
              margin="dense"
              value={bggImportId}
              onChange={(event) => {
                setBggImportId(event.target.value);
                setBggImportError('');
              }}
            />
          </DialogContent>
          <DialogActions>
            <Button
              disabled={isImportingBggItem}
              type="button"
              onClick={() => {
                setIsBggImportDialogOpen(false);
                setBggImportError('');
              }}
            >
              Cancel
            </Button>
            <Button
              disabled={!bggImportId.trim() || isImportingBggItem}
              startIcon={isImportingBggItem ? <CircularProgress color="inherit" size={18} /> : undefined}
              type="submit"
              variant="contained"
            >
              {isImportingBggItem ? 'Importing...' : 'Import Item'}
            </Button>
          </DialogActions>
        </Box>
      </Dialog>

      {!detailOnly && state === 'loading' && viewMode === 'table' ? (
        <Stack alignItems="center" direction="row" spacing={1.5}>
          <CircularProgress size={18} />
          <Typography variant="body2">Loading items</Typography>
        </Stack>
      ) : null}

      {detailState === 'loading' && viewMode === 'form' ? (
        <Stack alignItems="center" direction="row" spacing={1.5}>
          <CircularProgress size={18} />
          <Typography variant="body2">Loading item</Typography>
        </Stack>
      ) : null}

      {!detailOnly && state === 'error' && viewMode === 'table' ? <Alert severity="error">Items could not be loaded.</Alert> : null}
      {detailState === 'error' && viewMode === 'form' ? <Alert severity="error">Item could not be loaded.</Alert> : null}
      <FloatingSuccessAlert message={saveMessage} onClose={() => setSaveMessage('')} />
      <CoverFlatteningDialog
        request={coverFlatteningRequest}
        onAccepted={(result) => {
          setCoverFlatteningRequest(null);
          setSelectedItem((currentItem) => currentItem ? { ...currentItem, [result.target_field]: result.public_url } : currentItem);
          setRows((currentRows) =>
            currentRows.map((row) =>
              field(row, ['id'], '') === String(result.item_id)
                ? { ...row, [result.target_field]: result.public_url }
                : row
            )
          );
          setSaveMessage(`Flattened cover saved as ${result.target_field === 'image_url' ? 'image' : 'Spanish image'}.`);
        }}
        onClose={() => setCoverFlatteningRequest(null)}
      />

      {detailState === 'ready' && viewMode === 'form' && selectedItem ? (
        <ItemForm
          detailVariant={detailVariant}
          deletingRelationshipId={deletingRelationshipId}
          isAddingRelationship={isAddingRelationship}
          isDeleting={isDeleting}
          isGeneratingDescription={isGeneratingDescription}
          isSaving={isSaving}
          item={selectedItem}
          itemRelationships={itemRelationships}
          itemTaxonomy={itemTaxonomy}
          linkedStoreItems={linkedStoreItems}
          localCoverWorkflow={localCoverWorkflow}
          localCoverWorkflowError={localCoverWorkflowError}
          onBack={handleBackToItems}
          onCreateRelationship={handleCreateRelationship}
          onDelete={handleDeleteItem}
          onDeleteRelationship={handleDeleteRelationship}
          onGenerateSpanishDescription={handleGenerateSpanishDescription}
          onSave={handleSaveItem}
          onStartItemCoverFlattening={handleStartItemCoverFlattening}
          onStartItemLocalCoverWorkflow={handleStartItemLocalCoverWorkflow}
          onUnlinkStoreItem={handleUnlinkStoreItem}
          onUnlinkStoreItems={handleUnlinkStoreItems}
          relatedState={relatedState}
          relationshipError={relationshipError}
          saveError={saveError}
          startingItemCoverWorkflowId={startingItemCoverWorkflowId}
        />
      ) : null}

      {!detailOnly && state === 'ready' && viewMode === 'table' ? (
        <DataTable
          ariaLabel="Items"
          columns={itemColumns}
          getRowKey={(row, index) => field(row, ['id'], String(index))}
          mobileActionLabel={(row) => `Open ${field(row, ['canonical_name'], 'item')}`}
          minWidth={1410}
          onRowDoubleClick={(row) => setTableItemId(field(row, ['id'], ''))}
          serverSide
          tableState={table.tableState}
          onTableStateChange={table.handleTableStateChange}
          infiniteScroll={{
            hasMore,
            isLoading: isLoadingMore,
            loadedCount: rows.length,
            onLoadMore: loadMore,
            totalCount: totalRows
          }}
          rows={rows}
        />
      ) : null}
    </Stack>
  );
}

function ItemForm({
  detailVariant,
  deletingRelationshipId,
  isAddingRelationship,
  isDeleting,
  isGeneratingDescription,
  isSaving,
  item,
  itemRelationships,
  itemTaxonomy,
  linkedStoreItems,
  localCoverWorkflow,
  localCoverWorkflowError,
  onBack,
  onCreateRelationship,
  onDelete,
  onDeleteRelationship,
  onGenerateSpanishDescription,
  onSave,
  onStartItemCoverFlattening,
  onStartItemLocalCoverWorkflow,
  onUnlinkStoreItem,
  onUnlinkStoreItems,
  relatedState,
  relationshipError,
  saveError,
  startingItemCoverWorkflowId
}: {
  detailVariant: ItemDetailVariant;
  deletingRelationshipId: string;
  isAddingRelationship: boolean;
  isDeleting: boolean;
  isGeneratingDescription: boolean;
  isSaving: boolean;
  item: AdminRecord;
  itemRelationships: AdminRecord[];
  itemTaxonomy: ItemTaxonomy;
  linkedStoreItems: AdminRecord[];
  localCoverWorkflow: LocalCoverWorkflow | null;
  localCoverWorkflowError: string;
  onBack: () => void;
  onCreateRelationship: (input: ItemRelationshipInput) => Promise<boolean>;
  onDelete: () => Promise<boolean>;
  onDeleteRelationship: (record: AdminRecord) => void;
  onGenerateSpanishDescription: (input: AdminRecord) => void;
  onSave: (input: AdminRecord) => void;
  onStartItemCoverFlattening: (item: AdminRecord) => void;
  onStartItemLocalCoverWorkflow: (item: AdminRecord) => void;
  onUnlinkStoreItem: (itemId: string, storeItemId: string) => Promise<void>;
  onUnlinkStoreItems: (itemId: string) => Promise<UnlinkItemStoreItemsResult>;
  relatedState: LoadState;
  relationshipError: string;
  saveError: string;
  startingItemCoverWorkflowId: string;
}) {
  const title = field(item, ['canonical_name'], 'Item');
  const itemId = field(item, ['id'], '');
  const imageUrl = field(item, ['image_url'], '');
  const imageUrlEs = field(item, ['image_url_es'], '');
  const bggId = textValue(item, 'bgg_id');
  const bggUrl = field(item, ['bgg_url'], '') || (bggId ? `https://boardgamegeek.com/boardgame/${encodeURIComponent(bggId)}` : '');
  const bggAlternateNames = stringListValue(item, 'bgg_alternate_names');
  const canonicalNameEs = detailValue(item, 'canonical_name_es');
  const editableDetailFields = detailVariant === 'review' ? itemReviewDetailFields : itemDetailFields;
  const detailFields = item.is_version === true
    ? editableDetailFields.map((field) =>
        field.key === 'bgg_id' || field.key === 'bgg_url' ? { ...field, readOnly: true } : field)
    : editableDetailFields;
  const formKey = [...detailFields.map((detailField) => detailValue(item, detailField.key)), ...bggAlternateNames].join('\u001f');
  const formRef = useRef<HTMLFormElement>(null);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const hasSourceDescriptions = Boolean(textValue(item, 'description') || firstLinkedStoreDescription(linkedStoreItems));
  const canGenerateDescription = hasSourceDescriptions && !isDeleting && !isGeneratingDescription && !isSaving;
  const isStartingItemCoverWorkflow = Boolean(itemId && itemId === startingItemCoverWorkflowId);
  const canStartItemCoverWorkflow = Boolean(itemId && imageUrl && !isDeleting && !isStartingItemCoverWorkflow);
  const canFlattenItemCover = Boolean(itemId && !isDeleting && (imageUrl || imageUrlEs));

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isDeleting) {
      return;
    }
    onSave(inputFromForm(new FormData(event.currentTarget), detailFields, item));
  }

  async function handleConfirmDelete() {
    if (await onDelete()) {
      setIsDeleteDialogOpen(false);
    }
  }

  function handleGenerateDescription(event: MouseEvent<HTMLButtonElement>) {
    const form = event.currentTarget.form;
    if (!form) {
      return;
    }

    onGenerateSpanishDescription(inputFromForm(new FormData(form), detailFields, item));
  }

  function handleGenerateSpanishNormalizedName(event: MouseEvent<HTMLButtonElement>) {
    const form = event.currentTarget.form;
    if (!form) {
      return;
    }

    populateSpanishNormalizedName(form, namedFormTextControl(form, 'canonical_name_es')?.value ?? '');
  }

  function populateSpanishNormalizedName(form: HTMLFormElement, canonicalName: string) {
    const canonicalNameEsInput = namedFormTextControl(form, 'canonical_name_es');
    const normalizedNameEsInput = namedFormTextControl(form, 'normalized_name_es');
    if (!canonicalNameEsInput || !normalizedNameEsInput) {
      return;
    }

    normalizedNameEsInput.value = normalizeItemName(canonicalName);
    normalizedNameEsInput.dispatchEvent(new Event('input', { bubbles: true }));
    normalizedNameEsInput.dispatchEvent(new Event('change', { bubbles: true }));
  }

  return (
    <Stack spacing={2}>
      <Paper component="section" variant="outlined" sx={{ p: 2 }}>
        <Stack component="form" key={formKey} ref={formRef} spacing={2} onSubmit={handleSubmit}>
          <Stack alignItems="flex-start" direction={{ sm: 'row', xs: 'column' }} justifyContent="space-between" spacing={1.5}>
            <Box>
              <Typography variant="h6" sx={{ fontWeight: 700 }}>
                {detailVariant === 'review' ? 'Linked Item Details' : 'Item Details'}
              </Typography>
              <Typography color="text.secondary" variant="body2">
                {title}
              </Typography>
            </Box>
            <Stack direction={{ sm: 'row', xs: 'column' }} spacing={1} sx={{ width: { sm: 'auto', xs: '100%' } }}>
              {detailVariant === 'standard' ? (
                <>
                  <Tooltip title={canStartItemCoverWorkflow ? 'Start cover workflow from item image' : 'Requires an item image'}>
                    <Box component="span" sx={{ display: 'block', width: { sm: 'auto', xs: '100%' } }}>
                      <Button
                        aria-label={`Start cover workflow from item image for ${title}`}
                        disabled={!canStartItemCoverWorkflow}
                        startIcon={isStartingItemCoverWorkflow ? <CircularProgress size={18} /> : <ImageSearchIcon />}
                        sx={{ width: { sm: 'auto', xs: '100%' } }}
                        type="button"
                        variant="outlined"
                        onClick={() => onStartItemLocalCoverWorkflow(item)}
                      >
                        {isStartingItemCoverWorkflow ? 'Starting...' : 'Start cover workflow'}
                      </Button>
                    </Box>
                  </Tooltip>
                  <Tooltip title={canFlattenItemCover ? 'Flatten an item cover image' : 'Requires an item image'}>
                    <Box component="span" sx={{ display: 'block', width: { sm: 'auto', xs: '100%' } }}>
                      <Button
                        aria-label={`Flatten cover for ${title}`}
                        disabled={!canFlattenItemCover}
                        startIcon={<AutoFixHighIcon />}
                        sx={{ width: { sm: 'auto', xs: '100%' } }}
                        type="button"
                        variant="outlined"
                        onClick={() => onStartItemCoverFlattening(item)}
                      >
                        Flatten cover
                      </Button>
                    </Box>
                  </Tooltip>
                </>
              ) : null}
              <Button disabled={isDeleting || isSaving} startIcon={<SaveIcon />} type="submit" variant="contained">
                {isSaving ? 'Saving...' : 'Save Item'}
              </Button>
              {detailVariant === 'standard' ? (
                <>
                  <Button disabled={isDeleting} startIcon={<ArrowBackIcon />} type="button" variant="outlined" onClick={onBack}>
                    Back to Items
                  </Button>
                  <Button
                    color="error"
                    disabled={isDeleting || isSaving}
                    startIcon={isDeleting ? <CircularProgress color="inherit" size={18} /> : <DeleteIcon />}
                    type="button"
                    variant="outlined"
                    onClick={() => setIsDeleteDialogOpen(true)}
                  >
                    {isDeleting ? 'Deleting...' : 'Delete Item'}
                  </Button>
                </>
              ) : null}
            </Stack>
          </Stack>

          {saveError ? <Alert severity="error">{saveError}</Alert> : null}
          {localCoverWorkflowError ? <Alert severity="error">{localCoverWorkflowError}</Alert> : null}
          {localCoverWorkflow ? (
            <Alert severity="success">
              <Stack spacing={0.5}>
                <Typography variant="body2">Cover workflow started for {localCoverWorkflow.filename}.</Typography>
                <Typography variant="body2">Save the edited cover to one of:</Typography>
                {(localCoverWorkflow.expected_paths?.length ? localCoverWorkflow.expected_paths : [localCoverWorkflow.expected_path]).map(
                  (expectedPath) => (
                    <Typography component="code" key={expectedPath} sx={{ fontFamily: 'monospace', overflowWrap: 'anywhere' }} variant="body2">
                      {expectedPath}
                    </Typography>
                  )
                )}
              </Stack>
            </Alert>
          ) : null}

          <Stack alignItems={{ md: 'flex-start', xs: 'stretch' }} direction={{ md: 'row', xs: 'column' }} spacing={2}>
            {imageUrl || imageUrlEs ? (
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1.5 }}>
                {imageUrl ? (
                  <Box
                    alt={`${title} item image`}
                    component="img"
                    src={imageUrl}
                    sx={{
                      bgcolor: 'grey.100',
                      border: 1,
                      borderColor: 'divider',
                      borderRadius: 1,
                      height: 180,
                      objectFit: 'contain',
                      width: 180
                    }}
                  />
                ) : null}
                {imageUrlEs ? (
                  <Box
                    alt={`${title} Spanish item image`}
                    component="img"
                    src={imageUrlEs}
                    sx={{
                      bgcolor: 'grey.100',
                      border: 1,
                      borderColor: 'divider',
                      borderRadius: 1,
                      height: 180,
                      objectFit: 'contain',
                      width: 180
                    }}
                  />
                ) : null}
              </Box>
            ) : null}

            <Stack spacing={1}>
              {bggUrl ? (
                <Link href={bggUrl} rel="noreferrer" target="_blank">
                  Open BGG page
                </Link>
              ) : null}
              {imageUrl ? (
                <Link href={imageUrl} rel="noreferrer" target="_blank">
                  Open image
                </Link>
              ) : null}
              {imageUrlEs ? (
                <Link href={imageUrlEs} rel="noreferrer" target="_blank">
                  Open Spanish image
                </Link>
              ) : null}
            </Stack>
          </Stack>

          {item.is_version === false && item.is_rpg !== true && /^\d+$/.test(bggId) && Number(bggId) > 0 ? (
            <BggVersionPicker key={`${item.id}:${bggId}`} itemId={String(item.id)} parentBggId={Number(bggId)} />
          ) : null}

          <Box
            sx={{
              display: 'grid',
              gap: 2,
              gridTemplateColumns: {
                md: 'repeat(2, minmax(0, 1fr))',
                xs: '1fr'
              }
            }}
          >
            {detailFields.map((detailField) => (
              <Fragment key={detailField.key}>
                {detailField.key === 'description' ? (
                  <Box sx={{ gridColumn: { md: '1 / -1' } }}>
                    <Button
                      disabled={!canGenerateDescription}
                      startIcon={isGeneratingDescription ? <CircularProgress size={16} /> : <AutoFixHighIcon />}
                      type="button"
                      variant="outlined"
                      onClick={handleGenerateDescription}
                    >
                      {isGeneratingDescription ? 'Generating Spanish description...' : 'Generate Spanish item description'}
                    </Button>
                  </Box>
                ) : null}
                {detailField.key === 'canonical_name_es' ? (
                  <Box
                    sx={{
                      alignItems: 'flex-start',
                      display: 'flex',
                      gap: 1,
                      gridColumn: detailField.gridColumn
                    }}
                  >
                    {bggId && item.is_version !== true ? (
                      <Autocomplete
                        clearOnBlur={false}
                        defaultValue={canonicalNameEs}
                        forcePopupIcon
                        freeSolo
                        options={bggAlternateNames}
                        onChange={(_event, selectedName, reason) => {
                          if (
                            (reason === 'selectOption' || reason === 'createOption') &&
                            typeof selectedName === 'string' &&
                            formRef.current
                          ) {
                            populateSpanishNormalizedName(formRef.current, selectedName);
                          }
                        }}
                        renderInput={(params) => (
                          <TextField
                            {...params}
                            fullWidth
                            helperText={
                              bggAlternateNames.length
                                ? 'Choose a cached BGG alternate name or type any name.'
                                : 'No alternate names found in the BGG cache. You can type any name.'
                            }
                            label={detailField.label}
                            name={detailField.key}
                          />
                        )}
                        sx={{ flex: 1, minWidth: 0 }}
                      />
                    ) : (
                      <TextField
                        defaultValue={canonicalNameEs}
                        fullWidth
                        InputProps={{ readOnly: detailField.readOnly }}
                        label={detailField.label}
                        minRows={detailField.multiline ? 4 : undefined}
                        multiline={detailField.multiline}
                        name={detailField.readOnly ? undefined : detailField.key}
                        sx={{ flex: 1, minWidth: 0 }}
                      />
                    )}
                    <Tooltip title="Generate normalized Spanish name">
                      <span>
                        <IconButton
                          aria-label="Generate normalized Spanish name"
                          disabled={isDeleting || isSaving}
                          size="small"
                          sx={{ mt: 1, p: 0.75 }}
                          type="button"
                          onClick={handleGenerateSpanishNormalizedName}
                        >
                          <AutoFixHighIcon fontSize="small" />
                        </IconButton>
                      </span>
                    </Tooltip>
                  </Box>
                ) : (
                  <TextField
                    defaultValue={detailValue(item, detailField.key)}
                    fullWidth
                    InputProps={{ readOnly: detailField.readOnly || (detailField.key === 'short_description' && isGeneratingDescription) }}
                    label={detailField.label}
                    minRows={detailField.multiline ? 4 : undefined}
                    multiline={detailField.multiline}
                    name={detailField.readOnly ? undefined : detailField.key}
                    sx={{ gridColumn: detailField.gridColumn }}
                  />
                )}
              </Fragment>
            ))}
          </Box>
        </Stack>
      </Paper>

      <Dialog fullWidth maxWidth="sm" open={isDeleteDialogOpen} onClose={() => !isDeleting && setIsDeleteDialogOpen(false)}>
        <DialogTitle>Delete Item</DialogTitle>
        <DialogContent>
          <Typography>
            Delete “{title}”? Every associated store item will be unlinked and returned to PENDING, and additional-item links
            will be removed before this catalog item is permanently deleted. The store items themselves will not be deleted.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button disabled={isDeleting} type="button" onClick={() => setIsDeleteDialogOpen(false)}>
            Cancel
          </Button>
          <Button color="error" disabled={isDeleting} type="button" variant="contained" onClick={handleConfirmDelete}>
            {isDeleting ? 'Deleting...' : 'Delete Item'}
          </Button>
        </DialogActions>
      </Dialog>

      <ItemRelations
        key={itemId}
        deletingRelationshipId={deletingRelationshipId}
        isAddingRelationship={isAddingRelationship}
        itemId={itemId}
        itemRelationships={itemRelationships}
        itemTitle={title}
        onCreateRelationship={onCreateRelationship}
        onDeleteRelationship={onDeleteRelationship}
        relationshipError={relationshipError}
        state={relatedState}
        storeItems={linkedStoreItems}
        taxonomy={itemTaxonomy}
        unlinkActions={detailVariant === 'standard' && itemId ? {
          all: () => onUnlinkStoreItems(itemId),
          one: (storeItemId) => onUnlinkStoreItem(itemId, storeItemId)
        } : undefined}
      />
    </Stack>
  );
}

type UnlinkTarget = 'all' | { storeItemId: string; label: string };
type UnlinkState =
  | { status: 'idle' | 'empty' }
  | { status: 'confirm' | 'unlinking' | 'error' | 'unlinked'; target: UnlinkTarget };

function ItemRelations({
  deletingRelationshipId,
  isAddingRelationship,
  itemId,
  itemRelationships,
  itemTitle,
  onCreateRelationship,
  onDeleteRelationship,
  relationshipError,
  state,
  storeItems,
  taxonomy,
  unlinkActions
}: {
  deletingRelationshipId: string;
  isAddingRelationship: boolean;
  itemId: string;
  itemRelationships: AdminRecord[];
  itemTitle: string;
  onCreateRelationship: (input: ItemRelationshipInput) => Promise<boolean>;
  onDeleteRelationship: (record: AdminRecord) => void;
  relationshipError: string;
  state: LoadState;
  storeItems: AdminRecord[];
  taxonomy: ItemTaxonomy;
  unlinkActions?: {
    all: () => Promise<UnlinkItemStoreItemsResult>;
    one: (storeItemId: string) => Promise<void>;
  };
}) {
  const [unlinkState, setUnlinkState] = useState<UnlinkState>({ status: 'idle' });
  const unlinkDescriptionId = useId();
  const { status } = unlinkState;
  const target = 'target' in unlinkState ? unlinkState.target : null;
  const singleStoreItem = target === 'all' ? null : target;
  const isUnlinking = status === 'unlinking';

  async function handleConfirmUnlink() {
    if (!unlinkActions || !target || isUnlinking) {
      return;
    }

    setUnlinkState({ status: 'unlinking', target });
    try {
      if (target === 'all') {
        const result = await unlinkActions.all();
        const changed = result.reset_store_item_count > 0 || result.deleted_additional_link_count > 0;
        if (!changed) {
          setUnlinkState({ status: 'empty' });
          return;
        }
      } else {
        await unlinkActions.one(target.storeItemId);
      }
      setUnlinkState({ status: 'unlinked', target });
    } catch {
      setUnlinkState({ status: 'error', target });
    }
  }

  function handleCloseUnlink() {
    if (!isUnlinking) {
      setUnlinkState({ status: 'idle' });
    }
  }

  if (state === 'loading') {
    return (
      <Stack alignItems="center" direction="row" spacing={1.5}>
        <CircularProgress size={18} />
        <Typography variant="body2">Loading linked item data</Typography>
      </Stack>
    );
  }

  if (state === 'error') {
    return <Alert severity="error">Linked item data could not be loaded.</Alert>;
  }

  return (
    <Stack spacing={2}>
      <Box>
        <Typography variant="h6" sx={{ fontWeight: 700 }}>
          Taxonomy
        </Typography>
      </Box>
      <Box
        sx={{
          display: 'grid',
          gap: 2,
          gridTemplateColumns: {
            md: 'repeat(3, minmax(0, 1fr))',
            xs: '1fr'
          }
        }}
      >
        <TaxonomySection records={taxonomy.categories} title="Categories" />
        <TaxonomySection records={taxonomy.mechanics} title="Mechanics" />
        <TaxonomySection records={taxonomy.families} title="Families" />
      </Box>

      <Box>
        <Typography variant="h6" sx={{ fontWeight: 700 }}>
          Item Relationships
        </Typography>
      </Box>
      <ItemRelationshipForm
        error={relationshipError}
        isAdding={isAddingRelationship}
        itemId={itemId}
        onCreateRelationship={onCreateRelationship}
      />
      <DataTable
        ariaLabel="Item relationships"
        columns={itemRelationshipColumns({ deletingRelationshipId, onDeleteRelationship })}
        defaultSortColumnId="relationship_type"
        getRowKey={(row, index) => field(row, ['id'], String(index))}
        minWidth={800}
        rows={itemRelationships}
      />

      <Stack
        alignItems={{ xs: 'flex-start', sm: 'center' }}
        direction={{ xs: 'column', sm: 'row' }}
        justifyContent="space-between"
        spacing={1}
      >
        <Typography variant="h6" sx={{ fontWeight: 700 }}>
          Linked Store Items
        </Typography>
        {unlinkActions ? (
          <Button color="error" type="button" variant="outlined" onClick={() => setUnlinkState({ status: 'confirm', target: 'all' })}>
            Unlink all store items
          </Button>
        ) : null}
      </Stack>
      {status === 'unlinked' ? <Alert severity="success">{singleStoreItem ? 'Store item unlinked.' : 'All store items unlinked.'}</Alert> : null}
      {status === 'empty' ? <Alert severity="info">No linked store items.</Alert> : null}
      <DataTable
        ariaLabel="Linked store items"
        columns={linkedCandidateColumns(unlinkActions ? (row) => {
          setUnlinkState({
            status: 'confirm',
            target: { storeItemId: field(row, ['id'], ''), label: storeListingLabel(row) }
          });
        } : undefined)}
        defaultSortColumnId="last_updated"
        getRowKey={(row, index) => field(row, ['id'], String(index))}
        minWidth={1190}
        rows={storeItems}
      />
      {unlinkActions ? (
        <Dialog
          aria-describedby={unlinkDescriptionId}
          fullWidth
          maxWidth="sm"
          open={status === 'confirm' || isUnlinking || status === 'error'}
          onClose={handleCloseUnlink}
        >
          <DialogTitle>{singleStoreItem ? 'Unlink store item' : 'Unlink all store items'}</DialogTitle>
          <DialogContent>
            <Stack spacing={2}>
              <Typography id={unlinkDescriptionId}>
                {singleStoreItem
                  ? <>Unlink “{singleStoreItem.label}” from “{itemTitle}”? The listing will return to PENDING. If this is a bundle,
                    the offer will pause for its other catalog items until the listing has a primary item again and is approved.</>
                  : <>Unlink every store item from “{itemTitle}”, including additional links? Affected listings will return to
                    PENDING and their auto-list results will be cleared. The catalog item and store listings will be kept.</>}
              </Typography>
              {status === 'error' ? (
                <Alert severity="error">{singleStoreItem ? 'Store item could not be unlinked.' : 'Store items could not be unlinked.'}</Alert>
              ) : null}
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button disabled={isUnlinking} type="button" onClick={handleCloseUnlink}>
              Cancel
            </Button>
            <Button color="error" disabled={isUnlinking} type="button" variant="contained" onClick={handleConfirmUnlink}>
              {isUnlinking ? 'Unlinking...' : singleStoreItem ? 'Unlink' : 'Unlink all store items'}
            </Button>
          </DialogActions>
        </Dialog>
      ) : null}
    </Stack>
  );
}

type RelatedItemOption = { id: string; label: string };

function relatedItemOptions(rows: AdminRecord[], currentItemId: string, searchedItemId: string | undefined) {
  const options = new Map<string, RelatedItemOption>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') {
      continue;
    }

    const rawId = row.id;
    const isNumericId = typeof rawId === 'number' && Number.isSafeInteger(rawId);
    const id = typeof rawId === 'string' || isNumericId ? String(rawId) : '';
    if (!/^[1-9]\d*$/.test(id) || id === currentItemId || (searchedItemId && id !== searchedItemId) || options.has(id)) {
      continue;
    }

    const name = typeof row.canonical_name === 'string' ? row.canonical_name.trim() : '';
    const nameEs = typeof row.canonical_name_es === 'string' ? row.canonical_name_es.trim() : '';
    const title = name && nameEs && name !== nameEs ? `${name} / ${nameEs}` : name || nameEs;
    if (title) {
      options.set(id, { id, label: `${title} · #${id}` });
    }
  }
  return [...options.values()];
}

function ItemRelationshipForm({
  error,
  isAdding,
  itemId,
  onCreateRelationship
}: {
  error: string;
  isAdding: boolean;
  itemId: string;
  onCreateRelationship: (input: ItemRelationshipInput) => Promise<boolean>;
}) {
  const [selectedItem, setSelectedItem] = useState<RelatedItemOption | null>(null);
  const [inputValue, setInputValue] = useState('');
  const [searchResult, setSearchResult] = useState<{ query: string; options: RelatedItemOption[]; failed: boolean } | null>(null);
  const isSubmitting = useRef(false);
  const query = selectedItem ? '' : inputValue.trim();
  const searchedItemId = /^#([1-9]\d*)$/.exec(query)?.[1];
  const canSearch = query.length >= 2;
  const activeResult = searchResult?.query === query ? searchResult : null;

  useEffect(() => {
    setSearchResult(null);
    if (!canSearch) {
      return;
    }

    let ignore = false;
    const timeoutId = window.setTimeout(async () => {
      try {
        const page = await adminApi.getItemsPage({
          filters: searchedItemId ? { id: searchedItemId } : { name: query },
          page: 0,
          // The ID filter matches substrings. In ascending order, the exact positive ID comes first.
          pageSize: searchedItemId ? 1 : CATALOG_ITEM_SEARCH_LIMIT,
          sortColumnId: searchedItemId ? 'id' : 'canonical_name',
          sortDirection: 'asc'
        });
        if (!ignore) {
          setSearchResult({ query, options: relatedItemOptions(page.rows, itemId, searchedItemId), failed: false });
        }
      } catch {
        if (!ignore) {
          setSearchResult({ query, options: [], failed: true });
        }
      }
    }, 200);

    return () => {
      ignore = true;
      window.clearTimeout(timeoutId);
    };
  }, [canSearch, itemId, query, searchedItemId]);

  const noOptionsText = !canSearch
    ? 'Enter at least 2 characters or an item ID such as #123.'
    : activeResult?.failed
      ? 'Catalog search failed. Change your search to try again.'
      : 'No matching items.';

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedItem || isAdding || isSubmitting.current) {
      return;
    }

    const form = event.currentTarget;
    const input = relationshipInputFromForm(new FormData(form), selectedItem.id);
    isSubmitting.current = true;
    try {
      if (await onCreateRelationship(input)) {
        form.reset();
        setSelectedItem(null);
        setInputValue('');
      }
    } finally {
      isSubmitting.current = false;
    }
  }

  return (
    <Paper aria-label="Add item relationship" component="form" variant="outlined" sx={{ p: 2 }} onSubmit={handleSubmit}>
      <Stack spacing={1.5}>
        {error ? <Alert severity="error">{error}</Alert> : null}
        <Box
          sx={{
            display: 'grid',
            gap: 1.5,
            gridTemplateColumns: {
              md: '1fr 1.2fr auto',
              xs: '1fr'
            }
          }}
        >
          <TextField
            defaultValue={relationshipChoices[0].value}
            disabled={isAdding}
            fullWidth
            label="Relationship Type"
            name="relationship_choice"
            required
            select
            size="small"
          >
            {relationshipChoices.map((choice) => (
              <MenuItem key={choice.value} value={choice.value}>
                {choice.label}
              </MenuItem>
            ))}
          </TextField>
          <Autocomplete
            clearOnBlur={false}
            disabled={isAdding}
            filterOptions={(options) => options}
            filterSelectedOptions
            getOptionKey={(option) => option.id}
            getOptionLabel={(option) => option.label}
            inputValue={inputValue}
            isOptionEqualToValue={(option, value) => option.id === value.id}
            loading={canSearch && !activeResult}
            loadingText="Searching catalog items..."
            noOptionsText={noOptionsText}
            openOnFocus
            options={selectedItem ? [selectedItem] : activeResult?.options ?? []}
            size="small"
            value={selectedItem}
            onChange={(_event, option) => {
              setSelectedItem(option);
              setInputValue(option?.label ?? '');
            }}
            onInputChange={(_event, value, reason) => {
              if (reason === 'input' || reason === 'clear') {
                setSelectedItem(null);
                setInputValue(value);
              }
            }}
            renderInput={(params) => <TextField {...params} label="Related Item" placeholder="Search by name or #ID" />}
          />
          <Button disabled={!selectedItem || isAdding} startIcon={<AddIcon />} type="submit" variant="contained">
            {isAdding ? 'Adding...' : 'Add Relationship'}
          </Button>
        </Box>
      </Stack>
    </Paper>
  );
}

function TaxonomySection({ records, title }: { records: AdminRecord[]; title: string }) {
  return (
    <Stack spacing={1}>
      <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
        {title}
      </Typography>
      {records.length ? (
        <Stack direction="row" flexWrap="wrap" gap={1}>
          {records.map((record, index) => (
            <Chip key={field(record, ['id'], String(index))} label={taxonomyLabel(record)} size="small" variant="outlined" />
          ))}
        </Stack>
      ) : (
        <Typography color="text.secondary" variant="body2">
          No linked {title.toLowerCase()}.
        </Typography>
      )}
    </Stack>
  );
}

function taxonomyLabel(record: AdminRecord) {
  const value = field(record, ['value', 'name'], '');
  const valueEs = field(record, ['value_es', 'name_es'], '');
  return valueEs || value || '-';
}

function relationshipTypeLabel(record: AdminRecord) {
  const choice = relationshipChoiceFromParts(
    field(record, ['link_type'], '').toLocaleLowerCase(),
    field(record, ['direction'], '') === 'incoming' ? 'incoming' : 'outgoing'
  );
  return choice?.label ?? field(record, ['link_type']);
}

function relationshipInputFromForm(formData: FormData, relatedItemId: string): ItemRelationshipInput {
  const choice = relationshipChoices.find((candidate) => candidate.value === String(formData.get('relationship_choice'))) ?? relationshipChoices[0];
  return {
    direction: choice.direction,
    link_type: choice.link_type,
    related_item_id: relatedItemId,
    source: 'admin',
    source_ref: ''
  };
}

function relationshipChoiceFromParts(linkType: string, direction: NonNullable<ItemRelationshipInput['direction']>) {
  const normalizedLinkType = linkType === 'expansion' ? 'extension' : linkType;
  return relationshipChoices.find((choice) => choice.link_type === normalizedLinkType && choice.direction === direction);
}

function upsertRecordById(records: AdminRecord[], nextRecord: AdminRecord) {
  const nextId = field(nextRecord, ['id'], '');
  if (!nextId) {
    return [...records, nextRecord];
  }

  const hasExistingRecord = records.some((record, index) => field(record, ['id'], String(index)) === nextId);
  if (!hasExistingRecord) {
    return [...records, nextRecord];
  }

  return records.map((record, index) => (field(record, ['id'], String(index)) === nextId ? nextRecord : record));
}

function isReciprocalRelationship(record: AdminRecord, nextRecord: AdminRecord) {
  const linkType = field(record, ['link_type'], '').toLocaleLowerCase();
  if (linkType !== field(nextRecord, ['link_type'], '').toLocaleLowerCase()) {
    return false;
  }
  if (linkType !== 'extension' && linkType !== 'implementation') {
    return false;
  }

  return field(record, ['item_a_id'], '') === field(nextRecord, ['item_b_id'], '') && field(record, ['item_b_id'], '') === field(nextRecord, ['item_a_id'], '');
}

function inputFromForm(formData: FormData, detailFields = itemDetailFields, baseRecord?: AdminRecord): AdminRecord {
  const displayedFieldKeys = new Set(detailFields.filter((detailField) => !detailField.readOnly).map((detailField) => detailField.key));
  const input = Object.fromEntries(
    itemDetailFields
      .filter((detailField) => !detailField.readOnly && detailField.key !== 'short_description')
      .map((detailField) => [
        detailField.key,
        displayedFieldKeys.has(detailField.key)
          ? String(formData.get(detailField.key) ?? '')
          : detailValue(baseRecord ?? {}, detailField.key)
      ])
  );

  const shortDescription = formData.get('short_description');
  if (typeof shortDescription === 'string' && shortDescription.trim() !== textValue(baseRecord ?? {}, 'short_description')) {
    input.short_description = shortDescription;
  }
  return input;
}
