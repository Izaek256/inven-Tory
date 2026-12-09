/**
 * SaleStockView frontend tests — Issue 07 acceptance criteria (receipt entry).
 *
 * The new flow:
 *   - Receipt No. (required) → Customer Name (optional) → item rows.
 *   - Rows hold Product + Qty only; Enter commits a row in memory.
 *   - Nothing is persisted until the receipt is saved (Enter on an empty
 *     product in the last blank row, or Shift+Enter from anywhere).
 *   - Shift+Backspace walks back field by field; Esc twice discards.
 */

import { screen, fireEvent, waitFor, act } from '@testing-library/react';
import { renderWithProviders } from '../test/renderWithProviders';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SaleStockView } from '../views/SaleStockView';
import * as tauriStoreService from '../services/tauriStoreService';
import * as tauriProductService from '../services/tauriProductService';
import * as tauriTransactionService from '../services/tauriTransactionService';
import * as tauriAuthService from '../services/tauriAuthService';
import { InventoryTransaction } from '../types/transaction';

// ─── Module mocks ──────────────────────────────────────────────────────────────

vi.mock('../services/tauriAuthService', async () => {
  const actual = await vi.importActual('../services/tauriAuthService');
  return { ...actual, getSession: vi.fn() };
});

vi.mock('@tauri-apps/plugin-store', () => ({
  load: vi.fn(() =>
    Promise.resolve({
      get: vi.fn((key: string) => {
        if (key === 'device_id') return 'TEST-DEVICE-456';
        return null;
      }),
    }),
  ),
}));

const mockStoreContextValue = {
  activeStoreId: 'STORE-A',
  setActiveStoreId: vi.fn(),
};
vi.mock(
  '../context/StoreContext',
  (): {
    useActiveStore: () => typeof mockStoreContextValue;
    StoreContext: { Provider: ({ children }: { children: React.ReactNode }) => React.ReactNode };
  } => ({
    useActiveStore: (): typeof mockStoreContextValue => mockStoreContextValue,
    StoreContext: {
      Provider: ({ children }: { children: React.ReactNode }): React.ReactNode => children,
    },
  }),
);

// ─── Fixtures ──────────────────────────────────────────────────────────────────

const MOCK_STORES = [
  {
    id: 'STORE-A',
    code: 'A',
    name: 'Store Alpha',
    address: '1 Main St',
    is_active: true,
    created_at: '2026-08-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
  },
];

const MOCK_PRODUCT = {
  id: 'PROD-001',
  sku: 'ELEC-001',
  name: 'Hisense 120L Refrigerator',
  category: 'Appliances',
  unit: 'pcs',
  is_active: true,
  serial_tracking_enabled: false,
  description: null,
  model_number: null,
  barcode: null,
  alternate_names: null,
  reorder_point: null,
  stock_quantity: 6,
  created_at: '2026-08-01T00:00:00Z',
  updated_at: '2026-08-01T00:00:00Z',
};

const MOCK_SESSION = {
  access_token: 'test-token',
  refresh_token: '',
  user_id: 'TEST-USER-123',
  username: 'testuser',
  full_name: 'Test User',
  role: 'STORE_MANAGER' as const,
  assigned_store_id: 'STORE-A',
  expires_at: new Date(Date.now() + 3600000).toISOString(),
  token_expired_offline: false,
};

