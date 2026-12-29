import { Link } from '@mui/material';
import type { AdminRecord } from '../api/client';
import type { DataTableColumn } from './DataTable';

export function affiliateLinkUrl(value: unknown): string | null {
  const link = typeof value === 'string' ? value.trim() : '';
  if (!/^https?:\/\/[^/?#]/i.test(link) || /[\s\\\x00-\x1f\x7f]/.test(link) || !URL.canParse(link)) return null;
  const url = new URL(link);
  // Return the original spelling so signed tracking values survive a round trip.
  return url.username || url.password ? null : link;
}

export const affiliateLinkColumn: DataTableColumn<AdminRecord> = {
  id: 'affiliate_link',
  label: 'Affiliate Link',
  minWidth: 320,
  filterValue: row => String(row.affiliate_link ?? ''),
  sortValue: row => String(row.affiliate_link ?? ''),
  render: row => {
    const url = affiliateLinkUrl(row.affiliate_link);
    if (!url) return '-';
    return (
      <Link
        href={url}
        rel="noopener noreferrer"
        sx={{ display: 'block', maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        target="_blank"
      >
        {url}
      </Link>
    );
  }
};
