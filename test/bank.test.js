import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ApifyLimitError, runCostUsd } from '../src/apify.js';
import { importBacklog } from '../src/bank-import.js';
import { apifyScraper, assertPlacesAllowed, placesScraper, runBank } from '../src/bank-run.js';
import { bankOnlyConfig } from '../src/bank-only.js';
import { BANK_COLUMNS, bankRowToPlace, createBank, placeToBankRow } from '../src/bank.js';
import { HttpError } from '../src/http.js';
import { dateSerial } from '../src/mapping.js';
import { runPipeline } from '../src/pipeline.js';
import { PlacesAccessError, createPlacesClient, quarters, toItem } from '../src/places.js';

const realConfig = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const config = (overrides = {}) => ({ ...structuredClone(realConfig), dailyLimit: 1000, backlog: null, ...overrides });
const quiet = () => {};
const nov30 = () => new Date('2026-11-30T18:00:00Z');

// ---------- fakes (same behaviour as the sheet and Apify fakes in pipeline.test.js, plus the bank's extra calls) ----------

const stored = (v) => {
  if (typeof v !== 'string') return v;
  if (v.startsWith("'")) return v.slice(1);
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return dateSerial(v);
  return v;
};

function fakeSheets(tabs) {
  return {
    tabs,
    async readHeader(tab) {
      return (tabs[tab]?.[0] ?? []).map(String);
    },
    async readTab(tab, { fromCol, toCol } = {}) {
      if (!tabs[tab]) throw new HttpError('Google Sheets read', 400, 'Unable to parse range');
      return tabs[tab].map((r) => (fromCol == null ? [...r] : r.slice(fromCol, (toCol ?? fromCol) + 1)));
    },
    async readRows(tab, fromRow, toRow, { fromCol = 0, toCol = 0 } = {}) {
      return (tabs[tab] ?? []).slice(fromRow - 1, toRow).map((r) => r.slice(fromCol, toCol + 1));
    },
    async writeCells(tab, cells) {
      for (const c of cells) {
        const row = (tabs[tab][c.row - 1] ??= []);
        while (row.length < c.col) row.push('');
        row[c.col] = stored(c.value);
      }
    },
    async appendRows(tab, rows) {
      tabs[tab].push(...rows.map((r) => r.map(stored)));
    },
    async ensureTab(tab) {
      tabs[tab] ??= [];
    },
  };
}

const COVERAGE_HEADER = ['State', 'County', 'Size', 'Keyword', 'Location (paste into Apify)', 'Cities to Scrape', 'Status', 'Date run', 'Results returned', 'Cap used', 'Hit cap?', 'Leads in Master', 'Notes'];
const MASTER_HEADER = ['title (original)', 'street', 'city', 'state', 'phone', 'website', 'categoryName', 'County', 'Keyword', 'Clean name', 'Phone key', 'Date added', 'Status', 'Last contact', 'Booked?', 'Reviews', 'Notes'];
const row = (state, county, keyword, { status = 'Not run', notes = '' } = {}) => [state, county, '', keyword, `${county} County, ${state}, USA`, '', status, '', '', '', '=formula', '=formula', notes];

const tracker = ({ coverage, master = [], dnc = [] }) =>
  fakeSheets({
    'Coverage Log': [COVERAGE_HEADER, ...coverage],
    'Master Leads': [MASTER_HEADER, ...master],
    'Do Not Contact': [['Phone key (10 digits, e.g. 2052814242)', 'Business', 'Date added', 'Reason'], ...dnc.map((k) => [k, '', '', 'STOP'])],
    Categories: [['categoryName (exact, from Apify)', 'Keep?'], ['Landscaper', 'Yes'], ['Lawn care service', 'Yes'], ['Plant nursery', 'No']],
  });

const place = (area, i, extra = {}) => ({
  title: `Green ${area}-${i} Landscaping LLC`,
  street: `${i} Main St`,
  city: 'Prattville',
  state: 'Alabama',
  phone: `(${area}) 000-${String(i).padStart(4, '0')}`,
  phoneUnformatted: `+1${area}000${String(i).padStart(4, '0')}`,
  categoryName: 'Landscaper',
  ...extra,
});
const places = (area, count) => Array.from({ length: count }, (_, i) => place(area, i));
const key = (area, i) => `${area}000${String(i).padStart(4, '0')}`;

