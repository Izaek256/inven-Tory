import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, Lock, PencilLine, X } from 'lucide-react';
import { LiveSearchPanel, SearchResultItem } from '@invenTory/ui';
import type { ReceiptForEdit } from '../services/tauriTransactionService';

export interface SaleReceiptItem {
  productId: string;
  productName: string;
  quantity: number;
  /** Set for a row that already exists in SQLite (edit mode only). */
  transactionId?: string | null;
}

export interface SaleSaveResult {
  ok: boolean;
  error?: string;
  /** Optional message shown by the view after an edit save. */
  message?: string;
}

interface SaleRow {
  id: string;
  productName: string;
  productId: string | null;
  quantity: string;
  committed: boolean;
  transactionId: string | null;
  isNew?: boolean;
}

type HeaderField = 'receipt' | 'customer';
type RowField = 'product' | 'qty';

type FocusTarget =
  { kind: 'header'; field: HeaderField } | { kind: 'row'; rowId: string; field: RowField };

export interface SaleReceiptEntryProps {
  allItems: SearchResultItem[];
  suggestions: SearchResultItem[];
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  resolveProduct: (query: string) => SearchResultItem | null;
  validateReceipt: (receiptNumber: string) => Promise<string | null>;
  onSave: (payload: {
    receiptNumber: string;
    customerName: string | null;
    items: SaleReceiptItem[];
  }) => Promise<SaleSaveResult>;
  /** Loaded saved receipt. When set, the entry is in edit mode. */
  editMode?: ReceiptForEdit | null;
  /** Close the loaded receipt, optionally after a successful save. */
  onCloseEdit?: (saved?: boolean) => void;
  /** Load edit mode for a duplicate receipt number. */
  onOpenDuplicate?: (receiptNumber: string) => void;
  /** Recent receipts panel; rendered as an extra column on wide layouts. */
  receiptsPanel?: React.ReactNode;
  receiptsOpen?: boolean;
  receiptsWide?: boolean;
  /** Close the receipts panel (Esc when the receipt itself is empty). */
  onCloseReceipts?: () => void;
  /** Increment to move focus back to Receipt No. */
  focusReceiptToken?: number;
}

let rowSeq = 0;
function createRow(overrides: Partial<SaleRow> = {}): SaleRow {
  rowSeq += 1;
  return {
    id: `sale-row-${Date.now()}-${rowSeq}`,
    productName: '',
    productId: null,
    quantity: '1',
    committed: false,
    transactionId: null,
    ...overrides,
  };
}

function keyFor(target: FocusTarget): string {
  return target.kind === 'header' ? `header-${target.field}` : `${target.rowId}-${target.field}`;
}

