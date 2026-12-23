type FilterType = 'text' | 'choice' | 'boolean' | 'nullableBoolean' | 'integer' | 'number' | 'date';
type TableColumnConfig = {
  filterSql: string;
  filterType?: FilterType;
  filterMaxSql?: string;
  normalizeFilterValue?: (value: string) => string;
  sortSql: string;
  sortTieBreakerSql?: string;
};

export type TableQueryConfig = {
  columns: Record<string, TableColumnConfig>;
  defaultSortColumnId: string;
  defaultSortDirection: 'asc' | 'desc';
  fromSql: string;
  selectSql: string;
  whereSql?: string;
};

export function columnSql(expression: string, filterType: FilterType = 'text'): TableColumnConfig {
  return { filterSql: expression, filterType, sortSql: expression };
}

export function integerRangeSql(minimum: string, maximum: string): TableColumnConfig {
  return { ...columnSql(minimum, 'integer'), filterMaxSql: maximum };
}

export function stringQueryField(value: unknown): string {
  const rawValue = Array.isArray(value) ? value[0] : value;
  return typeof rawValue === 'string' || typeof rawValue === 'number' ? String(rawValue) : '';
}

export function parseTableSort(query: Record<string, unknown>, config: TableQueryConfig) {
  const requestedSort = stringQueryField(query.sort);
  const requestedColumn = Object.hasOwn(config.columns, requestedSort) ? config.columns[requestedSort] : undefined;
  const column = requestedColumn ?? config.columns[config.defaultSortColumnId];
  const direction = requestedColumn
    ? stringQueryField(query.sort_direction).toLowerCase() === 'desc' ? 'desc' : 'asc'
    : config.defaultSortDirection;
  const orderBySql = [`${column.sortSql} ${direction}`, column.sortTieBreakerSql].filter(Boolean).join(', ');
  return { orderBySql, direction };
}

export function buildTableWhere(
  query: Record<string, unknown>,
  config: TableQueryConfig,
  scope?: { sql: string; value: number | string }
) {
  const params: Array<number | string> = scope ? [scope.value] : [];
  const predicates = scope ? [scope.sql] : [];
  if (config.whereSql) {
    predicates.push(`(${config.whereSql})`);
  }

  for (const [columnId, column] of Object.entries(config.columns)) {
    const rawValue = stringQueryField(query[`filter_${columnId}`]).trim();
    const value = column.normalizeFilterValue ? column.normalizeFilterValue(rawValue) : rawValue;
    if (value) {
      predicates.push(filterPredicate(column, value, params));
    }
  }

  return { params, sql: predicates.length ? `where ${predicates.join(' and ')}` : '' };
}

function filterPredicate(column: TableColumnConfig, value: string, params: Array<number | string>): string {
  const expression = column.filterSql;
  const parameter = `$${params.length + 1}`;
  switch (column.filterType) {
    case 'boolean':
    case 'nullableBoolean': {
      const boolean = value.toLowerCase();
      if (column.filterType === 'nullableBoolean' && boolean === 'unknown') {
        return `${expression} is null`;
      }
      if (boolean !== 'true' && boolean !== 'false') {
        return 'false';
      }
      params.push(boolean);
      return `${expression} = ${parameter}::boolean`;
    }
    case 'integer': {
      if (!/^[+-]?\d{1,19}$/.test(value)) {
        return 'false';
      }
      const parsed = BigInt(value);
      if (parsed < -9223372036854775808n || parsed > 9223372036854775807n) {
        return 'false';
      }
      params.push(value);
      if (column.filterMaxSql) {
        const maximum = column.filterMaxSql;
        return `${parameter}::bigint between coalesce(${expression}, ${maximum}) and coalesce(${maximum}, ${expression})`;
      }
      return `${expression} = ${parameter}::bigint`;
    }
    case 'number':
      if (
        value.length > 100 ||
        !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d{1,3})?$/i.test(value) ||
        !Number.isFinite(Number(value))
      ) {
        return 'false';
      }
      params.push(value);
      return `${expression} = ${parameter}::numeric`;
    case 'date': {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) {
        return 'false';
      }
      const date = new Date(`${value}T00:00:00.000Z`);
      if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value) {
        return 'false';
      }
      params.push(value);
      const day = `${parameter}::date`;
      return `(${expression} >= (${day}::timestamp at time zone 'UTC') and ${expression} < ((${day} + 1)::timestamp at time zone 'UTC'))`;
    }
    case 'choice':
      params.push(value);
      return `lower((${expression})::text) = lower(${parameter})`;
    default:
      params.push(`%${value.replace(/[\\%_]/g, (match) => `\\${match}`)}%`);
      return `coalesce((${expression})::text, '') ilike ${parameter} escape '\\'`;
  }
}