/** A fake Apify for the burn-down: usage that moves as runs finish, a per-run cost, and failures on request. */
function fakeApify({ used = 25, limit = 200, results = {}, cost = 1, failing = {}, unreadable = [], lag = false } = {}) {
  const store = {};
  const state = { used, runs: [], caps: [], usageCalls: 0 };
  let n = 0;
  return {
    state,
    async usage() {
      state.usageCalls++;
      return { usedUsd: lag ? used : state.used, limitUsd: limit, leftUsd: limit - (lag ? used : state.used), resetsAt: '2026-12-09T00:00:00Z' };
    },
    async run(input, { maxChargeUsd = null } = {}) {
      const where = input.locationQuery;
      state.runs.push(where);
      state.caps.push(maxChargeUsd);
      if (failing[where] === 'limit') throw new ApifyLimitError({ usedUsd: state.used, limitUsd: limit });
      if (failing[where]) return { status: failing[where], runId: `r${++n}` };
      const id = `ds${++n}`;
      store[id] = results[where] ?? [];
      const wanted = typeof cost === 'function' ? cost(where, maxChargeUsd) : cost;
      const spent = Math.min(wanted, maxChargeUsd ?? Infinity); // Apify stops a run at its cap
      state.used += spent;
      return { status: 'SUCCEEDED', runId: `r${n}`, datasetId: id, costUsd: spent };
    },
    async getItems(id) {
      const where = Object.keys(results).find((w) => store[id] === results[w]);
      if (unreadable.includes(where)) throw new HttpError('Apify read results', 500, 'boom');
      return store[id];
    },
  };
}

/** A fake Google Places Text Search: rectangles hold places; each reply is paged by 20, capped at 60. */
function fakeGoogle({ area, all, failWith = null }) {
  const calls = [];
  const inside = (p, r) => p.lat >= r.low.latitude && p.lat <= r.high.latitude && p.lng >= r.low.longitude && p.lng <= r.high.longitude;
  const request = async (_url, { headers, body }) => {
    if (failWith) throw failWith;
    const mask = headers['X-Goog-FieldMask'];
    calls.push({ mask, body });
    if (!body.locationRestriction) return { places: [{ id: 'area', viewport: area }] };
    const hits = all.filter((p) => inside(p, body.locationRestriction.rectangle)).slice(0, 60);
    const from = Number(body.pageToken ?? 0);
    const page = hits.slice(from, from + 20);
    const full = !mask.includes('displayName');
    return {
      places: page.map((p) => (full ? { id: p.id } : p.raw)),
      ...(from + 20 < hits.length ? { nextPageToken: String(from + 20) } : {}),
    };
  };
  return { request, calls };
}
const raw = (id, i, extra = {}) => ({
  id,
  displayName: { text: `Stone ${i} Hardscapes` },
  formattedAddress: `${i} Main St, Prattville, AL 36067, USA`,
  addressComponents: [
    { longText: String(i), types: ['street_number'] },
    { longText: 'Main St', types: ['route'] },
    { longText: 'Prattville', types: ['locality'] },
    { longText: 'Alabama', shortText: 'AL', types: ['administrative_area_level_1'] },
  ],
  nationalPhoneNumber: `(334) 555-${String(i).padStart(4, '0')}`,
  internationalPhoneNumber: `+1 334-555-${String(i).padStart(4, '0')}`,
  websiteUri: 'https://stone.example',
  googleMapsTypeLabel: { text: 'Landscaper' },
  businessStatus: 'OPERATIONAL',
  ...extra,
});
const AREA = { low: { latitude: 0, longitude: 0 }, high: { latitude: 10, longitude: 10 } };
const spot = (i, lat, lng, extra) => ({ id: `p${i}`, lat, lng, raw: raw(`p${i}`, i, extra) });

// ---------- the bank ----------

test('a place goes into a bank row and comes back as the same place the importer understands', () => {
  const p = place(334, 7, { website: 'https://x.com', categoryName: 'Hardscaper', totalScore: 4.8, reviewsCount: 12, placeId: 'abc', permanentlyClosed: true });
  // .map(stored): what Google Sheets keeps after the leading ' (force-as-text) is applied
  const r = placeToBankRow(p, { source: 'places', state: 'Alabama', county: 'Autauga', keyword: 'landscaping' }, '2026-11-30').map(stored);
  assert.equal(r.length, BANK_COLUMNS.length);
  assert.equal(r[0], '3340000007', 'phone key first');
  const back = bankRowToPlace(r);
  assert.equal(back.title, p.title);
  assert.equal(back.phoneUnformatted, '+13340000007');
  assert.equal(back.permanentlyClosed, true);
  assert.deepEqual([back.sourceState, back.sourceCounty, back.sourceKeyword], ['Alabama', 'Autauga', 'landscaping']);
});

