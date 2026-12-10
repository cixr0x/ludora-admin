import { Box, Link } from '@mui/material';
import { useId, useState } from 'react';

const previewLimit = 260;
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : undefined;

function makePreview(quote: string): string | undefined {
  if (quote.length <= previewLimit) return undefined;
  if (!segmenter) {
    const characters = Array.from(quote);
    return characters.length > previewLimit ? characters.slice(0, previewLimit).join('') + '…' : undefined;
  }

  let count = 0;
  for (const { index } of segmenter.segment(quote)) {
    if (count === previewLimit) return quote.slice(0, index) + '…';
    count += 1;
  }
  return undefined;
}

export function WebsiteEvidenceQuote({ quote, label }: { quote: string; label: string }) {
  const [expandedQuote, setExpandedQuote] = useState<string>();
  const quoteId = useId();
  const preview = makePreview(quote);
  if (preview === undefined) return quote;

  const expanded = expandedQuote === quote;
  const action = expanded ? 'Show less' : 'Show more';
  return (
    <>
      <Box component="span" id={quoteId} sx={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
        {expanded ? quote : preview}
      </Box>{' '}
      <Link component="button" type="button" variant="inherit" aria-expanded={expanded} aria-controls={quoteId}
        aria-label={`${action} evidence for ${label}`} onKeyDown={(event) => event.stopPropagation()}
        onClick={() => setExpandedQuote(expanded ? undefined : quote)}>
        {action}
      </Link>
    </>
  );
}
