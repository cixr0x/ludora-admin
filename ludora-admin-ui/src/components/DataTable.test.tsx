import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataTable, type DataTableColumn, type DataTableState } from './DataTable';
import { booleanFilter, choiceFilter } from './tableFilterOptions';

type Row = {
  city: string;
  confidence: number;
  id: string;
  store: string;
};

const rows: Row[] = [
  { city: 'Monterrey', confidence: 0.71, id: 'beta', store: 'Beta Juegos' },
  { city: 'Ciudad de Mexico', confidence: 0.91, id: 'alpha', store: 'Alpha Mesa' },
  { city: 'Guadalajara', confidence: 0.84, id: 'gamma', store: 'Gamma Ludica' }
];

const columns: DataTableColumn<Row>[] = [
  {
    id: 'store',
    label: 'Store',
    render: (row) => <span data-testid="store-name">{row.store}</span>,
    sortValue: (row) => row.store
  },
  {
    id: 'city',
    label: 'City',
    render: (row) => row.city,
    sortValue: (row) => row.city
  },
  {
    id: 'confidence',
    label: 'Confidence',
    render: (row) => `${Math.round(row.confidence * 100)}%`,
    sortValue: (row) => row.confidence
  }
];

const originalMatchMedia = window.matchMedia;

afterEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: originalMatchMedia,
    writable: true
  });
});

function useMobileViewport() {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches: query.includes('max-width'),
      media: query,
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn()
    })),
    writable: true
  });
}