test('bank.add keeps one row per phone number and says why it left others out', async () => {
  const sheets = fakeSheets({});
  const bank = createBank({ sheets });
  await bank.ensure();
  assert.deepEqual(sheets.tabs['Lead Bank'][0], BANK_COLUMNS);
  assert.equal(sheets.tabs['Bank State'][1][1], 0, 'progress starts at 0');

  const list = [place(205, 1), place(205, 1, { title: 'same phone' }), place(205, 2, { phone: '', phoneUnformatted: '' }), place(205, 3), place(205, 4)];
  const { added, skipped } = await bank.add(list, { source: 'places' }, { today: '2026-11-30', skip: (p) => (p.title.includes('205-4') ? 'on Do Not Contact' : null) });
  assert.equal(added, 2);
  assert.deepEqual(skipped, { 'already in the bank': 1, 'no phone': 1, 'on Do Not Contact': 1 });
  assert.equal(await bank.size(), 2);

  const again = await createBank({ sheets }).add([place(205, 1), place(205, 5)], { source: 'places' }, { today: '2026-11-30' });
  assert.equal(again.added, 1, 'a fresh run reads the bank first, so a rerun does not duplicate');
  assert.equal(await bank.size(), 3);
});

test('bank progress is saved in the Bank State tab and pages come back in the order they were added', async () => {
  const sheets = fakeSheets({});
  const bank = createBank({ sheets });
  await bank.ensure();
  await bank.add(places(205, 5), { source: 'places', keyword: 'landscaping' }, { today: '2026-11-30' });
  assert.equal(await bank.getOffset(), 0);
  await bank.setOffset(2);
  assert.equal(await bank.getOffset(), 2);
  const page = await bank.getPage(2, 2);
  assert.deepEqual(page.map((p) => p.phoneUnformatted), ['+12050000002', '+12050000003']);
  await bank.ensure();
  assert.equal(await bank.getOffset(), 2, 'ensure() never resets progress');
});

// ---------- Google Places ----------

test('a Places result becomes the same fields the Apify actor returned', () => {
  const item = toItem(raw('x1', 5));
  assert.equal(item.title, 'Stone 5 Hardscapes');
  assert.equal(item.street, '5 Main St');
  assert.equal(item.city, 'Prattville');
  assert.equal(item.state, 'Alabama', 'long name, like Apify');
  assert.equal(item.phone, '(334) 555-0005');
  assert.equal(item.phoneUnformatted, '+13345550005');
  assert.equal(item.categoryName, 'Landscaper');
  assert.equal(item.permanentlyClosed, false);
  assert.equal(toItem({ ...raw('x', 1), businessStatus: 'CLOSED_PERMANENTLY' }).permanentlyClosed, true);
});

test('quarters cover the whole rectangle', () => {
  const q = quarters(AREA);
  assert.equal(q.length, 4);
  assert.deepEqual(q[0], { low: { latitude: 0, longitude: 0 }, high: { latitude: 5, longitude: 5 } });
  assert.deepEqual(q[3], { low: { latitude: 5, longitude: 5 }, high: { latitude: 10, longitude: 10 } });
});

test('a small area costs one area lookup and one paid request per 20 places; the id search is free', async () => {
  const all = Array.from({ length: 25 }, (_, i) => spot(i, 2, 2));
  const g = fakeGoogle({ area: AREA, all });
  const client = createPlacesClient({ apiKey: 'k', request: g.request });
  const r = await client.scrapeArea({ keyword: 'landscaping', location: 'Autauga County, Alabama, USA' });
  assert.equal(r.items.length, 25);
  assert.equal(client.stats.viewportRequests, 1);
  assert.equal(client.stats.paidRequests, 2, '25 places = 2 pages');
  assert.equal(client.stats.freeRequests, 2);
  assert.ok(g.calls.filter((c) => c.mask === 'places.id,nextPageToken').length === 2, 'the exploring searches only ask for ids');
});

