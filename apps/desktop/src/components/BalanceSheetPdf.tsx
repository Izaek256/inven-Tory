import React from 'react';
import { Document, Font, Page, Text, View, StyleSheet } from '@react-pdf/renderer';
import { BalanceSheetRow } from '../utils/balanceSheetUtils';

// ── Font registration ─────────────────────────────────────────────────────────
// Standard PDF font names ('Helvetica', 'Courier', etc.) cause a fontkit crash
// in @react-pdf/renderer v4 when no font metrics are found. We register the
// bundled Arial TTF files instead — they are always available offline in the
// Tauri webview and match the system's UI font on Windows.
const getFontUrl = (path: string): string => {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${path}`;
  }
  return path;
};

Font.register({
  family: 'BalanceSheetFont',
  fonts: [
    { src: getFontUrl('/fonts/arial.ttf'), fontWeight: 400 },
    { src: getFontUrl('/fonts/arialbd.ttf'), fontWeight: 700 },
  ],
});

Font.registerHyphenationCallback((word) => [word]);

// ── Design tokens (mirrors tokens.css — duplicated here for PDF isolation) ───
const TOKEN = {
  // Colors — light theme values, PDF is always rendered on white
  ink: '#05080a',
  inkMuted: '#474e43',
  inkFaint: '#6a7166',
  teal: '#1f5b54',
  tealLight: '#e2eeeb',
  amber: '#b35f00',
  green: '#2e7d4f',
  red: '#b3402f',
  paper: '#fbfbf8',
  border: '#8a9183',
  borderLight: '#d4d8cf',

  // Typography
  fontUi: 'BalanceSheetFont',
} as const;

// ── Column layout ─────────────────────────────────────────────────────────────
const COL = {
  idx: 0.4, // row number
  product: 4.5, // product name
  numeric: 1.5, // Opening / In / Out / Closing
} as const;

const CELL_H_PAD = '8px';
const CELL_V_PAD = '5px';
const CELL_PAD = `${CELL_V_PAD} ${CELL_H_PAD}`;

interface BalanceSheetPdfProps {
  rows: BalanceSheetRow[];
  generatedAt: string;
  storeName: string;
  bookDate: string;
}

const styles = StyleSheet.create({
  page: {
    paddingTop: 40,
    paddingBottom: 40,
    paddingLeft: 36,
    paddingRight: 36,
    fontSize: 9,
    fontFamily: TOKEN.fontUi,
    backgroundColor: '#ffffff',
    color: TOKEN.ink,
  },

  // ── Header ────────────────────────────────────────────────────────────────
  headerBar: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    marginBottom: 20,
    paddingBottom: 14,
    borderBottom: `2pt solid ${TOKEN.teal}`,
  },
  headerLeft: {
    flex: 1,
  },
  brandLine: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 6,
  },
  brandDot: {
    width: 10,
    height: 10,
    backgroundColor: TOKEN.teal,
    marginRight: 7,
    // square — no borderRadius in react-pdf
  },
  brandName: {
    fontSize: 11,
    fontWeight: 'bold',
    color: TOKEN.teal,
    letterSpacing: '0.5pt',
    textTransform: 'uppercase',
  },
  docTitle: {
    fontSize: 18,
    fontWeight: 'bold',
    color: TOKEN.ink,
    marginBottom: 3,
  },
  docSubtitle: {
    fontSize: 9,
    color: TOKEN.inkMuted,
  },
  headerRight: {
    alignItems: 'flex-end',
  },
  metaLabel: {
    fontSize: 7,
    color: TOKEN.inkFaint,
    textTransform: 'uppercase',
    letterSpacing: '0.4pt',
    marginBottom: 1,
  },
  metaValue: {
    fontSize: 9,
    color: TOKEN.ink,
    fontWeight: 'bold',
    marginBottom: 6,
  },

  // ── Summary strip ─────────────────────────────────────────────────────────
  summaryStrip: {
    flexDirection: 'row',
    backgroundColor: TOKEN.tealLight,
    border: `0.5pt solid ${TOKEN.teal}`,
    marginBottom: 14,
    padding: '8px 10px',
  },
  summaryBlock: {
    flex: 1,
    alignItems: 'center',
  },
  summaryBlockBordered: {
    flex: 1,
    alignItems: 'center',
    borderLeft: `0.5pt solid ${TOKEN.teal}`,
  },
  summaryLabel: {
    fontSize: 7,
    color: TOKEN.teal,
    textTransform: 'uppercase',
    letterSpacing: '0.4pt',
    marginBottom: 2,
  },
  summaryValue: {
    fontSize: 13,
    fontWeight: 'bold',
    color: TOKEN.ink,
  },
  summaryValueSmall: {
    fontSize: 10,
    fontWeight: 'bold',
    color: TOKEN.teal,
  },

  // ── Table ─────────────────────────────────────────────────────────────────
  table: {},
  tableHeaderRow: {
    flexDirection: 'row',
    backgroundColor: TOKEN.teal,
    borderBottom: `1pt solid ${TOKEN.teal}`,
  },
  tableRow: {
    flexDirection: 'row',
    borderBottom: `0.5pt solid ${TOKEN.borderLight}`,
    backgroundColor: '#ffffff',
  },
  tableRowAlt: {
    flexDirection: 'row',
    borderBottom: `0.5pt solid ${TOKEN.borderLight}`,
    backgroundColor: TOKEN.paper,
  },
  tableRowLow: {
    flexDirection: 'row',
    borderBottom: `0.5pt solid ${TOKEN.borderLight}`,
    backgroundColor: '#fff5f4', // subtle red tint for zero/low stock
  },

  // Header cells — text colour overrides applied inline
  hCell: {
    padding: CELL_PAD,
    fontSize: 7,
    fontWeight: 'bold',
    textTransform: 'uppercase',
    letterSpacing: '0.4pt',
    color: '#ffffff',
  },
  hCellRight: {
    padding: CELL_PAD,
    fontSize: 7,
    fontWeight: 'bold',
    textTransform: 'uppercase',
    letterSpacing: '0.4pt',
    color: '#ffffff',
    textAlign: 'right',
  },

  // Data cells
  dCellIdx: {
    padding: CELL_PAD,
    fontSize: 8,
    color: TOKEN.inkFaint,
    textAlign: 'center',
  },
  dCellProduct: {
    padding: CELL_PAD,
    fontSize: 9,
    fontWeight: 'bold',
    color: TOKEN.ink,
  },
  dCellSku: {
    fontSize: 7,
    color: TOKEN.inkFaint,
    marginTop: 1,
  },
  dCellNumeric: {
    padding: CELL_PAD,
    fontSize: 9,
    textAlign: 'right',
    color: TOKEN.ink,
  },
  dCellIn: {
    padding: CELL_PAD,
    fontSize: 9,
    textAlign: 'right',
    color: TOKEN.green,
    fontWeight: 'bold',
  },
  dCellOut: {
    padding: CELL_PAD,
    fontSize: 9,
    textAlign: 'right',
    color: TOKEN.red,
    fontWeight: 'bold',
  },
  dCellClosing: {
    padding: CELL_PAD,
    fontSize: 10,
    textAlign: 'right',
    fontWeight: 'bold',
    color: TOKEN.ink,
  },
  dCellClosingLow: {
    padding: CELL_PAD,
    fontSize: 10,
    textAlign: 'right',
    fontWeight: 'bold',
    color: TOKEN.red,
  },

  // ── Totals row ────────────────────────────────────────────────────────────
  totalsRow: {
    flexDirection: 'row',
    backgroundColor: TOKEN.teal,
    marginTop: 2,
    borderTop: `1.5pt solid ${TOKEN.teal}`,
  },
  totalsCellLabel: {
    padding: CELL_PAD,
    fontSize: 9,
    fontWeight: 'bold',
    color: '#ffffff',
    textTransform: 'uppercase',
    letterSpacing: '0.3pt',
  },
  totalsCellValue: {
    padding: CELL_PAD,
    fontSize: 10,
    fontWeight: 'bold',
    color: '#ffffff',
    textAlign: 'right',
  },

  // ── Notes section ─────────────────────────────────────────────────────────
  notesSection: {
    marginTop: 16,
    padding: '8px 10px',
    border: `0.5pt solid ${TOKEN.borderLight}`,
    backgroundColor: TOKEN.paper,
  },
  notesTitle: {
    fontSize: 8,
    fontWeight: 'bold',
    color: TOKEN.inkMuted,
    textTransform: 'uppercase',
    letterSpacing: '0.4pt',
    marginBottom: 5,
  },
  noteItem: {
    flexDirection: 'row',
    marginBottom: 3,
  },
  noteBullet: {
    fontSize: 8,
    color: TOKEN.inkFaint,
    width: 12,
  },
  noteText: {
    fontSize: 8,
    color: TOKEN.inkMuted,
    flex: 1,
    lineHeight: 1.4,
  },

  // ── Footer ────────────────────────────────────────────────────────────────
  footer: {
    position: 'absolute',
    bottom: 20,
    left: 36,
    right: 36,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderTop: `0.5pt solid ${TOKEN.borderLight}`,
    paddingTop: 6,
  },
  footerLeft: {
    fontSize: 7,
    color: TOKEN.inkFaint,
  },
  footerRight: {
    fontSize: 7,
    color: TOKEN.inkFaint,
    textAlign: 'right',
  },
  footerCenter: {
    fontSize: 7,
    color: TOKEN.inkFaint,
    textAlign: 'center',
  },
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function fmtDateShort(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function fmtDateTime(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const BalanceSheetPdf: React.FC<BalanceSheetPdfProps> = ({
  rows,
  generatedAt,
  storeName,
  bookDate,
}) => {
  const totalIn = rows.reduce((s, r) => s + r.cumulativeIn, 0);
  const totalOut = rows.reduce((s, r) => s + r.cumulativeOut, 0);
  const totalClosing = rows.reduce((s, r) => s + r.closingBalance, 0);
  const lowStockRows = rows.filter((r) => r.closingBalance === 0);

  return (
    <Document
      title={`Balance Sheet — ${storeName} — ${fmtDateShort(bookDate)}`}
      author="invenTory"
      subject="Daily Point-in-Time Balance Sheet"
    >
      <Page style={styles.page} size="A4">
        {/* ── Page header ── */}
        <View style={styles.headerBar} fixed>
          <View style={styles.headerLeft}>
            <View style={styles.brandLine}>
              <View style={styles.brandDot} />
              <Text style={styles.brandName}>inven-Tory</Text>
            </View>
            <Text style={styles.docTitle}>Daily Balance Sheet</Text>
            <Text style={styles.docSubtitle}>Point-in-time stock position for {storeName}</Text>
          </View>
          <View style={styles.headerRight}>
            <Text style={styles.metaLabel}>Store</Text>
            <Text style={styles.metaValue}>{storeName}</Text>
            <Text style={styles.metaLabel}>Book date</Text>
            <Text style={styles.metaValue}>{fmtDateShort(bookDate)}</Text>
            <Text style={styles.metaLabel}>Generated</Text>
            <Text style={[styles.metaValue, { fontWeight: 400, color: TOKEN.inkMuted }]}>
              {fmtDateTime(generatedAt)}
            </Text>
          </View>
        </View>

        {/* ── Summary strip ── */}
        <View style={styles.summaryStrip}>
          <View style={styles.summaryBlock}>
            <Text style={styles.summaryLabel}>Products tracked</Text>
            <Text style={styles.summaryValue}>{rows.length}</Text>
          </View>
          <View style={styles.summaryBlockBordered}>
            <Text style={styles.summaryLabel}>Total received</Text>
            <Text style={[styles.summaryValue, { color: TOKEN.green }]}>+{totalIn}</Text>
          </View>
          <View style={styles.summaryBlockBordered}>
            <Text style={styles.summaryLabel}>Total issued / sold</Text>
            <Text style={[styles.summaryValue, { color: TOKEN.red }]}>-{totalOut}</Text>
          </View>
          <View style={styles.summaryBlockBordered}>
            <Text style={styles.summaryLabel}>Closing stock (units)</Text>
            <Text style={styles.summaryValueSmall}>{totalClosing}</Text>
          </View>
          {lowStockRows.length > 0 && (
            <View style={styles.summaryBlockBordered}>
              <Text style={[styles.summaryLabel, { color: TOKEN.red }]}>Zero stock</Text>
              <Text style={[styles.summaryValue, { fontSize: 13, color: TOKEN.red }]}>
                {lowStockRows.length}
              </Text>
            </View>
          )}
        </View>

        {/* ── Full date heading ── */}
        <Text
          style={{
            fontSize: 10,
            color: TOKEN.inkMuted,
            marginBottom: 10,
            fontWeight: 'bold',
          }}
        >
          {fmtDate(bookDate)}
        </Text>

        {/* ── Table ── */}
        <View style={styles.table}>
          {/* Header row */}
          <View style={styles.tableHeaderRow} fixed>
            <Text style={[styles.hCell, { flex: COL.idx, textAlign: 'center' }]}>#</Text>
            <Text style={[styles.hCell, { flex: COL.product }]}>Product</Text>
            <Text style={[styles.hCellRight, { flex: COL.numeric }]}>Opening</Text>
            <Text style={[styles.hCellRight, { flex: COL.numeric }]}>Received</Text>
            <Text style={[styles.hCellRight, { flex: COL.numeric }]}>Issued</Text>
            <Text style={[styles.hCellRight, { flex: COL.numeric }]}>Closing</Text>
          </View>

          {/* Data rows */}
          {rows.map((row, i) => {
            const isLow = row.closingBalance === 0;
            const rowStyle = isLow
              ? styles.tableRowLow
              : i % 2 === 0
                ? styles.tableRow
                : styles.tableRowAlt;

            return (
              <View key={row.productId} style={rowStyle} wrap={false}>
                <Text style={[styles.dCellIdx, { flex: COL.idx }]}>{i + 1}</Text>
                <View style={{ flex: COL.product, padding: CELL_PAD }}>
                  <Text style={{ fontSize: 9, fontWeight: 'bold', color: TOKEN.ink }}>
                    {row.productName}
                  </Text>
                  {row.sku && <Text style={styles.dCellSku}>SKU: {row.sku}</Text>}
                </View>
                <Text style={[styles.dCellNumeric, { flex: COL.numeric }]}>
                  {row.openingBalance}
                </Text>
                <Text
                  style={[
                    row.cumulativeIn > 0 ? styles.dCellIn : styles.dCellNumeric,
                    { flex: COL.numeric },
                  ]}
                >
                  {row.cumulativeIn > 0 ? `+${row.cumulativeIn}` : '—'}
                </Text>
                <Text
                  style={[
                    row.cumulativeOut > 0 ? styles.dCellOut : styles.dCellNumeric,
                    { flex: COL.numeric },
                  ]}
                >
                  {row.cumulativeOut > 0 ? `-${row.cumulativeOut}` : '—'}
                </Text>
                <Text
                  style={[
                    isLow ? styles.dCellClosingLow : styles.dCellClosing,
                    { flex: COL.numeric },
                  ]}
                >
                  {row.closingBalance}
                </Text>
              </View>
            );
          })}

          {/* Totals row */}
          <View style={styles.totalsRow}>
            <Text style={[styles.totalsCellLabel, { flex: COL.idx + COL.product }]}>
              Totals — {rows.length} product{rows.length !== 1 ? 's' : ''}
            </Text>
            <Text style={[styles.totalsCellValue, { flex: COL.numeric }]}>—</Text>
            <Text style={[styles.totalsCellValue, { flex: COL.numeric }]}>+{totalIn}</Text>
            <Text style={[styles.totalsCellValue, { flex: COL.numeric }]}>-{totalOut}</Text>
            <Text style={[styles.totalsCellValue, { flex: COL.numeric }]}>{totalClosing}</Text>
          </View>
        </View>

        {/* ── Notes section ── */}
        <View style={styles.notesSection}>
          <Text style={styles.notesTitle}>Notes &amp; Definitions</Text>
          {[
            'Opening — stock units at the start of the day (before any operations recorded in this book).',
            'Received — total units received or restocked during this day.',
            'Issued — total units sold, issued, or dispatched during this day.',
            'Closing — current stock balance at time of generation.',
            lowStockRows.length > 0
              ? `${lowStockRows.length} product${lowStockRows.length > 1 ? 's' : ''} show zero closing stock (highlighted in red): ${lowStockRows.map((r) => r.productName).join(', ')}.`
              : 'All products have positive closing stock.',
          ].map((note, i) => (
            <View key={i} style={styles.noteItem}>
              <Text style={styles.noteBullet}>{'•'}</Text>
              <Text style={styles.noteText}>{note}</Text>
            </View>
          ))}
        </View>

        {/* ── Footer ── */}
        <View style={styles.footer} fixed>
          <Text style={styles.footerLeft}>inven-Tory · {storeName}</Text>
          <Text style={styles.footerCenter}>Confidential — for internal use only</Text>
          <Text
            style={styles.footerRight}
            render={({ pageNumber, totalPages }) =>
              `Page ${pageNumber} of ${totalPages} · Generated ${fmtDateTime(generatedAt)}`
            }
          />
        </View>
      </Page>
    </Document>
  );
};
