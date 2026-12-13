import React, { useEffect, useMemo, useRef } from 'react';
import { Loader2, Receipt, Search, X } from 'lucide-react';
import type { RecentReceipt } from '../services/tauriTransactionService';

export interface RecentReceiptsSidebarProps {
  receipts: RecentReceipt[];
  total: number;
  search: string;
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  activeReference: string | null;
  onSearchChange: (value: string) => void;
  onSelect: (receiptNumber: string) => void;
  onLoadMore: () => void;
  /** Index into the flattened receipt list that is keyboard-highlighted. */
  highlightedIndex?: number;
  onHighlightedIndexChange?: (index: number) => void;
  /** Lets the view focus the search box from the Ctrl+R shortcut. */
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  /** Renders a close button (used by the narrow-window drawer). */
  onClose?: () => void;
}

/** Local calendar day label for the receipt group headers. */
export function receiptDayLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Earlier';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfDay) / 86_400_000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * Saved sale receipts, grouped by day. Matches the ALL PRODUCTS panel's width,
 * height, border, radius and shadow so the two read as sibling panels.
 */
export const RecentReceiptsSidebar: React.FC<RecentReceiptsSidebarProps> = ({
  receipts,
  total,
  search,
  loading,
  hasMore,
  loadingMore,
  activeReference,
  onSearchChange,
  onSelect,
  onLoadMore,
  highlightedIndex = -1,
  onHighlightedIndexChange,
  searchInputRef,
  onClose,
}) => {
  const listRef = useRef<HTMLDivElement | null>(null);

  const indexByRef = useMemo(
    () => new Map(receipts.map((receipt, index) => [receipt.reference_number, index])),
    [receipts],
  );

  useEffect(() => {
    if (highlightedIndex < 0 || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(
      `[data-receipt-index="${highlightedIndex}"]`,
    );
    el?.scrollIntoView({ block: 'nearest' });
  }, [highlightedIndex]);

  const groups = useMemo(() => {
    const result: Array<{ label: string; items: RecentReceipt[] }> = [];
    for (const receipt of receipts) {
      const label = receiptDayLabel(receipt.first_saved_at);
      const last = result[result.length - 1];
      if (last && last.label === label) last.items.push(receipt);
      else result.push({ label, items: [receipt] });
    }
    return result;
  }, [receipts]);

  return (
    <div
      data-testid="recent-receipts-sidebar"
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        maxHeight: '400px',
        minHeight: 0,
        border: '1px solid var(--it-border)',
        borderRadius: 'var(--it-r-md)',
        backgroundColor: 'var(--it-card)',
        boxShadow: 'var(--it-shadow-md)',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          flex: '0 0 auto',
          padding: '12px 14px',
          borderBottom: '1px solid var(--it-border)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            marginBottom: '10px',
          }}
        >
          <Receipt size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span
            style={{
              fontSize: '11px',
              fontWeight: 600,
              textTransform: 'uppercase',
              letterSpacing: 'var(--it-tracking-label)',
              color: 'var(--it-text-secondary)',
              whiteSpace: 'nowrap',
            }}
          >
            Recent receipts
          </span>
          <span
            style={{
              fontFamily: 'var(--it-font-mono)',
              fontVariantNumeric: 'tabular-nums',
              fontSize: '11px',
              color: 'var(--it-text-secondary)',
            }}
          >
            {total}
          </span>
          <div style={{ flex: 1 }} />
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close recent receipts"
              data-testid="recent-receipts-close"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '24px',
                height: '24px',
                padding: 0,
                border: 'none',
                background: 'none',
                color: 'var(--it-text-secondary)',
                cursor: 'pointer',
                flexShrink: 0,
              }}
            >
              <X size={15} aria-hidden="true" />
            </button>
          )}
        </div>
        <div style={{ position: 'relative' }}>
          <Search
            size={13}
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: 9,
              top: '50%',
              transform: 'translateY(-50%)',
              color: 'var(--it-text-secondary)',
              pointerEvents: 'none',
            }}
          />
          <input
            ref={searchInputRef as React.Ref<HTMLInputElement>}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const count = receipts.length;
                if (count === 0) return;
                const delta = e.key === 'ArrowDown' ? 1 : -1;
                const next =
                  highlightedIndex < 0
                    ? e.key === 'ArrowDown'
                      ? 0
                      : count - 1
                    : (highlightedIndex + delta + count) % count;
                onHighlightedIndexChange?.(next);
              } else if (e.key === 'Enter') {
                e.preventDefault();
                if (highlightedIndex >= 0 && highlightedIndex < receipts.length) {
                  onSelect(receipts[highlightedIndex].reference_number);
                }
              }
            }}
            placeholder="Search receipt or customer…"
            aria-label="Search recent receipts"
            data-testid="recent-receipts-search"
            autoComplete="off"
            spellCheck={false}
            style={{
              width: '100%',
              height: '32px',
              boxSizing: 'border-box',
              padding: '0 8px 0 28px',
              fontSize: '12px',
              border: '1px solid var(--it-border)',
              borderRadius: 'var(--it-r-sm)',
              backgroundColor: 'var(--it-card)',
              color: 'var(--it-text-primary)',
              outline: 'none',
            }}
          />
        </div>
      </div>

      <div
        ref={listRef}
        style={{
          flex: '1 1 auto',
          overflowY: 'auto',
          minHeight: 0,
          scrollbarGutter: 'stable',
        }}
      >
        {loading && receipts.length === 0 ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '16px 14px',
              fontSize: '12px',
              color: 'var(--it-text-secondary)',
            }}
          >
            <Loader2 size={14} className="spin" /> Loading receipts…
          </div>
        ) : receipts.length === 0 ? (
          <div
            data-testid="recent-receipts-empty"
            style={{
              padding: '24px 14px',
              textAlign: 'center',
              fontSize: '12px',
              color: 'var(--it-text-secondary)',
            }}
          >
            {search.trim() ? 'No receipts match' : 'No saved receipts yet'}
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.label}>
              <div
                style={{
                  position: 'sticky',
                  top: 0,
                  zIndex: 1,
                  padding: '6px 14px',
                  fontSize: '10px',
                  fontWeight: 600,
                  textTransform: 'uppercase',
                  letterSpacing: 'var(--it-tracking-label)',
                  color: 'var(--it-text-secondary)',
                  backgroundColor: 'var(--it-surface)',
                  borderBottom: '1px solid var(--it-border)',
                }}
              >
                {group.label}
              </div>
              {group.items.map((receipt) => {
                const active = receipt.reference_number === activeReference;
                const index = indexByRef.get(receipt.reference_number) ?? -1;
                const highlighted = index === highlightedIndex;
                return (
                  <button
                    key={receipt.reference_number}
                    type="button"
                    onClick={() => onSelect(receipt.reference_number)}
                    data-testid={`recent-receipt-${receipt.reference_number}`}
                    data-receipt-index={index}
                    data-highlighted={highlighted ? 'true' : undefined}
                    className={highlighted ? 'it-receipt-highlighted' : undefined}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                      width: '100%',
                      textAlign: 'left',
                      padding: '10px 14px',
                      border: 'none',
                      borderBottom: '1px solid var(--it-border)',
                      borderLeft: highlighted
                        ? '4px solid var(--it-selected-bar)'
                        : active
                          ? '3px solid var(--amber)'
                          : '3px solid transparent',
                      backgroundColor: highlighted
                        ? 'var(--it-selected-bg)'
                        : active
                          ? 'var(--amber-tint)'
                          : 'transparent',
                      color: highlighted ? 'var(--it-selected-fg)' : 'var(--it-text-primary)',
                      fontWeight: highlighted ? 700 : 400,
                      cursor: 'pointer',
                    }}
                  >
                    <span
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        width: '100%',
                      }}
                    >
                      <span
                        style={{
                          fontFamily: 'var(--it-font-mono)',
                          fontSize: '12px',
                          fontWeight: 600,
                        }}
                      >
                        #{receipt.reference_number}
                      </span>
                      {receipt.edited && (
                        <span
                          title="This receipt has been edited"
                          style={{
                            fontSize: '9px',
                            fontWeight: 700,
                            textTransform: 'uppercase',
                            letterSpacing: '0.04em',
                            padding: '1px 4px',
                            borderRadius: 'var(--it-r-sm)',
                            border: '1px solid var(--amber)',
                            color: 'var(--amber-ink)',
                            backgroundColor: 'var(--amber-tint)',
                          }}
                        >
                          edited
                        </span>
                      )}
                      <span style={{ flex: 1 }} />
                      <span
                        style={{
                          fontFamily: 'var(--it-font-mono)',
                          fontVariantNumeric: 'tabular-nums',
                          fontSize: '10px',
                          color: 'var(--it-text-secondary)',
                          flexShrink: 0,
                        }}
                      >
                        {formatTime(receipt.first_saved_at)}
                      </span>
                    </span>
                    <span
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        width: '100%',
                        fontSize: '12px',
                        color: 'var(--it-text-secondary)',
                      }}
                    >
                      <span
                        style={{
                          flex: '1 1 auto',
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {receipt.customer_name?.trim() || 'No name'}
                      </span>
                      <span
                        style={{
                          flexShrink: 0,
                          fontFamily: 'var(--it-font-mono)',
                          fontVariantNumeric: 'tabular-nums',
                          fontSize: '11px',
                        }}
                      >
                        {receipt.item_count} item{receipt.item_count === 1 ? '' : 's'} ·{' '}
                        {receipt.total_units} unit{receipt.total_units === 1 ? '' : 's'}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          ))
        )}

        {hasMore && (
          <button
            type="button"
            onClick={onLoadMore}
            disabled={loadingMore}
            data-testid="recent-receipts-load-more"
            style={{
              width: '100%',
              padding: '8px',
              border: 'none',
              borderTop: '1px solid var(--it-border)',
              background: 'var(--it-surface)',
              color: 'var(--it-text-secondary)',
              fontSize: '11px',
              cursor: loadingMore ? 'default' : 'pointer',
            }}
          >
            {loadingMore ? 'Loading…' : 'Load more'}
          </button>
        )}
      </div>
    </div>
  );
};

export default RecentReceiptsSidebar;