test('an area with 60 or more places is split into quarters so none are cut off', async () => {
  // 40 places in the south-west corner and 40 in the north-east: the whole area would be capped at 60.
  const all = [...Array.from({ length: 40 }, (_, i) => spot(i, 1 + (i % 3), 1)), ...Array.from({ length: 40 }, (_, i) => spot(100 + i, 8 + (i % 3) * 0.5, 8))];
  const g = fakeGoogle({ area: AREA, all });
  const client = createPlacesClient({ apiKey: 'k', request: g.request });
  const r = await client.scrapeArea({ keyword: 'landscaping', location: 'Big County, Texas, USA' });
  assert.equal(r.items.length, 80, 'all 80, not 60');
  assert.equal(new Set(r.items.map((i) => i.placeId)).size, 80);
});

test('a place that sits on a tile border is only counted once', async () => {
  const all = Array.from({ length: 70 }, (_, i) => spot(i, 5, 5)); // every place exactly on the middle lines
  const g = fakeGoogle({ area: AREA, all });
  const client = createPlacesClient({ apiKey: 'k', request: g.request, maxDepth: 1 });
  const r = await client.scrapeArea({ keyword: 'landscaping', location: 'x' });
  assert.equal(r.items.length, new Set(r.items.map((i) => i.placeId)).size);
});

test('the paid-request budget stops an area before any paid request is made for it', async () => {
  const all = Array.from({ length: 50 }, (_, i) => spot(i, 2, 2));
  const g = fakeGoogle({ area: AREA, all });
  const client = createPlacesClient({ apiKey: 'k', request: g.request, maxPaidRequests: 2 });
  await assert.rejects(() => client.scrapeArea({ keyword: 'k', location: 'x' }), /budget for this run is used up/);
  assert.equal(client.stats.paidRequests, 0);
});

test('a wrong key or switched-off API is reported as a setup problem, not a failed county', async () => {
  const err = new HttpError('Google Places search', 403, { error: { message: 'Places API (New) has not been used in project 1 before or it is disabled.' } });
  const g = fakeGoogle({ area: AREA, all: [], failWith: err });
  const client = createPlacesClient({ apiKey: 'k', request: g.request });
  await assert.rejects(() => client.scrapeArea({ keyword: 'k', location: 'x' }), PlacesAccessError);
});

// ---------- Google's terms ----------

test('the Places source refuses to run unless someone switches it on deliberately', () => {
  assert.throws(() => assertPlacesAllowed({}), /switched off.*terms/s);
  assert.throws(() => assertPlacesAllowed({ ALLOW_PLACES_STORAGE: 'false' }), /switched off/);
  assert.throws(() => assertPlacesAllowed({ ALLOW_PLACES_STORAGE: '' }), /switched off/, 'an unset GitHub variable arrives as an empty string');
  assert.doesNotThrow(() => assertPlacesAllowed({ ALLOW_PLACES_STORAGE: 'true' }));
});

// ---------- filling the bank ----------

function bankFixture({ coverage, master = [], dnc = [] }) {
  const sheets = tracker({ coverage, master, dnc });
  return { sheets, bank: createBank({ sheets }) };
}
const fakePlaces = (byArea) => ({
  stats: { paidRequests: 3, freeRequests: 4, viewportRequests: 1 },
  estimatedUsd: () => 0.14,
  async scrapeArea({ location }) {
    if (!(location in byArea)) throw new Error('no such area');
    return { items: byArea[location] };
  },
});

test('Places fill: banks the usable businesses, marks the row Run, and leaves out people the importer would skip', async () => {
  const { sheets, bank } = bankFixture({
    coverage: [row('Alabama', 'Autauga', 'landscaping'), row('Alabama', 'Baldwin', 'landscaping')],
    dnc: [key(334, 2)],
    master: [['Old', '', '', 'Alabama', '(334) 000-0003', '', 'Landscaper', '', '', 'Old', key(334, 3), 46297, 'Texted']],
  });
  const list = [place(334, 1), place(334, 2), place(334, 3), place(334, 4, { categoryName: 'Plant nursery' }), place(334, 5, { permanentlyClosed: true }), place(334, 6, { phone: '', phoneUnformatted: '' })];
  const scraper = placesScraper({ places: fakePlaces({ 'Autauga County, Alabama, USA': list, 'Baldwin County, Alabama, USA': [place(251, 1)] }) });
  const s = await runBank({ config: config(), sheets, bank, scraper, now: nov30, log: quiet });

  assert.equal(s.status, 'ran out of locations');
  assert.equal(s.added, 2);
  assert.deepEqual(s.skipped, { 'on Do Not Contact': 1, 'already in Master Leads': 1, 'category marked No': 1, closed: 1, 'no phone': 1 });
  assert.equal(sheets.tabs['Lead Bank'].length, 3, 'header + 2');
  const cov = sheets.tabs['Coverage Log'];
  assert.equal(cov[1][6], 'Run');
  assert.equal(cov[1][8], 6, 'Results returned');
  assert.equal(cov[1][12], 'Auto 2026-11-30: 6 found, 1 banked in Lead Bank (places)');
  assert.equal(cov[2][6], 'Run');
  assert.doesNotMatch(cov[1][12], /Apify dataset/, 'the nightly import must not try to resume a banked row');
});

