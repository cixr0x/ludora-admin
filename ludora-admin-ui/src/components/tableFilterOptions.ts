export function choiceFilter(values: readonly string[]) {
  return { options: values.map((value) => ({ label: value, value })) };
}

export function booleanFilter(trueLabel = 'True', falseLabel = 'False') {
  return { options: [{ label: trueLabel, value: 'true' }, { label: falseLabel, value: 'false' }] };
}

export const visibilityFilter = {
  options: [...booleanFilter('Visible', 'Hidden').options, { label: 'Unknown', value: 'unknown' }]
};

export const availabilityFilter = { suggestions: ['available', 'in_stock', 'out_of_stock', 'unavailable', 'unknown'] };
export const categoryTypeFilter = choiceFilter(['category', 'family', 'mechanic']);
export const itemTypeFilter = choiceFilter(['base_game', 'expansion']);
export const listingStatusFilter = choiceFilter(['LISTED', 'PENDING', 'REJECTED', 'UNLISTED']);
export const jobStatusFilter = choiceFilter(['running', 'completed', 'failed', 'cancelled']);
