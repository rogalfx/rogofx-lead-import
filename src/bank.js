// The Lead Bank: one tab in the RogoFX_Lead_Tracker sheet that holds scraped leads waiting to be texted.
//
// Scraping and texting are separate steps. Scrapers (Apify, Google Places) fill the bank with clean,
// de-duplicated businesses that have a phone; the nightly import takes the next N from the bank
// (N = config.dailyLimit, matched to the GHL 300-a-day send cap). The leads live in your own sheet,
// so they stay yours when a scraping subscription ends.
import { asText, isBlank, phoneKey } from './mapping.js';

export const BANK_COLUMNS = [
  'Phone key',
  'Title',
  'Street',
  'City',
  'State',
  'Phone',
  'Website',
  'Category',
  'Closed',
  'Rating',
  'Reviews',
  'Place ID',
  'Source',
  'Searched state',
  'County',
  'Keyword',
  'Date scraped',
];
const COL = Object.fromEntries(BANK_COLUMNS.map((name, i) => [name, i]));
const LAST_COL = BANK_COLUMNS.length - 1;
const STATE_TAB_DEFAULT = 'Bank State';
const OFFSET_CELL = { row: 2, col: 1 }; // Bank State!B2: how many bank rows have been handed to the importer

/** A scraped place -> one bank row. `meta` is the Coverage Log row it came from. */
export function placeToBankRow(place, meta, today) {
  const closed = place.permanentlyClosed ? 'permanent' : place.temporarilyClosed ? 'temporary' : '';
  return [
    asText(phoneKey(place.phoneUnformatted || place.phone)),
    asText(place.title),
    asText(place.street),
    asText(place.city),
    asText(place.state),
    asText(place.phone || place.phoneUnformatted),
    asText(place.website),
    asText(place.categoryName),
    closed,
    isBlank(place.totalScore) ? '' : place.totalScore,
    isBlank(place.reviewsCount) ? '' : place.reviewsCount,
    asText(place.placeId),
    meta.source ?? '',
    asText(meta.state),
    asText(meta.county),
    asText(meta.keyword),
    today,
  ];
}

/** A bank row (as read back from the sheet) -> the same place shape the importer already understands. */
export function bankRowToPlace(r) {
  const v = (name) => (isBlank(r[COL[name]]) ? '' : String(r[COL[name]]));
  const closed = v('Closed');
  return {
    title: v('Title'),
    street: v('Street'),
    city: v('City'),
    state: v('State'),
    phone: v('Phone'),
    phoneUnformatted: v('Phone key') ? `+1${v('Phone key')}` : '',
    website: v('Website'),
    categoryName: v('Category'),
    permanentlyClosed: closed === 'permanent',
    temporarilyClosed: closed === 'temporary',
    placeId: v('Place ID'),
    sourceState: v('Searched state'),
    sourceCounty: v('County'),
    sourceKeyword: v('Keyword'),
  };
}

export function createBank({ sheets, tab = 'Lead Bank', stateTab = STATE_TAB_DEFAULT }) {
  let keys = null; // phone keys already in the bank, loaded once

  async function loadKeys() {
    if (keys) return keys;
    const rows = await sheets.readTab(tab, { fromCol: COL['Phone key'], toCol: COL['Phone key'], unformatted: true });
    keys = new Set(rows.slice(1).map((r) => phoneKey(r[0])).filter(Boolean));
    return keys;
  }

  return {
    tab,

    /** Creates the tab and its header the first time. */
    async ensure() {
      await sheets.ensureTab(tab);
      await sheets.ensureTab(stateTab);
      const header = await sheets.readHeader(tab);
      if (!header.length) await sheets.writeCells(tab, BANK_COLUMNS.map((name, col) => ({ row: 1, col, value: name })));
      const state = await sheets.readTab(stateTab).catch(() => []);
      if (!state.length) {
        await sheets.writeCells(stateTab, [
          { row: 1, col: 0, value: 'Lead Bank progress' },
          { row: 2, col: 0, value: 'Rows already handed to the nightly import' },
          { row: 2, col: 1, value: 0 },
          { row: 3, col: 0, value: 'Do not edit B2 unless you want the import to re-read or skip bank rows.' },
        ]);
      }
    },

    /** Rows in the bank (header not counted). */
    async size() {
      const rows = await sheets.readTab(tab, { fromCol: 0, toCol: 0 });
      return Math.max(0, rows.length - 1);
    },

    async getOffset() {
      const rows = await sheets.readTab(stateTab, { fromCol: OFFSET_CELL.col, toCol: OFFSET_CELL.col, unformatted: true });
      return Number(rows[OFFSET_CELL.row - 1]?.[0]) || 0;
    },

    async setOffset(n) {
      await sheets.writeCells(stateTab, [{ row: OFFSET_CELL.row, col: OFFSET_CELL.col, value: n }]);
    },

    /** Bank rows [offset, offset+limit) as places. */
    async getPage(offset, limit) {
      const first = offset + 2; // row 1 is the header
      const rows = await sheets.readRows(tab, first, first + limit - 1, { fromCol: 0, toCol: LAST_COL, unformatted: true });
      return rows.map(bankRowToPlace);
    },

    /**
     * Adds the usable places from one scrape. `skip(place)` returns a reason string to leave a place out
     * (no phone, closed, Do Not Contact, already contacted, not an installer...). Returns counts.
     */
    async add(places, meta, { today, skip = () => null }) {
      const known = await loadKeys();
      const rows = [];
      const skipped = {};
      const note = (reason) => {
        skipped[reason] = (skipped[reason] ?? 0) + 1;
      };
      for (const place of places) {
        const key = phoneKey(place.phoneUnformatted || place.phone);
        if (!key) {
          note('no phone');
          continue;
        }
        if (known.has(key)) {
          note('already in the bank');
          continue;
        }
        const reason = skip(place, key);
        if (reason) {
          note(reason);
          continue;
        }
        known.add(key);
        rows.push(placeToBankRow(place, meta, today));
      }
      for (let i = 0; i < rows.length; i += 500) await sheets.appendRows(tab, rows.slice(i, i + 500));
      return { added: rows.length, skipped };
    },
  };
}