function makeSaleTx(overrides: Partial<InventoryTransaction> = {}): InventoryTransaction {
  return {
    transaction_id: 'TX-SALE-001',
    store_id: 'STORE-A',
    product_id: 'PROD-001',
    movement_type: 'SALE' as const,
    stock_bucket: 'AVAILABLE' as const,
    quantity_delta: -1,
    occurred_at: new Date().toISOString(),
    recorded_at: new Date().toISOString(),
    user_id: 'TEST-USER-123',
    device_id: 'TEST-DEVICE-456',
    reference_number: '100045',
    reason_code: null,
    transfer_id: null,
    purchase_order_id: null,
    batch_id: null,
    client_sequence: null,
    sync_status: 'PENDING' as const,
    server_accepted_at: null,
    original_transaction_id: null,
    ...overrides,
  };
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

async function renderView(): Promise<void> {
  renderWithProviders(<SaleStockView />);
  await waitFor(() => {
    expect(screen.getByTestId('live-search-panel')).toBeInTheDocument();
    expect(screen.getByTestId(`search-result-${MOCK_PRODUCT.id}`)).toBeInTheDocument();
  });
}

async function enterHeader(receipt = '100045', customer = ''): Promise<void> {
  const receiptInput = screen.getByTestId('sale-receipt-number');
  fireEvent.change(receiptInput, { target: { value: receipt } });
  await act(async () => {
    fireEvent.keyDown(receiptInput, { key: 'Enter', code: 'Enter' });
  });

  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByTestId('sale-customer-name'));
  });

  const customerInput = screen.getByTestId('sale-customer-name');
  if (customer) fireEvent.change(customerInput, { target: { value: customer } });
  await act(async () => {
    fireEvent.keyDown(customerInput, { key: 'Enter', code: 'Enter' });
  });

  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByTestId('cell-0-product'));
  });
}

/** Picks the mock product into row `rowIndex`, sets qty, commits the row. */
async function addItem(qty: number = 1, rowIndex: number = 0): Promise<void> {
  const productCell = screen.getByTestId(`cell-${rowIndex}-product`);
  fireEvent.focus(productCell);
  fireEvent.change(productCell, { target: { value: 'Hisense' } });

  await waitFor(() => {
    expect(screen.getByTestId(`search-result-${MOCK_PRODUCT.id}`)).toBeInTheDocument();
  });

  act(() => {
    fireEvent.click(screen.getByTestId(`search-result-${MOCK_PRODUCT.id}`));
  });

  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByTestId(`cell-${rowIndex}-quantity`));
  });

  const qtyCell = screen.getByTestId(`cell-${rowIndex}-quantity`);
  fireEvent.change(qtyCell, { target: { value: String(qty) } });
  await act(async () => {
    fireEvent.keyDown(qtyCell, { key: 'Enter', code: 'Enter' });
  });
}

async function saveFromBlankRow(rowIndex: number = 1): Promise<void> {
  const blankProduct = screen.getByTestId(`cell-${rowIndex}-product`);
  await act(async () => {
    fireEvent.keyDown(blankProduct, { key: 'Enter', code: 'Enter' });
  });
}

// ─── Test suite ────────────────────────────────────────────────────────────────

