import React, { useMemo } from 'react';
import { Loader2, Receipt, Search } from 'lucide-react';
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
 * Right-column replacement for the ALL PRODUCTS panel. Reads saved receipts
 * from SQLite, grouped by receipt number and day, newest first.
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
}) => {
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
        minHeight: 0,
        height: '100%',
        border: '1px solid var(--it-border)',
        borderRadius: 'var(--it-r-md)',
        backgroundColor: 'var(--it-card)',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          padding: '10px 12px',
          borderBottom: '1px solid var(--it-border)',
          backgroundColor: 'var(--it-surface)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: '8px',
          }}
        >
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '11px',
              fontWeight: 600,
              textTransform: 'uppercase',
              letterSpacing: 'var(--it-tracking-label)',
              color: 'var(--it-text-secondary)',
            }}
          >
            <Receipt size={13} aria-hidden="true" /> Recent receipts
          </span>
          <span
            style={{
              fontFamily: 'var(--it-font-mono)',
              fontSize: '11px',
              color: 'var(--it-text-secondary)',
            }}
          >
            {total}
          </span>
        </div>
        <div style={{ position: 'relative' }}>
          <Search
            size={13}
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: 8,
              top: '50%',
              transform: 'translateY(-50%)',
              color: 'var(--it-text-secondary)',
            }}
          />
          <input
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Search receipt or customer…"
            aria-label="Search recent receipts"
            data-testid="recent-receipts-search"
            style={{
              width: '100%',
              boxSizing: 'border-box',
              padding: '6px 8px 6px 26px',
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

      <div style={{ flex: '1 1 auto', overflowY: 'auto', minHeight: 0 }}>
        {loading && receipts.length === 0 ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '16px',
              fontSize: '12px',
              color: 'var(--it-text-secondary)',
            }}
          >
            <Loader2 size={14} className="spin" /> Loading receipts…
          </div>
        ) : receipts.length === 0 ? (
          <div
            style={{
              padding: '24px 16px',
              textAlign: 'center',
              fontSize: '12px',
              color: 'var(--it-text-secondary)',
            }}
          >
            {search.trim() ? 'No receipts match that search.' : 'No saved receipts yet.'}
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.label}>
              <div
                style={{
                  position: 'sticky',
                  top: 0,
                  padding: '5px 12px',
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
                return (
                  <button
                    key={receipt.reference_number}
                    type="button"
                    onClick={() => onSelect(receipt.reference_number)}
                    data-testid={`recent-receipt-${receipt.reference_number}`}
                    style={{
                      display: 'block',
                      width: '100%',
                      textAlign: 'left',
                      padding: '8px 12px',
                      border: 'none',
                      borderBottom: '1px solid var(--it-border)',
                      borderLeft: active ? '3px solid var(--amber)' : '3px solid transparent',
                      backgroundColor: active ? 'var(--amber-tint)' : 'transparent',
                      color: 'var(--it-text-primary)',
                      cursor: 'pointer',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '8px',
                      }}
                    >
                      <span
                        style={{
                          fontFamily: 'var(--it-font-mono)',
                          fontSize: '12px',
                          fontWeight: 600,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                        }}
                      >
                        #{receipt.reference_number}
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
                      </span>
                      <span
                        style={{
                          fontFamily: 'var(--it-font-mono)',
                          fontSize: '10px',
                          color: 'var(--it-text-secondary)',
                        }}
                      >
                        {formatTime(receipt.first_saved_at)}
                      </span>
                    </div>
                    <div
                      style={{
                        fontSize: '12px',
                        color: 'var(--it-text-secondary)',
                        marginTop: '2px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {receipt.customer_name?.trim() || 'No name'}
                    </div>
                    <div
                      style={{
                        fontSize: '11px',
                        color: 'var(--it-text-secondary)',
                        marginTop: '2px',
                        fontFamily: 'var(--it-font-mono)',
                      }}
                    >
                      {receipt.item_count} item{receipt.item_count === 1 ? '' : 's'} ·{' '}
                      {receipt.total_units} unit{receipt.total_units === 1 ? '' : 's'}
                    </div>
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