function Kbd({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <kbd
      style={{
        display: 'inline-block',
        padding: '2px 6px',
        border: '1px solid var(--it-border)',
        borderBottomWidth: '2px',
        borderRadius: 'var(--it-r-sm)',
        backgroundColor: 'var(--it-card)',
        fontFamily: 'var(--it-font-mono)',
        fontSize: '11px',
        lineHeight: 1.4,
        color: 'var(--it-text-primary)',
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </kbd>
  );
}

const fieldStyle: React.CSSProperties = {
  width: '100%',
  padding: '5px 7px',
  border: '1px solid transparent',
  borderRadius: 'var(--it-r-sm)',
  backgroundColor: 'transparent',
  color: 'var(--it-text-primary)',
  fontSize: '13px',
  fontFamily: 'var(--it-font-ui)',
  outline: 'none',
  boxSizing: 'border-box',
};

const hintItems = [
  { id: 'ctrl-r', keys: 'Ctrl+R', label: 'recent receipts' },
  { id: 'ctrl-n', keys: 'Ctrl+N', label: 'navigation' },
  { id: 'enter', keys: 'Enter', label: 'next field / commit row' },
  { id: 'back', keys: 'Shift+Backspace', label: 'go back and edit previous field or row' },
  { id: 'save-empty', keys: 'Enter on empty product', label: 'save receipt' },
  { id: 'shift-enter', keys: 'Shift+Enter', label: 'save receipt now' },
  { id: 'esc', keys: 'Esc', label: 'discard receipt' },
];

/** Bottom bar for the Sale view. Rendered by the view so it stays below the entry log. */
export function SaleShortcutHints(): React.ReactElement {
  return (
    <div
      data-testid="sale-shortcut-hints"
      style={{
        flexShrink: 0,
        display: 'flex',
        flexWrap: 'wrap',
        gap: '12px 18px',
        marginTop: '10px',
        padding: '8px 10px',
        border: '1px solid var(--it-border)',
        borderRadius: 'var(--it-r-md)',
        backgroundColor: 'var(--it-surface)',
        fontSize: '11px',
        color: 'var(--it-text-secondary)',
      }}
    >
      {hintItems.map((hint) => (
        <span key={hint.id} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
          <Kbd>{hint.keys}</Kbd>
          <span>{hint.label}</span>
        </span>
      ))}
    </div>
  );
}

export function SaleReceiptEntry({
  allItems,
  suggestions,
  searchQuery,
  onSearchQueryChange,
  resolveProduct,
  validateReceipt,
  onSave,
  editMode,
  onCloseEdit,
  onOpenDuplicate,
  receiptsPanel,
  receiptsOpen = false,
  receiptsWide = true,
  onCloseReceipts,
  focusReceiptToken = 0,
}: SaleReceiptEntryProps): React.ReactElement {
  const [initialRows] = useState<SaleRow[]>(() => {
    if (!editMode) return [createRow()];
    return [
      ...editMode.lines.map((line) =>
        createRow({
          productName: line.product_name,
          productId: line.product_id,
          quantity: String(line.quantity),
          committed: true,
          transactionId: line.transaction_id,
        }),
      ),
      createRow({ isNew: true }),
    ];
  });
  const initialBlankRow = initialRows[initialRows.length - 1];

  const [receiptNumber, setReceiptNumber] = useState(editMode?.reference_number ?? '');
  const [customerName, setCustomerName] = useState(editMode?.customer_name ?? '');
  const [rows, setRows] = useState<SaleRow[]>(initialRows);
  const [focus, setFocus] = useState<FocusTarget>(() =>
    editMode
      ? { kind: 'row', rowId: initialBlankRow.id, field: 'product' }
      : { kind: 'header', field: 'receipt' },
  );
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [escArmed, setEscArmed] = useState(false);
  const [duplicateReceipt, setDuplicateReceipt] = useState<string | null>(null);

  const refs = useRef<Record<string, HTMLInputElement | null>>({});
  const validateSeq = useRef(0);

  const setFocusTarget = useCallback((target: FocusTarget): void => {
    setFocus(target);
    setEscArmed(false);
  }, []);

  useEffect(() => {
    const key = keyFor(focus);
    const timer = setTimeout(() => {
      const el = refs.current[key];
      if (el) {
        el.focus();
        if (focus.kind === 'header') {
          el.select();
        }
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [focus]);

  useEffect(() => {
    if (focusReceiptToken === 0) return;
    setFocus({ kind: 'header', field: 'receipt' });
    setEscArmed(false);
  }, [focusReceiptToken]);

  // Filter the same way the panel does so Enter selects exactly what is shown.
  const filteredAllItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || allItems.length === 0) return [];
    return allItems.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        (item.subtitle && item.subtitle.toLowerCase().includes(q)) ||
        (item.detail && item.detail.toLowerCase().includes(q)),
    );
  }, [allItems, searchQuery]);

  const panelItems = useMemo(() => {
    if (searchQuery.trim()) {
      return suggestions.length > 0 ? suggestions : filteredAllItems;
    }
    return allItems.length > 0 ? allItems : suggestions;
  }, [searchQuery, suggestions, filteredAllItems, allItems]);

  const resetSearch = useCallback((): void => {
    setHighlightedIndex(-1);
    onSearchQueryChange('');
  }, [onSearchQueryChange]);

  const resolveRowProduct = useCallback(
    (row: SaleRow, query: string): { id: string; name: string } | null => {
      const text = query.trim();
      if (!text) return null;
      const resolved = resolveProduct(text);
      if (resolved) return { id: resolved.id, name: resolved.label };
      if (row.productId && row.productName.trim().toLowerCase() === text.toLowerCase()) {
        return { id: row.productId, name: row.productName };
      }
      return null;
    },
    [resolveProduct],
  );

  const updateRow = useCallback((rowId: string, patch: Partial<SaleRow>): void => {
    setRows((prev) => prev.map((r) => (r.id === rowId ? { ...r, ...patch } : r)));
  }, []);

  const rowIndexById = useCallback(
    (rowId: string): number => rows.findIndex((r) => r.id === rowId),
    [rows],
  );

  // ── Header ────────────────────────────────────────────────────────────────

  const handleReceiptEnter = useCallback(async (): Promise<void> => {
    const trimmed = receiptNumber.trim();
    if (!trimmed) {
      setError('Receipt No. is required.');
      return;
    }
    if (!/^\d+$/.test(trimmed)) {
      setError('Receipt No. must contain digits only.');
      return;
    }
    const seq = ++validateSeq.current;
    const duplicate = await validateReceipt(trimmed);
    if (seq !== validateSeq.current) return;
    if (duplicate) {
      setError(duplicate);
      setDuplicateReceipt(trimmed);
      return;
    }
    setReceiptNumber(trimmed);
    setError(null);
    setDuplicateReceipt(null);
    setSuccess(null);
    setFocusTarget({ kind: 'header', field: 'customer' });
  }, [receiptNumber, validateReceipt, setFocusTarget]);

  const handleCustomerEnter = useCallback((): void => {
    setError(null);
    const blank = rows.find((r) => !r.committed) ?? rows[0] ?? createRow();
    if (rows.length === 0) setRows([blank]);
    setFocusTarget({ kind: 'row', rowId: blank.id, field: 'product' });
  }, [rows, setFocusTarget]);

  // ── Rows ──────────────────────────────────────────────────────────────────

  const pickProduct = useCallback(
    (rowId: string, item: SearchResultItem): void => {
      updateRow(rowId, {
        productName: item.label,
        productId: item.id,
        committed: false,
      });
      resetSearch();
      setError(null);
      setFocusTarget({ kind: 'row', rowId, field: 'qty' });
    },
    [updateRow, resetSearch, setFocusTarget],
  );

  const activeRowForPanel = useCallback((): SaleRow => {
    if (focus.kind === 'row') {
      const row = rows.find((r) => r.id === focus.rowId);
      if (row) return row;
    }
    const last = rows[rows.length - 1];
    if (last && !last.committed) return last;
    const created = createRow();
    setRows((prev) => [...prev, created]);
    return created;
  }, [focus, rows]);

  const handlePanelSelect = useCallback(
    (item: SearchResultItem): void => {
      const row = activeRowForPanel();
      updateRow(row.id, { productName: item.label, productId: item.id, committed: false });
      resetSearch();
      setError(null);
      setFocusTarget({ kind: 'row', rowId: row.id, field: 'qty' });
    },
    [activeRowForPanel, updateRow, resetSearch, setFocusTarget],
  );

  const commitRow = useCallback(
    (rowId: string): void => {
      const row = rows.find((r) => r.id === rowId);
      if (!row) return;
      const resolved = resolveRowProduct(row, row.productName);
      if (!resolved) {
        setError('Product not found — select it from the ALL PRODUCTS panel.');
        return;
      }
      const qty = Number(row.quantity);
      if (!Number.isFinite(qty) || qty < 1 || !Number.isInteger(qty)) {
        setError('Quantity must be at least 1.');
        return;
      }

      const committed: SaleRow = {
        ...row,
        productName: resolved.name,
        productId: resolved.id,
        quantity: String(qty),
        committed: true,
      };

      const index = rows.findIndex((r) => r.id === rowId);
      setRows((prev) => {
        const next = [...prev];
        next[index] = committed;
        return next;
      });
      setError(null);
      setSuccess(null);
      resetSearch();

      const nextRow = rows[index + 1];
      if (nextRow) {
        setFocusTarget({ kind: 'row', rowId: nextRow.id, field: 'product' });
      } else {
        const blank = createRow();
        setRows((prev) => {
          const next = [...prev];
          next[index] = committed;
          next.push(blank);
          return next;
        });
        setFocusTarget({ kind: 'row', rowId: blank.id, field: 'product' });
      }
    },
    [rows, resolveRowProduct, resetSearch, setFocusTarget],
  );

  const handleQtyKeyDown = useCallback(
    (row: SaleRow) =>
      (e: React.KeyboardEvent<HTMLInputElement>): void => {
        // Shift+Enter is the global save shortcut; let it bubble.
        if (e.key === 'Enter' && e.shiftKey) return;
        if (e.key !== 'Enter') return;
        e.preventDefault();
        commitRow(row.id);
      },
    [commitRow],
  );

  const removeRow = useCallback((rowId: string): void => {
    setRows((prev) => {
      const next = prev.filter((r) => r.id !== rowId);
      return next.length > 0 ? next : [createRow()];
    });
    setError(null);
    setSuccess(null);
  }, []);

  // ── Save / discard ────────────────────────────────────────────────────────

  const collectItems = useCallback((): { items: SaleReceiptItem[]; error: string | null } => {
    const items: SaleReceiptItem[] = [];
    for (const row of rows) {
      const text = row.productName.trim();
      const qty = Number(row.quantity);
      const hasQty = String(row.quantity).trim() !== '';
      if (!row.committed && !text) {
        if (hasQty && qty !== 1) {
          return { items: [], error: 'Finish or clear the current row before saving.' };
        }
        continue;
      }
      const resolved = resolveRowProduct(row, text);
      if (!resolved) {
        return {
          items: [],
          error: 'Product not found — select it from the ALL PRODUCTS panel.',
        };
      }
      if (!Number.isFinite(qty) || qty < 1 || !Number.isInteger(qty)) {
        return { items: [], error: 'Quantity must be at least 1.' };
      }
      items.push({
        productId: resolved.id,
        productName: resolved.name,
        quantity: qty,
        transactionId: row.transactionId,
      });
    }
    return { items, error: null };
  }, [rows, resolveRowProduct]);

  const attemptSave = useCallback(async (): Promise<void> => {
    if (saving) return;
    setSuccess(null);

    const editing = !!editMode;
    const receipt = editing ? editMode!.reference_number : receiptNumber.trim();
    if (!receipt) {
      setError('Receipt No. is required.');
      setFocusTarget({ kind: 'header', field: 'receipt' });
      return;
    }
    if (!/^\d+$/.test(receipt)) {
      setError('Receipt No. must contain digits only.');
      setFocusTarget({ kind: 'header', field: 'receipt' });
      return;
    }

    // A saved receipt is already unique; only a new receipt needs the check.
    if (!editing) {
      const duplicate = await validateReceipt(receipt);
      if (duplicate) {
        setError(duplicate);
        setDuplicateReceipt(receipt);
        setFocusTarget({ kind: 'header', field: 'receipt' });
        return;
      }
    }

    const collected = collectItems();
    if (collected.error) {
      setError(collected.error);
      return;
    }
    if (collected.items.length === 0) {
      setError('Add at least one item before saving the receipt.');
      return;
    }

    setSaving(true);
    setError(null);
    const result = await onSave({
      receiptNumber: receipt,
      customerName: customerName.trim() || null,
      items: collected.items,
    });
    setSaving(false);

    if (!result.ok) {
      setError(result.error ?? 'Could not save the receipt.');
      return;
    }

    if (editing) {
      setSuccess(result.message ?? `Receipt ${receipt} updated.`);
      onCloseEdit?.(true);
      return;
    }

    const units = collected.items.reduce((sum, item) => sum + item.quantity, 0);
    setSuccess(
      `Receipt ${receipt} saved — ${collected.items.length} item${
        collected.items.length === 1 ? '' : 's'
      }, ${units} unit${units === 1 ? '' : 's'}.`,
    );
    setReceiptNumber('');
    setCustomerName('');
    setRows([createRow()]);
    setEscArmed(false);
    resetSearch();
    setFocusTarget({ kind: 'header', field: 'receipt' });
  }, [
    saving,
    editMode,
    receiptNumber,
    validateReceipt,
    collectItems,
    onSave,
    customerName,
    onCloseEdit,
    resetSearch,
    setFocusTarget,
  ]);

  const handleProductKeyDown = useCallback(
    (row: SaleRow) =>
      (e: React.KeyboardEvent<HTMLInputElement>): void => {
        // Shift+Enter is the global save shortcut; let it bubble.
        if (e.key === 'Enter' && e.shiftKey) return;

        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          e.stopPropagation();
          setHighlightedIndex((prev) => {
            const count = panelItems.length;
            if (count === 0) return -1;
            const next = prev + (e.key === 'ArrowDown' ? 1 : -1);
            if (next < -1) return -1;
            if (next >= count) return count - 1;
            return next;
          });
          return;
        }

        if (e.key !== 'Enter') return;
        e.preventDefault();

        if (highlightedIndex >= 0 && highlightedIndex < panelItems.length) {
          pickProduct(row.id, panelItems[highlightedIndex]);
          return;
        }

        const text = row.productName.trim();
        if (!text) {
          const index = rowIndexById(row.id);
          if (index === rows.length - 1 && !row.committed) {
            void attemptSave();
          } else {
            setError('Select a product or remove this row.');
          }
          return;
        }

        const resolved = resolveRowProduct(row, text);
        if (!resolved) {
          setError('Product not found — select it from the ALL PRODUCTS panel.');
          return;
        }
        if (!row.productId || row.productName !== resolved.name) {
          updateRow(row.id, {
            productName: resolved.name,
            productId: resolved.id,
            committed: false,
          });
        }
        setError(null);
        resetSearch();
        setFocusTarget({ kind: 'row', rowId: row.id, field: 'qty' });
      },
    [
      panelItems,
      highlightedIndex,
      pickProduct,
      rowIndexById,
      rows.length,
      resolveRowProduct,
      updateRow,
      resetSearch,
      setFocusTarget,
      attemptSave,
    ],
  );

  const resetAll = useCallback((): void => {
    setReceiptNumber('');
    setCustomerName('');
    setRows([createRow()]);
    setError(null);
    setSuccess(null);
    setEscArmed(false);
    resetSearch();
    setFocusTarget({ kind: 'header', field: 'receipt' });
  }, [resetSearch, setFocusTarget]);

  const existingKey = rows
    .filter((r) => r.transactionId)
    .map((r) => `${r.transactionId}:${r.productId}:${r.quantity}`)
    .sort()
    .join('|');
  const initialKey = (editMode?.lines ?? [])
    .map((l) => `${l.transaction_id}:${l.product_id}:${l.quantity}`)
    .sort()
    .join('|');
  const hasAddedRows = rows.some(
    (r) =>
      !r.transactionId && (r.committed || r.productName.trim() !== '' || r.quantity.trim() !== '1'),
  );
  const customerChanged = (editMode?.customer_name ?? '') !== customerName.trim();
  const editDirty = !!editMode && (existingKey !== initialKey || hasAddedRows || customerChanged);

  const requestClose = useCallback((): void => {
    if (!onCloseEdit) return;
    if (editDirty && !window.confirm('Discard unsaved changes to this receipt?')) return;
    onCloseEdit(false);
  }, [editDirty, onCloseEdit]);

  const handleBack = useCallback((): void => {
    setEscArmed(false);
    setError(null);
    setSuccess(null);
    if (focus.kind === 'header') {
      if (focus.field === 'customer') {
        setFocusTarget({ kind: 'header', field: 'receipt' });
      }
      return;
    }

    const index = rowIndexById(focus.rowId);
    if (index < 0) return;
    const row = rows[index];

    if (focus.field === 'qty') {
      setFocusTarget({ kind: 'row', rowId: row.id, field: 'product' });
      return;
    }

    if (index > 0) {
      const prev = rows[index - 1];
      setFocusTarget({ kind: 'row', rowId: prev.id, field: 'qty' });
    } else {
      setFocusTarget({ kind: 'header', field: 'customer' });
    }
  }, [focus, rows, rowIndexById, setFocusTarget]);

  const handleGlobalKeyDown = useCallback(
    (e: React.KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (saving) return;
        const hasContent =
          receiptNumber.trim() !== '' ||
          customerName.trim() !== '' ||
          rows.some((r) => r.committed || r.productName.trim() !== '' || r.quantity.trim() !== '1');
        // A loaded receipt with no edits closes on one Esc.
        if (editMode && !editDirty) {
          setEscArmed(false);
          requestClose();
          return;
        }
        if (!hasContent) {
          setEscArmed(false);
          setError(null);
          setSuccess(null);
          if (receiptsOpen && onCloseReceipts) onCloseReceipts();
          return;
        }
        if (escArmed) {
          if (editMode) requestClose();
          else resetAll();
        } else {
          setEscArmed(true);
          setError(
            editMode
              ? 'Press Esc again to close this receipt without saving.'
              : 'Press Esc again to discard this receipt.',
          );
        }
        return;
      }

      if (e.key === 'Enter' && e.shiftKey) {
        e.preventDefault();
        void attemptSave();
        return;
      }

      if (e.key === 'Backspace' && e.shiftKey) {
        e.preventDefault();
        handleBack();
        return;
      }

      if (e.key !== 'Escape') {
        setEscArmed(false);
      }
    },
    [
      saving,
      receiptNumber,
      customerName,
      rows,
      escArmed,
      resetAll,
      attemptSave,
      handleBack,
      editMode,
      editDirty,
      requestClose,
      receiptsOpen,
      onCloseReceipts,
    ],
  );

  // ── Render ────────────────────────────────────────────────────────────────

  const headerLocked = focus.kind === 'row';
  const editing = !!editMode;
  const committedRows = rows.filter((r) => r.committed);
  const totalUnits = committedRows.reduce((sum, r) => sum + (Number(r.quantity) || 0), 0);
  const activeRowId = focus.kind === 'row' ? focus.rowId : null;

  const headerInputStyle = (enabled: boolean): React.CSSProperties => ({
    ...fieldStyle,
    border: enabled ? '1px solid var(--it-border)' : '1px solid transparent',
    backgroundColor: enabled ? 'var(--it-card)' : 'var(--it-surface)',
    color: enabled ? 'var(--it-text-primary)' : 'var(--it-text-secondary)',
    cursor: enabled ? 'text' : 'default',
  });

  return (
    <div
      data-testid="sale-receipt-entry"
      onKeyDown={handleGlobalKeyDown}
      style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }}
    >
      {/* Edit-mode banner */}
      {editing && (
        <div
          data-testid="sale-edit-banner"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
            padding: '8px 12px',
            marginBottom: '10px',
            border: '1px solid var(--amber)',
            borderRadius: 'var(--it-r-md)',
            backgroundColor: 'var(--amber-tint)',
            color: 'var(--amber-ink)',
            fontSize: '12px',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
            <PencilLine size={16} aria-hidden="true" />
            <span>
              Editing saved receipt <strong>#{editMode!.reference_number}</strong>
              {editMode!.first_saved_at && (
                <span style={{ fontWeight: 400 }}>
                  {' '}
                  · saved {new Date(editMode!.first_saved_at).toLocaleString()}
                </span>
              )}
            </span>
          </span>
          <button
            type="button"
            onClick={requestClose}
            disabled={saving}
            data-testid="sale-close-edit"
            style={{
              border: '1px solid var(--amber)',
              background: 'var(--it-card)',
              color: 'var(--amber-ink)',
              borderRadius: 'var(--it-r-sm)',
              padding: '3px 8px',
              fontSize: '11px',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Close without saving
          </button>
        </div>
      )}
      {/* Receipt header */}
      <div
        data-testid="sale-receipt-header"
        style={{
          display: 'flex',
          gap: '16px',
          flexWrap: 'wrap',
          alignItems: 'flex-end',
          padding: '12px 14px',
          marginBottom: '14px',
          border: '1px solid var(--it-border)',
          borderRadius: 'var(--it-r-md)',
          backgroundColor: 'var(--it-surface)',
        }}
      >
        <div style={{ flex: '1 1 220px', minWidth: '180px' }}>
          <label
            htmlFor="sale-receipt-number"
            style={{
              display: 'block',
              marginBottom: '4px',
              fontSize: '11px',
              fontWeight: 600,
              textTransform: 'uppercase',
              letterSpacing: 'var(--it-tracking-label)',
              color: 'var(--it-text-secondary)',
            }}
          >
            Receipt No. *
          </label>
          <div style={{ position: 'relative' }}>
            <input
              id="sale-receipt-number"
              data-testid="sale-receipt-number"
              ref={(el) => {
                refs.current['header-receipt'] = el;
              }}
              data-primary-focus="sale-receipt"
              value={receiptNumber}
              disabled={headerLocked || saving || editing}
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => {
                // Receipt numbers are numeric; strip anything else as it is typed
                // or pasted so an invalid value can never be committed.
                setReceiptNumber(e.target.value.replace(/\D/g, ''));
                setError(null);
                setDuplicateReceipt(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleReceiptEnter();
                }
              }}
              placeholder="Enter receipt number"
              style={{
                ...headerInputStyle(!headerLocked && !editing),
                paddingRight: editing ? '30px' : undefined,
                cursor: editing ? 'default' : undefined,
              }}
            />
            {editing && (
              <Lock
                size={12}
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  right: '10px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--it-text-secondary)',
                  pointerEvents: 'none',
                }}
              />
            )}
          </div>
        </div>

        <div style={{ flex: '1 1 260px', minWidth: '200px' }}>
          <label
            htmlFor="sale-customer-name"
            style={{
              display: 'block',
              marginBottom: '4px',
              fontSize: '11px',
              fontWeight: 600,
              textTransform: 'uppercase',
              letterSpacing: 'var(--it-tracking-label)',
              color: 'var(--it-text-secondary)',
            }}
          >
            Customer Name <span style={{ fontWeight: 400 }}>(optional)</span>
          </label>
          <input
            id="sale-customer-name"
            data-testid="sale-customer-name"
            ref={(el) => {
              refs.current['header-customer'] = el;
            }}
            value={customerName}
            disabled={saving || (headerLocked && !editing)}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => {
              setCustomerName(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleCustomerEnter();
              }
            }}
            placeholder="As written on the paper receipt"
            style={headerInputStyle(!(headerLocked && !editing))}
          />
        </div>

        {headerLocked && !editing && (
          <span
            title="Receipt header locked — Shift+Backspace to edit"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              paddingBottom: '6px',
              fontSize: '11px',
              color: 'var(--it-text-secondary)',
            }}
          >
            <Lock size={12} aria-hidden="true" /> Locked
          </span>
        )}
      </div>

      {error && (
        <div
          className="it-toast it-toast--error"
          data-testid="sale-error-banner"
          style={{ marginBottom: duplicateReceipt ? '8px' : '12px' }}
        >
          <AlertCircle size={16} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
      {duplicateReceipt && onOpenDuplicate && (
        <div style={{ marginBottom: '12px' }}>
          <button
            type="button"
            onClick={() => onOpenDuplicate(duplicateReceipt)}
            data-testid="sale-open-duplicate"
            style={{
              border: '1px solid var(--amber)',
              background: 'var(--amber-tint)',
              color: 'var(--amber-ink)',
              borderRadius: 'var(--it-r-sm)',
              padding: '4px 10px',
              fontSize: '12px',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Open it to add entries
          </button>
        </div>
      )}
      {success && (
        <div
          className="it-toast it-toast--success"
          data-testid="sale-success-banner"
          style={{ marginBottom: '12px' }}
        >
          <Check size={16} aria-hidden="true" />
          <span>{success}</span>
        </div>
      )}

      <div
        style={{ display: 'flex', gap: '24px', flex: '1 1 auto', minHeight: 0, overflow: 'hidden' }}
      >
        {/* Left: item rows + hints + footer */}
        <div style={{ flex: '1 1 auto', minWidth: '520px', minHeight: 0, overflowY: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
            <thead>
              <tr
                style={{
                  borderBottom: '2px solid var(--ink)',
                  fontSize: '11px',
                  fontWeight: 600,
                  color: 'var(--it-text-secondary)',
                }}
              >
                <th style={{ width: '36px', padding: '6px 0', textAlign: 'center' }}>#</th>
                <th style={{ padding: '6px 6px', textAlign: 'left', fontWeight: 600 }}>Product</th>
                <th
                  style={{ width: '90px', padding: '6px 6px', textAlign: 'left', fontWeight: 600 }}
                >
                  Qty
                </th>
                <th style={{ width: '52px' }} />
                <th style={{ width: '64px' }} />
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => {
                const isActiveRow = activeRowId === row.id;
                const productActive =
                  isActiveRow && focus.kind === 'row' && focus.field === 'product';
                const qtyActive = isActiveRow && focus.kind === 'row' && focus.field === 'qty';
                const rowEditable = !row.committed || isActiveRow;

                return (
                  <tr
                    key={row.id}
                    style={{
                      borderBottom: '1px solid var(--it-border)',
                      backgroundColor: isActiveRow ? 'var(--amber-tint)' : 'transparent',
                      opacity: row.committed && !isActiveRow ? 0.72 : 1,
                    }}
                  >
                    <td
                      style={{
                        padding: '5px 6px',
                        textAlign: 'center',
                        fontSize: '11px',
                        color: 'var(--it-text-secondary)',
                        fontFamily: 'var(--it-font-mono)',
                      }}
                    >
                      {rowIndex + 1}
                    </td>
                    <td style={{ padding: '3px 4px' }}>
                      <input
                        data-testid={`cell-${rowIndex}-product`}
                        data-primary-focus={
                          rowIndex === rows.length - 1 ? 'sale-product' : undefined
                        }
                        ref={(el) => {
                          refs.current[`${row.id}-product`] = el;
                        }}
                        value={row.productName}
                        placeholder={
                          row.committed ? '' : isActiveRow ? 'Scan or type product…' : ''
                        }
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        disabled={!rowEditable || saving}
                        onChange={(e) => {
                          updateRow(row.id, {
                            productName: e.target.value,
                            productId: null,
                            committed: false,
                          });
                          setHighlightedIndex(-1);
                          onSearchQueryChange(e.target.value);
                          setError(null);
                        }}
                        onFocus={() => {
                          setFocus({ kind: 'row', rowId: row.id, field: 'product' });
                          onSearchQueryChange(row.productName);
                        }}
                        onKeyDown={handleProductKeyDown(row)}
                        style={{
                          ...fieldStyle,
                          border:
                            productActive && rowEditable
                              ? '2px solid var(--it-accent)'
                              : '1px solid transparent',
                          backgroundColor:
                            productActive && rowEditable ? 'var(--it-card)' : 'transparent',
                          color: rowEditable
                            ? 'var(--it-text-primary)'
                            : 'var(--it-text-secondary)',
                        }}
                      />
                    </td>
                    <td style={{ padding: '3px 4px' }}>
                      <input
                        data-testid={`cell-${rowIndex}-quantity`}
                        ref={(el) => {
                          refs.current[`${row.id}-qty`] = el;
                        }}
                        type="number"
                        min={1}
                        value={row.quantity}
                        autoComplete="off"
                        disabled={!rowEditable || saving}
                        onChange={(e) => {
                          updateRow(row.id, { quantity: e.target.value, committed: false });
                          setError(null);
                        }}
                        onFocus={() => {
                          setFocus({ kind: 'row', rowId: row.id, field: 'qty' });
                        }}
                        onKeyDown={handleQtyKeyDown(row)}
                        style={{
                          ...fieldStyle,
                          fontFamily: 'var(--it-font-mono)',
                          border:
                            qtyActive && rowEditable
                              ? '2px solid var(--it-accent)'
                              : '1px solid transparent',
                          backgroundColor:
                            qtyActive && rowEditable ? 'var(--it-card)' : 'transparent',
                          color: rowEditable
                            ? 'var(--it-text-primary)'
                            : 'var(--it-text-secondary)',
                        }}
                      />
                    </td>
                    <td
                      style={{
                        padding: '3px 4px',
                        textAlign: 'center',
                        fontSize: '11px',
                        color: 'var(--it-text-secondary)',
                        fontFamily: 'var(--it-font-mono)',
                      }}
                    >
                      {row.isNew && editing ? (
                        <span
                          data-testid={`row-new-${rowIndex}`}
                          style={{
                            display: 'inline-block',
                            fontSize: '9px',
                            fontWeight: 700,
                            letterSpacing: '0.04em',
                            padding: '1px 4px',
                            borderRadius: 'var(--it-r-sm)',
                            border: '1px solid var(--amber)',
                            color: 'var(--amber-ink)',
                            backgroundColor: 'var(--amber-tint)',
                          }}
                        >
                          NEW
                        </span>
                      ) : null}
                    </td>
                    <td style={{ padding: '3px 4px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {row.committed && (
                        <span
                          data-testid={`row-committed-${rowIndex}`}
                          title="Committed"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            color: 'var(--it-accent)',
                            marginRight: '6px',
                          }}
                        >
                          <Check size={14} aria-hidden="true" />
                        </span>
                      )}
                      <button
                        type="button"
                        data-testid={`row-remove-${rowIndex}`}
                        title="Remove item"
                        onClick={() => removeRow(row.id)}
                        disabled={saving}
                        style={{
                          background: 'none',
                          border: 'none',
                          cursor: 'pointer',
                          color: 'var(--it-text-secondary)',
                          padding: '3px 4px',
                          lineHeight: 1,
                        }}
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {/* Footer summary */}
          <div
            data-testid="sale-footer-summary"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              gap: '12px',
              marginTop: '8px',
              fontSize: '12px',
              color: 'var(--it-text-secondary)',
              fontFamily: 'var(--it-font-mono)',
            }}
          >
            <span>
              {committedRows.length} item{committedRows.length === 1 ? '' : 's'} committed
            </span>
            <span>
              {totalUnits} unit{totalUnits === 1 ? '' : 's'} total
            </span>
          </div>
          {saving && (
            <div style={{ marginTop: '6px', fontSize: '12px', color: 'var(--it-text-secondary)' }}>
              Saving…
            </div>
          )}
        </div>

        {/* ALL PRODUCTS panel — always visible; live filtering drives row entry. */}
        <div
          style={{
            flex: '0 0 320px',
            width: '320px',
            maxWidth: '320px',
            minHeight: 0,
            alignSelf: 'flex-start',
            display: 'flex',
          }}
        >
          <LiveSearchPanel
            query={searchQuery}
            results={suggestions}
            allItems={allItems}
            onSelect={handlePanelSelect}
            highlightedIndex={highlightedIndex}
            onHighlightedIndexChange={setHighlightedIndex}
            onHistorySelect={(term) => {
              onSearchQueryChange(term);
              setHighlightedIndex(-1);
            }}
            showHistory={false}
            dataTestid="live-search-panel"
          />
        </div>

        {/* Recent receipts — an additional column on wide layouts. */}
        {receiptsOpen && receiptsWide && (
          <div
            data-testid="recent-receipts-column"
            style={{
              flex: '0 0 320px',
              width: '320px',
              maxWidth: '320px',
              minHeight: 0,
              alignSelf: 'flex-start',
              display: 'flex',
            }}
          >
            {receiptsPanel}
          </div>
        )}
      </div>
    </div>
  );
}