test('a dry run reads and reports but writes nothing', async () => {
  const { sheets, bank } = bankFixture({ coverage: [row('Alabama', 'Autauga', 'landscaping')] });
  const scraper = placesScraper({ places: fakePlaces({}) });
  const s = await runBank({ config: config(), sheets, bank, scraper, options: { dryRun: true }, now: nov30, log: quiet });
  assert.equal(s.status, 'dry run');
  assert.equal(s.pendingLocations, 1);
  assert.equal(sheets.tabs['Lead Bank'], undefined);
  assert.equal(sheets.tabs['Coverage Log'][1][6], 'Not run');
});

test('stops once the bank holds the supply target', async () => {
  const { sheets, bank } = bankFixture({ coverage: [row('Alabama', 'Autauga', 'x'), row('Alabama', 'Baldwin', 'x'), row('Alabama', 'Barbour', 'x')] });
  const scraper = placesScraper({
    places: fakePlaces({ 'Autauga County, Alabama, USA': places(334, 5), 'Baldwin County, Alabama, USA': places(251, 5), 'Barbour County, Alabama, USA': places(256, 5) }),
  });
  const s = await runBank({ config: config(), sheets, bank, scraper, options: { supplyTarget: 8 }, now: nov30, log: quiet });
  assert.equal(s.status, 'supply target reached');
  assert.equal(s.added, 10);
  assert.equal(sheets.tabs['Coverage Log'][3][6], 'Not run', 'the third county is left for later');
});

test('a Places setup error stops the run and says so, leaving the row untouched', async () => {
  const { sheets, bank } = bankFixture({ coverage: [row('Alabama', 'Autauga', 'x')] });
  const scraper = placesScraper({
    places: { ...fakePlaces({}), async scrapeArea() { throw new PlacesAccessError('Google Places refused the request (403).'); } },
  });
  const s = await runBank({ config: config(), sheets, bank, scraper, now: nov30, log: quiet });
  assert.match(s.status, /Google refused/);
  assert.equal(sheets.tabs['Coverage Log'][1][6], 'Not run');
  assert.equal(s.bankBefore, 0);
});

// ---------- burning down Apify without going over ----------

const apifyRun = async (apify, coverage, options = {}) => {
  const { sheets, bank } = bankFixture({ coverage });
  const s = await runBank({ config: config(), sheets, bank, scraper: apifyScraper({ apify, cfg: config(), options }), options, now: nov30, log: quiet });
  return { s, sheets };
};
const counties = (names) => names.map((c) => row('Alabama', c, 'landscaping'));
const loc = (c) => `${c} County, Alabama, USA`;

test('Apify burn-down: caps every run so the wave cannot pass the limit, and never starts one inside the reserve', async () => {
  const apify = fakeApify({ used: 25, limit: 200, cost: 4, results: { [loc('A')]: places(205, 3), [loc('B')]: places(251, 3), [loc('C')]: places(256, 3) } });
  const { s } = await apifyRun(apify, counties(['A', 'B', 'C']), { reserveUsd: 10, rowCapUsd: 100, parallel: 3 });
  assert.equal(s.added, 9);
  assert.ok(apify.state.caps.every((c) => c <= (200 - 25 - 10) / 3 + 0.001), `each run is capped at a third of the spendable amount: ${apify.state.caps}`);
  assert.ok(apify.state.used <= 190, 'never past limit minus reserve');
});

