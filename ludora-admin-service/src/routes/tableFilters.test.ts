import { describe, expect, it } from 'vitest';
import { buildTableWhere, columnSql, integerRangeSql, type TableQueryConfig } from './tableFilters.js';

const config: TableQueryConfig = {
  columns: {
    id: columnSql('id', 'integer'),
    price: columnSql('price', 'number'),
    players: integerRangeSql('min_players', 'max_players'),
    updated_at: columnSql('updated_at', 'date')
  },
  defaultSortColumnId: 'id',
  defaultSortDirection: 'asc',
  fromSql: 'from store_items',
  selectSql: '*'
};

describe('table filters', () => {
  it('keeps typed filters exact and passes big IDs and decimals as unrounded parameters', () => {
    const result = buildTableWhere(
      { filter_id: '9007199254740993', filter_price: '100.25', filter_players: '2', filter_updated_at: '2026-07-05' },
      config
    );

    expect(result.params).toEqual(['9007199254740993', '100.25', '2', '2026-07-05']);
    expect(result.sql).toContain('id = $1::bigint');
    expect(result.sql).toContain('price = $2::numeric');
    expect(result.sql).toContain('$3::bigint between coalesce(min_players, max_players) and coalesce(max_players, min_players)');
    expect(result.sql).toContain("updated_at >= ($4::date::timestamp at time zone 'UTC')");
    expect(result.sql).toContain("updated_at < (($4::date + 1)::timestamp at time zone 'UTC')");
  });

  it.each([
    ['id', '9223372036854775808'],
    ['price', '1e999'],
    ['players', '2.5'],
    ['updated_at', '2026-02-30']
  ])('turns an invalid %s filter into a no-match predicate', (field, value) => {
    expect(buildTableWhere({ [`filter_${field}`]: value }, config)).toEqual({ params: [], sql: 'where false' });
  });
});