describe('DataTable', () => {
  it('sorts rows by column headers', async () => {
    const user = userEvent.setup();
    render(<DataTable ariaLabel="Stores" columns={columns} getRowKey={(row) => row.id} rows={rows} />);

    await user.click(screen.getByRole('button', { name: 'Store' }));

    expect(screen.getAllByTestId('store-name').map((cell) => cell.textContent)).toEqual([
      'Alpha Mesa',
      'Beta Juegos',
      'Gamma Ludica'
    ]);

    await user.click(screen.getByRole('button', { name: 'Store' }));

    expect(screen.getAllByTestId('store-name').map((cell) => cell.textContent)).toEqual([
      'Gamma Ludica',
      'Beta Juegos',
      'Alpha Mesa'
    ]);
  });

  it('sorts rows by the default sort column on first render', () => {
    render(
      <DataTable
        ariaLabel="Stores"
        columns={columns}
        defaultSortColumnId="city"
        getRowKey={(row) => row.id}
        rows={rows}
      />
    );

    expect(screen.getAllByTestId('store-name').map((cell) => cell.textContent)).toEqual([
      'Alpha Mesa',
      'Gamma Ludica',
      'Beta Juegos'
    ]);
  });

  it('filters rows by column values', async () => {
    const user = userEvent.setup();
    render(<DataTable ariaLabel="Stores" columns={columns} getRowKey={(row) => row.id} rows={rows} />);

    await user.type(screen.getByLabelText('Filter City'), 'mexico');

    const table = screen.getByRole('table', { name: 'Stores' });
    expect(within(table).getByText('Alpha Mesa')).toBeInTheDocument();
    expect(within(table).queryByText('Beta Juegos')).not.toBeInTheDocument();
    expect(within(table).queryByText('Gamma Ludica')).not.toBeInTheDocument();
  });

  it('combines exact choices, numbers and UTC dates in the desktop filters', async () => {
    const user = userEvent.setup();
    const records = [
      { name: 'Matching record', active: false, status: 'LISTED', id: '9007199254740993', date: '2026-07-05T23:30:00Z' },
      { name: 'Active record', active: true, status: 'LISTED', id: '9007199254740993', date: '2026-07-05T23:30:00Z' },
      { name: 'Unlisted record', active: false, status: 'UNLISTED', id: '9007199254740993', date: '2026-07-05T23:30:00Z' },
      { name: 'Different ID', active: false, status: 'LISTED', id: '9007199254740992', date: '2026-07-05T23:30:00Z' },
      { name: 'Following day', active: false, status: 'LISTED', id: '9007199254740993', date: '2026-07-05T23:30:00-02:00' },
      { name: 'Missing values', active: null, status: 'LISTED', id: '', date: '' }
    ];
    const typedColumns: DataTableColumn<(typeof records)[number]>[] = [
      { id: 'name', label: 'Name', render: (row) => row.name },
      { id: 'active', label: 'Active', filter: booleanFilter(), render: (row) => String(row.active), filterValue: (row) => row.active },
      { id: 'status', label: 'Status', filter: choiceFilter(['LISTED', 'UNLISTED']), render: (row) => row.status, filterValue: (row) => row.status },
      { id: 'id', label: 'ID', filter: 'integer', render: (row) => row.id, filterValue: (row) => row.id },
      { id: 'date', label: 'Date', filter: 'date', render: (row) => row.date, filterValue: (row) => row.date }
    ];
    render(<DataTable ariaLabel="Records" columns={typedColumns} getRowKey={(row) => row.name} rows={records} />);

    const active = screen.getByRole('combobox', { name: 'Filter Active' });
    await user.selectOptions(active, 'false');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Filter Status' }), 'LISTED');
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Filter ID' }), { target: { value: '9007199254740993' } });
    fireEvent.change(screen.getByLabelText('Filter Date'), { target: { value: '2026-07-05' } });

    expect(screen.getByRole('cell', { name: 'Matching record' })).toBeInTheDocument();
    expect(screen.queryByRole('cell', { name: /Active record|Unlisted record|Different ID|Following day|Missing values/ })).not.toBeInTheDocument();

    await user.selectOptions(active, '');
    expect(screen.getByRole('cell', { name: 'Active record' })).toBeInTheDocument();
  });

  it('renders typed filter choices in the mobile controls', async () => {
    useMobileViewport();
    const user = userEvent.setup();
    const onTableStateChange = vi.fn();
    const typedColumns: DataTableColumn<Row>[] = [
      { ...columns[0], filter: choiceFilter(['Alpha Mesa', 'Gamma Ludica']) }
    ];
    render(
      <DataTable
        ariaLabel="Stores"
        columns={typedColumns}
        getRowKey={(row) => row.id}
        onTableStateChange={onTableStateChange}
        rows={rows}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Filter and sort' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Filter value' }), 'Alpha Mesa');
    expect(screen.getAllByTestId('store-name')).toHaveLength(1);
    expect(onTableStateChange).toHaveBeenCalledWith(expect.objectContaining({ filters: { store: 'Alpha Mesa' } }));
  });

  it('emits server-side filter and sort state without filtering the current page locally', async () => {
    const user = userEvent.setup();
    const handleTableStateChange = vi.fn();
    render(
      <DataTable
        ariaLabel="Stores"
        columns={columns}
        getRowKey={(row) => row.id}
        rows={rows}
        serverSide
        tableState={{ filters: {}, sortColumnId: 'store', sortDirection: 'asc' }}
        onTableStateChange={handleTableStateChange}
      />
    );

    await user.type(screen.getByLabelText('Filter City'), 'mexico');
    await user.click(screen.getByRole('button', { name: 'Store' }));

    const table = screen.getByRole('table', { name: 'Stores' });
    expect(within(table).getByText('Beta Juegos')).toBeInTheDocument();
    expect(within(table).getByText('Gamma Ludica')).toBeInTheDocument();
    expect(handleTableStateChange).toHaveBeenCalledWith({
      filters: { city: 'mexico' },
      sortColumnId: 'store',
      sortDirection: 'asc'
    });
    expect(handleTableStateChange).toHaveBeenCalledWith({
      filters: { city: 'mexico' },
      sortColumnId: 'store',
      sortDirection: 'desc'
    });
  });

  it('updates controlled server-side table state without render-phase parent updates', async () => {
    const user = userEvent.setup();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    function ControlledServerTable() {
      const [tableState, setTableState] = useState<DataTableState>({
        filters: {},
        sortColumnId: 'store',
        sortDirection: 'asc'
      });

      return (
        <>
          <output aria-label="City filter state">{tableState.filters.city ?? ''}</output>
          <DataTable
            ariaLabel="Stores"
            columns={columns}
            getRowKey={(row) => row.id}
            rows={rows}
            serverSide
            tableState={tableState}
            onTableStateChange={setTableState}
          />
        </>
      );
    }

    render(<ControlledServerTable />);

    await user.type(screen.getByLabelText('Filter City'), 'mexico');

    expect(screen.getByLabelText('City filter state')).toHaveTextContent('mexico');
    expect(consoleErrorSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('Cannot update a component'),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });

  it('notifies when a row is double clicked', async () => {
    const user = userEvent.setup();
    const handleDoubleClick = vi.fn();
    render(
      <DataTable
        ariaLabel="Stores"
        columns={columns}
        getRowKey={(row) => row.id}
        rows={rows}
        onRowDoubleClick={handleDoubleClick}
      />
    );

    await user.dblClick(screen.getByText('Beta Juegos'));

    expect(handleDoubleClick).toHaveBeenCalledWith(rows[0]);
  });

  it('notifies when a row is clicked', async () => {
    const user = userEvent.setup();
    const handleClick = vi.fn();
    render(
      <DataTable
        ariaLabel="Stores"
        columns={columns}
        getRowKey={(row) => row.id}
        rows={rows}
        onRowClick={handleClick}
      />
    );

    await user.click(screen.getByText('Beta Juegos'));

    expect(handleClick).toHaveBeenCalledWith(rows[0]);
  });

  it('loads more server rows when scrolled near the bottom', () => {
    const handleLoadMore = vi.fn();
    render(
      <DataTable
        ariaLabel="Stores"
        columns={columns}
        getRowKey={(row) => row.id}
        infiniteScroll={{
          hasMore: true,
          isLoading: false,
          loadedCount: 3,
          onLoadMore: handleLoadMore,
          totalCount: 4
        }}
        rows={rows}
      />
    );

    const scrollArea = screen.getByLabelText('Stores scroll area');
    Object.defineProperty(scrollArea, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(scrollArea, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(scrollArea, 'scrollTop', { configurable: true, value: 620 });

    fireEvent.scroll(scrollArea);

    expect(handleLoadMore).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Go to next page' })).not.toBeInTheDocument();
  });

  it('keeps label and filter header rows in separate sticky positions', () => {
    render(
      <DataTable
        ariaLabel="Stores"
        columns={columns}
        getRowKey={(row) => row.id}
        infiniteScroll={{
          hasMore: false,
          isLoading: false,
          loadedCount: 3,
          onLoadMore: vi.fn(),
          totalCount: 3
        }}
        rows={rows}
      />
    );

    const labelHeader = screen.getByRole('button', { name: 'Store' }).closest('th');
    const filterHeader = screen.getByLabelText('Filter Store').closest('th');

    expect(labelHeader).toHaveStyle({ position: 'sticky', top: '0px' });
    expect(filterHeader).toHaveStyle({ position: 'sticky', top: '42px' });
  });

  it('uses filterable cards with a touch-friendly open action on phones', async () => {
    useMobileViewport();
    const user = userEvent.setup();
    const handleOpen = vi.fn();

    render(
      <DataTable
        ariaLabel="Store items"
        columns={columns}
        getRowKey={(row) => row.id}
        rows={rows}
        onRowDoubleClick={handleOpen}
      />
    );

    expect(screen.queryByRole('table', { name: 'Stores' })).not.toBeInTheDocument();
    const cards = screen.getByRole('list', { name: 'Store items cards' });
    expect(within(cards).getAllByRole('listitem')).toHaveLength(3);
    expect(within(cards).getAllByRole('listitem')[0]).toHaveStyle({ flexShrink: 0 });

    await user.click(screen.getByRole('button', { name: 'Filter and sort' }));
    expect(screen.getByLabelText('Filter field')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Filter value'), 'alpha');

    expect(within(cards).getByText('Alpha Mesa')).toBeInTheDocument();
    expect(within(cards).queryByText('Beta Juegos')).not.toBeInTheDocument();
    expect(within(cards).queryByText('Gamma Ludica')).not.toBeInTheDocument();

    await user.click(within(cards).getByRole('button', { name: 'Open record' }));
    expect(handleOpen).toHaveBeenCalledWith(rows[1]);
  });

  it('opens mobile controls on the active filter instead of the first column', async () => {
    useMobileViewport();
    const user = userEvent.setup();

    render(
      <DataTable
        ariaLabel="Stores"
        columns={columns}
        getRowKey={(row) => row.id}
        rows={rows}
        tableState={{
          filters: { city: 'Mexico' },
          sortColumnId: 'store',
          sortDirection: 'asc'
        }}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Filter and sort (1)' }));

    expect(screen.getByLabelText('Filter field')).toHaveTextContent('City');
    expect(screen.getByLabelText('Filter value')).toHaveValue('Mexico');
  });
});