describe('SaleStockView — receipt entry flow', (): void => {
  beforeEach((): void => {
    vi.restoreAllMocks();
    localStorage.clear();
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: {},
      writable: true,
      configurable: true,
    });
    vi.spyOn(tauriAuthService, 'getSession').mockResolvedValue(MOCK_SESSION);
    vi.spyOn(tauriStoreService, 'getStores').mockResolvedValue(MOCK_STORES);
    vi.spyOn(tauriProductService, 'getProducts').mockResolvedValue([MOCK_PRODUCT]);
    vi.spyOn(tauriProductService, 'getProductsByStore').mockResolvedValue([MOCK_PRODUCT]);
    vi.spyOn(tauriProductService, 'searchProductsFts5').mockResolvedValue([MOCK_PRODUCT]);
    vi.spyOn(tauriTransactionService, 'getLocalTransactions').mockResolvedValue([]);
    vi.spyOn(tauriTransactionService, 'receiptNumberExists').mockResolvedValue(false);
    vi.spyOn(tauriTransactionService, 'getStockBalancesForStore').mockResolvedValue(
      new Map([[MOCK_PRODUCT.id, 6]]),
    );
    vi.spyOn(tauriTransactionService, 'getRecentReceipts').mockResolvedValue({
      items: [],
      total: 0,
    });
    vi.spyOn(tauriTransactionService, 'sellStock').mockResolvedValue(makeSaleTx());
    vi.spyOn(tauriTransactionService, 'getStockBalance').mockResolvedValue({
      id: 'SB-STORE-A-PROD-001-AVAILABLE',
      store_id: 'STORE-A',
      product_id: 'PROD-001',
      stock_bucket: 'AVAILABLE',
      quantity: 6,
      updated_at: new Date().toISOString(),
    });
  });

  // ─── Render checks ────────────────────────────────────────────────────────

  it('renders the sale-stock-view container and receipt header', async (): Promise<void> => {
    renderWithProviders(<SaleStockView />);
    expect(screen.getByTestId('sale-stock-view')).toBeInTheDocument();
    expect(screen.getByTestId('sale-receipt-number')).toBeInTheDocument();
    expect(screen.getByTestId('sale-customer-name')).toBeInTheDocument();
    expect(screen.getByTestId('sale-shortcut-hints').textContent).toContain('Shift+Backspace');
    expect(screen.getByTestId('sale-footer-summary').textContent).toContain('0 items committed');
  });

  it('starts with one empty row and adds a row after each commit', async (): Promise<void> => {
    await renderView();
    await enterHeader();

    expect(screen.getByTestId('cell-0-product')).toBeInTheDocument();
    expect(screen.queryByTestId('cell-1-product')).not.toBeInTheDocument();

    await addItem(1, 0);

    expect(screen.getByTestId('cell-0-product')).toBeDisabled();
    expect(screen.getByTestId('cell-1-product')).toBeInTheDocument();
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('cell-1-product'));
    });
  });

  it('live panel filters as the user types in the product field', async (): Promise<void> => {
    await renderView();
    await enterHeader();

    const productCell = screen.getByTestId('cell-0-product');
    fireEvent.focus(productCell);
    fireEvent.change(productCell, { target: { value: 'His' } });

    await waitFor(() => {
      expect(screen.getByTestId(`search-result-${MOCK_PRODUCT.id}`)).toBeInTheDocument();
    });

    expect(tauriProductService.searchProductsFts5).not.toHaveBeenCalled();

    fireEvent.change(productCell, { target: { value: 'Hisensezzz' } });
    await waitFor(
      () => {
        expect(tauriProductService.searchProductsFts5).toHaveBeenCalledWith(
          'Hisensezzz',
          'STORE-A',
        );
      },
      { timeout: 1000 },
    );
  });

  it('keeps the products panel filtering and selecting while receipts are open', async (): Promise<void> => {
    await renderView();
    await enterHeader();

    const assertPanelWorks = async (rowIndex: number): Promise<void> => {
      expect(screen.getByTestId('live-search-panel')).toBeInTheDocument();
      const productCell = screen.getByTestId(`cell-${rowIndex}-product`);
      fireEvent.focus(productCell);
      fireEvent.change(productCell, { target: { value: 'Hisensezzz' } });
      fireEvent.change(productCell, { target: { value: 'Hisense' } });

      await waitFor(() => {
        expect(screen.getByTestId(`search-result-${MOCK_PRODUCT.id}`)).toBeInTheDocument();
      });

      act(() => {
        fireEvent.click(screen.getByTestId(`search-result-${MOCK_PRODUCT.id}`));
      });
      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByTestId(`cell-${rowIndex}-quantity`));
      });
      expect(productCell).toHaveValue(MOCK_PRODUCT.name);

      const qtyCell = screen.getByTestId(`cell-${rowIndex}-quantity`);
      fireEvent.change(qtyCell, { target: { value: '1' } });
      await act(async () => {
        fireEvent.keyDown(qtyCell, { key: 'Enter', code: 'Enter' });
      });
    };

    // Sidebar closed.
    await assertPanelWorks(0);

    // Sidebar open — the products panel must still be present and functional.
    await act(async () => {
      fireEvent.click(screen.getByTestId('toggle-recent-receipts'));
    });
    expect(screen.getByTestId('live-search-panel')).toBeInTheDocument();
    await assertPanelWorks(1);
  });

  // ─── Header validation ────────────────────────────────────────────────────

  it('requires a receipt number before entering rows', async (): Promise<void> => {
    await renderView();

    const receiptInput = screen.getByTestId('sale-receipt-number');
    await act(async () => {
      fireEvent.keyDown(receiptInput, { key: 'Enter', code: 'Enter' });
    });

    expect(screen.getByTestId('sale-error-banner').textContent).toContain(
      'Receipt No. is required.',
    );
    expect(receiptInput).toBe(document.activeElement);
  });

  it('keeps receipt numbers numeric', async (): Promise<void> => {
    await renderView();
    const receiptInput = screen.getByTestId('sale-receipt-number');

    fireEvent.change(receiptInput, { target: { value: '12/34' } });
    expect(receiptInput).toHaveValue('1234');

    fireEvent.change(receiptInput, { target: { value: 'RCP-1' } });
    expect(receiptInput).toHaveValue('1');
  });

  it('rejects a duplicate receipt number without clearing the field', async (): Promise<void> => {
    vi.mocked(tauriTransactionService.receiptNumberExists).mockResolvedValue(true);

    await renderView();
    const receiptInput = screen.getByTestId('sale-receipt-number');
    fireEvent.change(receiptInput, { target: { value: '100045' } });
    await act(async () => {
      fireEvent.keyDown(receiptInput, { key: 'Enter', code: 'Enter' });
    });

    await waitFor(() => {
      expect(screen.getByTestId('sale-error-banner').textContent).toContain('already exists');
    });
    expect(receiptInput).toHaveValue('100045');
    expect(tauriTransactionService.sellStock).not.toHaveBeenCalled();
  });

  it('locks the receipt header while rows are active', async (): Promise<void> => {
    await renderView();
    await enterHeader();

    expect(screen.getByTestId('sale-receipt-number')).toBeDisabled();
    expect(screen.getByTestId('sale-customer-name')).toBeDisabled();
  });

  // ─── Deferred save ────────────────────────────────────────────────────────

  it('does not persist anything until the receipt is saved', async (): Promise<void> => {
    vi.spyOn(tauriTransactionService, 'sellStock').mockResolvedValue(makeSaleTx());

    await renderView();
    await enterHeader('100045', 'Jane Doe');
    await addItem(2, 0);

    expect(tauriTransactionService.sellStock).not.toHaveBeenCalled();
    expect(screen.getByTestId('sale-footer-summary').textContent).toContain('1 item committed');
    expect(screen.getByTestId('sale-footer-summary').textContent).toContain('2 units total');
  });

  it('saves every row with the receipt and customer name from the header', async (): Promise<void> => {
    vi.spyOn(tauriTransactionService, 'sellStock').mockResolvedValue(makeSaleTx());

    await renderView();
    await enterHeader('100045', 'Jane Doe');
    await addItem(2, 0);
    await addItem(1, 1);
    await saveFromBlankRow(2);

    await waitFor(() => {
      expect(screen.getByTestId('sale-success-banner')).toBeInTheDocument();
    });

    const success = screen.getByTestId('sale-success-banner').textContent ?? '';
    expect(success).toContain('100045');
    expect(success).toContain('2 items');
    expect(success).toContain('3 units');

    expect(tauriTransactionService.sellStock).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(tauriTransactionService.sellStock).mock.calls) {
      expect(call[0].store_id).toBe('STORE-A');
      expect(call[0].product_id).toBe('PROD-001');
      expect(call[0].movement_type).toBe('SALE');
      expect(call[0].reference_number).toBe('100045');
      expect(call[0].customer_name).toBe('Jane Doe');
      expect(call[0].user_id).toBe('TEST-USER-123');
      expect(call[0].device_id).toBe('TEST-DEVICE-456');
    }
  });

  it('Shift+Enter saves from any field', async (): Promise<void> => {
    vi.spyOn(tauriTransactionService, 'sellStock').mockResolvedValue(makeSaleTx());

    await renderView();
    await enterHeader();
    await addItem(1, 0);

    await act(async () => {
      fireEvent.keyDown(screen.getByTestId('cell-1-product'), {
        key: 'Enter',
        code: 'Enter',
        shiftKey: true,
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('sale-success-banner')).toBeInTheDocument();
    });
    expect(tauriTransactionService.sellStock).toHaveBeenCalledOnce();
  });

  // ─── Stock rejection ──────────────────────────────────────────────────────

  it('rejects the receipt when stock is insufficient and shows no success banner', async (): Promise<void> => {
    vi.spyOn(tauriTransactionService, 'sellStock').mockResolvedValue(makeSaleTx());

    await renderView();
    await enterHeader();
    await addItem(10, 0);
    await saveFromBlankRow();

    await waitFor(() => {
      expect(screen.getByTestId('sale-error-banner')).toBeInTheDocument();
    });

    const errorText = screen.getByTestId('sale-error-banner').textContent ?? '';
    expect(errorText).toContain('Insufficient stock');
    expect(errorText).toContain('6');
    expect(errorText).not.toMatch(/undefined/i);
    expect(screen.queryByTestId('sale-success-banner')).not.toBeInTheDocument();
    expect(tauriTransactionService.sellStock).not.toHaveBeenCalled();
  });

  // ─── Keyboard navigation / discard ────────────────────────────────────────

  it('Arrow Down changes the panel highlight without leaving the product field', async (): Promise<void> => {
    await renderView();
    await enterHeader();

    const productCell = screen.getByTestId('cell-0-product');
    act(() => {
      fireEvent.focus(productCell);
    });
    act(() => {
      fireEvent.keyDown(productCell, { key: 'ArrowDown', code: 'ArrowDown' });
    });

    expect(document.activeElement).toBe(productCell);
  });

  it('Shift+Backspace returns focus to the previous field', async (): Promise<void> => {
    await renderView();
    await enterHeader();

    const productCell = screen.getByTestId('cell-0-product');
    fireEvent.focus(productCell);
    fireEvent.change(productCell, { target: { value: 'Hisense' } });
    await waitFor(() => {
      expect(screen.getByTestId(`search-result-${MOCK_PRODUCT.id}`)).toBeInTheDocument();
    });
    act(() => {
      fireEvent.click(screen.getByTestId(`search-result-${MOCK_PRODUCT.id}`));
    });

    const qtyCell = screen.getByTestId('cell-0-quantity');
    await waitFor(() => {
      expect(document.activeElement).toBe(qtyCell);
    });
    act(() => {
      fireEvent.keyDown(qtyCell, {
        key: 'Backspace',
        code: 'Backspace',
        shiftKey: true,
      });
    });

    await waitFor(() => {
      expect(document.activeElement).toBe(productCell);
    });
  });

  it('Esc twice discards the in-memory receipt', async (): Promise<void> => {
    vi.spyOn(tauriTransactionService, 'sellStock').mockResolvedValue(makeSaleTx());

    await renderView();
    await enterHeader('100045', 'Jane Doe');
    await addItem(2, 0);

    const active = screen.getByTestId('cell-1-product');
    act(() => {
      fireEvent.keyDown(active, { key: 'Escape', code: 'Escape' });
    });
    expect(screen.getByTestId('sale-error-banner').textContent).toContain('Press Esc again');

    await act(async () => {
      fireEvent.keyDown(active, { key: 'Escape', code: 'Escape' });
    });

    await waitFor(() => {
      expect(screen.getByTestId('sale-receipt-number')).toHaveValue('');
    });
    expect(screen.getByTestId('sale-customer-name')).toHaveValue('');
    expect(screen.getByTestId('sale-footer-summary').textContent).toContain('0 items committed');
    expect(tauriTransactionService.sellStock).not.toHaveBeenCalled();
  });
});