test('Apify burn-down: stops when the budget is used, and the leftover counties stay Not run', async () => {
  const names = ['A', 'B', 'C', 'D'];
  const apify = fakeApify({ used: 180, limit: 200, cost: 4, results: Object.fromEntries(names.map((c, i) => [loc(c), places(205 + i, 2)])) });
  const { s, sheets } = await apifyRun(apify, counties(names), { reserveUsd: 10, parallel: 1 });
  // 20 left - 10 reserve = 10 spendable: $4 + $4 + the last $2 (cut off at its cap) = 10.
  assert.match(s.status, /Apify budget used/);
  assert.equal(apify.state.used, 190, 'right up to the reserve and no further');
  assert.deepEqual(sheets.tabs['Coverage Log'].slice(1).map((r) => r[6]), ['Run', 'Run', 'Partial', 'Not run']);
});

test('Apify burn-down: refuses to start when usage cannot be read', async () => {
  const apify = { ...fakeApify(), async usage() { return null; } };
  const { s } = await apifyRun(apify, counties(['A']), {});
  assert.match(s.status, /could not read the Apify usage/);
  assert.equal(apify.state?.runs?.length ?? 0, 0);
});

test('Apify burn-down: a stale usage figure cannot let it overspend, because its own run costs count too', async () => {
  const apify = fakeApify({ used: 150, limit: 200, cost: 12, lag: true, results: Object.fromEntries(['A', 'B', 'C', 'D', 'E'].map((c, i) => [loc(c), places(300 + i, 2)])) });
  const { s } = await apifyRun(apify, counties(['A', 'B', 'C', 'D', 'E']), { reserveUsd: 10, rowCapUsd: 12, parallel: 1 });
  assert.ok(apify.state.used <= 190, `spent to ${apify.state.used}, limit minus reserve is 190`);
  assert.match(s.status, /Apify budget used/);
});

test('Apify burn-down: when one run hits the limit, the other runs in the wave are still banked', async () => {
  const apify = fakeApify({ used: 25, cost: 3, failing: { [loc('B')]: 'limit' }, results: { [loc('A')]: places(205, 3), [loc('C')]: places(256, 3) } });
  const { s, sheets } = await apifyRun(apify, counties(['A', 'B', 'C']), { parallel: 3 });
  assert.equal(s.added, 6, 'A and C were paid for and kept');
  assert.match(s.status, /Apify budget used/);
  const cov = sheets.tabs['Coverage Log'];
  assert.deepEqual([cov[1][6], cov[2][6], cov[3][6]], ['Run', 'Not run', 'Run']);
});

test('Apify burn-down: a run whose results cannot be read is not marked Run, and the failure names the dataset', async () => {
  const apify = fakeApify({ cost: 3, unreadable: [loc('A')], results: { [loc('A')]: places(205, 3) } });
  const { s, sheets } = await apifyRun(apify, counties(['A']), { parallel: 1 });
  assert.equal(sheets.tabs['Coverage Log'][1][6], 'Not run');
  assert.match(s.failures[0], /could not read the results of Apify dataset ds1/);
});

test('Apify burn-down: a run that stopped at its cost cap is marked Partial, not Run', async () => {
  const apify = fakeApify({ cost: (_w, cap) => cap, results: { [loc('A')]: places(205, 3) } });
  const { s, sheets } = await apifyRun(apify, counties(['A']), { parallel: 1, rowCapUsd: 5 });
  assert.equal(sheets.tabs['Coverage Log'][1][6], 'Partial');
  assert.deepEqual(s.rowsPartial, [2]);
  assert.match(sheets.tabs['Coverage Log'][1][12], /cost cap/);
  assert.doesNotMatch(sheets.tabs['Coverage Log'][1][12], /Apify dataset/);
});

test('Apify run cost is the larger of the platform total and the pay-per-event charges', () => {
  assert.equal(runCostUsd({ usageTotalUsd: 1.5 }), 1.5);
  assert.equal(runCostUsd({ usageTotalUsd: 0, eventUsage: { place: { eventTotalUsd: 2 }, start: { eventTotalUsd: 0.5 } } }), 2.5);
  assert.equal(runCostUsd({}), null);
});

// ---------- moving the old paid backlog into the bank ----------

test('backlog import copies the unused leads into the bank and marks the backlog finished', async () => {
  const sheets = tracker({ coverage: [], master: [] });
  const items = Array.from({ length: 6 }, (_, i) => ({ ...place(404, i), state: null, sourceState: 'Florida', sourceCounty: 'Collier', sourceKeyword: 'landscaping' }));
  const records = { progress: { offset: 2 } };
  const apify = {
    async datasetSize() {
      return items.length;
    },
    async getItemsPage(_id, offset, limit) {
      return items.slice(offset, offset + limit);
    },
    async getRecord(_s, k) {
      return records[k] ?? null;
    },
    async setRecord(_s, k, v) {
      records[k] = v;
    },
  };
  const cfg = config({ backlog: { datasetId: 'd', stateStoreId: 's' } });
  const bank = createBank({ sheets });
  const dry = await importBacklog({ config: cfg, sheets, apify, bank, dryRun: true, now: nov30, log: quiet });
  assert.equal(dry.added, 0);
  assert.equal(sheets.tabs['Lead Bank'], undefined, 'a dry run writes nothing');
  assert.equal(records.progress.offset, 2);

  const r = await importBacklog({ config: cfg, sheets, apify, bank, now: nov30, log: quiet });
  assert.equal(r.added, 4, 'only the 4 not yet used');
  assert.equal(records.progress.offset, 6, 'the importer will not read the Apify dataset again');
  assert.equal(sheets.tabs['Lead Bank'][1][13], 'Florida');
});

// ---------- the nightly import with a bank ----------

function fakeGhl() {
  const created = [];
  return {
    created,
    workflowId: null,
    async findDuplicate() {
      return null;
    },
    async createContact(c) {
      created.push(c);
      return { id: `c${created.length}`, duplicate: false };
    },
    async addToWorkflow() {},
    async createOpportunity() {
      return 'o1';
    },
  };
}

test('with scrapeNew off the nightly import texts only from the bank, never calls Apify, and remembers where it stopped', async () => {
  const sheets = tracker({ coverage: [row('Alabama', 'Autauga', 'landscaping')] });
  const bank = createBank({ sheets });
  await bank.ensure();
  await bank.add(places(334, 5), { source: 'places', state: 'Alabama', county: 'Autauga', keyword: 'landscaping' }, { today: '2026-11-30' });
  const apify = {
    async usage() {
      assert.fail('Apify must not be touched');
    },
    async run() {
      assert.fail('Apify must not be touched');
    },
  };
  const ghl = fakeGhl();
  const cfg = config({ scrapeNew: false, dailyLimit: 3, bank: { tab: 'Lead Bank', stateTab: 'Bank State', note: 'Auto import (lead bank)' } });
  const run = (c) => runPipeline({ config: c, sheets, apify, ghl, bank, now: nov30, log: quiet });

  const night1 = await run(cfg);
  assert.equal(night1.status, 'daily limit reached');
  assert.equal(night1.bankContacts, 3);
  assert.equal(await bank.getOffset(), 3);
  assert.equal(sheets.tabs['Master Leads'][1][16], 'Auto import (lead bank)');
  assert.equal(sheets.tabs['Master Leads'][1][7], 'Autauga');

  const night2 = await runPipeline({ config: cfg, sheets, apify, ghl, bank, now: () => new Date('2026-12-01T18:00:00Z'), log: quiet });
  assert.equal(night2.bankContacts, 2, 'the last 2 leads, none repeated');
  assert.equal(night2.status, 'lead bank empty');
  assert.equal(ghl.created.length, 5);
  assert.equal(new Set(ghl.created.map((c) => c.phone)).size, 5);
  assert.equal(sheets.tabs['Coverage Log'][1][6], 'Not run', 'no county is scraped');
});

test('with scrapeNew on, the bank is used first and new counties are scraped for whatever is left', async () => {
  const sheets = tracker({ coverage: [row('Alabama', 'Autauga', 'landscaping')] });
  const bank = createBank({ sheets });
  await bank.ensure();
  await bank.add(places(334, 2), { source: 'places', state: 'Alabama', county: 'Baldwin', keyword: 'landscaping' }, { today: '2026-11-30' });
  const scraped = [];
  const apify = {
    async run(input) {
      scraped.push(input.locationQuery);
      return { status: 'SUCCEEDED', datasetId: 'ds1' };
    },
    async getItems() {
      return places(205, 3);
    },
  };
  const ghl = fakeGhl();
  const cfg = config({ dailyLimit: 4, bank: { tab: 'Lead Bank', stateTab: 'Bank State', note: 'Auto import (lead bank)' } });
  const s = await runPipeline({ config: cfg, sheets, apify, ghl, bank, now: nov30, log: quiet });
  assert.equal(s.bankContacts, 2);
  assert.equal(s.newContacts, 4);
  assert.deepEqual(scraped, ['Autauga County, Alabama, USA']);
  assert.deepEqual(ghl.created.slice(0, 2).map((c) => c.phone), ['+13340000000', '+13340000001'], 'bank leads go first');
});

// ---------- Bank to GHL (send the bank on demand, nothing scraped) ----------

const bankBlock = { tab: 'Lead Bank', stateTab: 'Bank State', note: 'Auto import (lead bank)' };

test('Bank to GHL needs a whole-number limit and a bank, and says so before anything is sent', () => {
  const cfg = config({ bank: bankBlock });
  for (const bad of [null, undefined, 0, -3, 2.5, NaN]) {
    assert.throws(() => bankOnlyConfig(cfg, bad), /needs a limit/, `limit ${bad}`);
  }
  assert.throws(() => bankOnlyConfig(config({ bank: undefined }), 10), /no "bank" block/);
});

test('Bank to GHL turns scraping and the backlog off, lifts the daily cap, and leaves the real config alone', () => {
  const cfg = config({ bank: bankBlock, backlog: { datasetId: 'd', stateStoreId: 's' }, dailyLimit: 300 });
  const out = bankOnlyConfig(cfg, 50);
  assert.equal(out.scrapeNew, false);
  assert.equal(out.backlog, null);
  assert.ok(out.dailyLimit > 1e9);
  assert.deepEqual(out.ghl, cfg.ghl, 'same GHL pipeline, stage and fields as the nightly import');
  assert.deepEqual(out.installersOnly, cfg.installersOnly, 'same filters');
  assert.equal(cfg.dailyLimit, 300, 'input not changed');
  assert.equal(cfg.scrapeNew, undefined);
});

test('Bank to GHL sends exactly the limit, even above dailyLimit, a second batch the same day carries on, and Apify is never needed', async () => {
  const sheets = tracker({ coverage: [row('Alabama', 'Autauga', 'landscaping')] });
  const bank = createBank({ sheets });
  await bank.ensure();
  await bank.add(places(334, 5), { source: 'places', state: 'Alabama', county: 'Autauga', keyword: 'landscaping' }, { today: '2026-11-30' });
  const ghl = fakeGhl();
  // dailyLimit 1 would stop a nightly run after one lead.
  const cfg = bankOnlyConfig(config({ dailyLimit: 1, bank: bankBlock }), 4);
  // index.js passes the same number as options.limit; that is the cap that applies.
  const run = (c, limit) => runPipeline({ config: c, sheets, apify: null, ghl, bank, options: { limit }, now: nov30, log: quiet });

  const first = await run(cfg, 4);
  assert.equal(first.bankContacts, 4);
  assert.equal(first.status, 'daily limit reached', 'the limit was reached');
  assert.equal(await bank.getOffset(), 4);

  const second = await run(bankOnlyConfig(config({ dailyLimit: 1, bank: bankBlock }), 10), 10);
  assert.equal(second.bankContacts, 1, 'the last lead, on the same day, none repeated');
  assert.equal(second.status, 'lead bank empty');
  assert.equal(ghl.created.length, 5);
  assert.equal(new Set(ghl.created.map((c) => c.phone)).size, 5);
  assert.equal(sheets.tabs['Coverage Log'][1][6], 'Not run', 'no county is scraped');
});

test('Bank to GHL dry run reports the bank and sends nothing', async () => {
  const sheets = tracker({ coverage: [row('Alabama', 'Autauga', 'landscaping')] });
  const bank = createBank({ sheets });
  await bank.ensure();
  await bank.add(places(334, 5), { source: 'places', state: 'Alabama', county: 'Autauga', keyword: 'landscaping' }, { today: '2026-11-30' });
  const ghl = fakeGhl();
  const s = await runPipeline({ config: bankOnlyConfig(config({ bank: bankBlock }), 4), sheets, apify: null, ghl, bank, options: { dryRun: true, limit: 4 }, now: nov30, log: quiet });
  assert.equal(s.status, 'dry run');
  assert.equal(ghl.created.length, 0);
  assert.equal(await bank.getOffset(), 0);
  assert.match(s.notes.join(' '), /5 leads in the Lead Bank, up to 4/);
});
