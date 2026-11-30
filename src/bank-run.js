// Fills the Lead Bank from the Coverage Log. No GHL, no texting: it only scrapes and saves.
//
//   node src/bank-run.js --source apify  ...  burn down what is left of the Apify plan, never past the limit
//   node src/bank-run.js --source places ...  Google Places API (see src/places.js). OFF by default: it conflicts with Google's terms
//
// Each Coverage Log row marked "Not run" is scraped, the usable businesses go into the Lead Bank tab, and
// the row is marked Run with a note saying so. The nightly import then takes its daily share from the bank.
import { appendFile, readFile } from 'node:fs/promises';
import { ApifyLimitError, createApifyClient } from './apify.js';
import { createBank } from './bank.js';
import { argv, loadEnv, loadServiceAccount, need, sheetIdFromEnv } from './env.js';
import { asText, installerFilter, phoneKey } from './mapping.js';
import { PlacesAccessError, PlacesBudgetError, createPlacesClient } from './places.js';
import { findColumns, localDate, mergeNotes } from './pipeline.js';
import { createSheetsClient } from './sheets.js';

const MIN_ROW_USD = 2; // an Apify scrape given less than this is not worth starting

const money = (n) => `$${Number(n).toFixed(2)}`;

/**
 * What the importer would skip anyway, so the bank never spends sheet rows (or the importer's time) on it:
 * closed places, Do Not Contact, people already in Master Leads, categories marked No, mowing crews.
 * Returns skip(place, phoneKey) -> reason or null.
 */
export async function loadSkip({ cfg, sheets }) {
  const masterTab = cfg.masterLeads.tab;
  const masterHeader = await sheets.readHeader(masterTab);
  const mKey = masterHeader.map((h) => h.toLowerCase()).indexOf('phone key');
  if (mKey < 0) throw new Error(`The "${masterTab}" tab has no "Phone key" column.`);
  const masterKeys = new Set((await sheets.readTab(masterTab, { fromCol: mKey, toCol: mKey, unformatted: true })).slice(1).map((r) => phoneKey(r[0])).filter(Boolean));
  const dnc = new Set((await sheets.readTab(cfg.doNotContactTab, { fromCol: 0, toCol: 0 })).slice(1).map((r) => phoneKey(r[0])).filter(Boolean));
  const categories = new Map(
    (await sheets.readTab(cfg.categories.tab, { fromCol: 0, toCol: 1 }))
      .slice(1)
      .filter((r) => String(r[0] ?? '').trim())
      .map((r) => [String(r[0]).trim().toLowerCase(), String(r[1] ?? '').trim().toLowerCase()]),
  );
  const notInstaller = installerFilter(cfg.installersOnly);
  return (place, key) => {
    if (cfg.skipClosedPlaces && (place.permanentlyClosed || place.temporarilyClosed)) return 'closed';
    if (dnc.has(key)) return 'on Do Not Contact';
    if (masterKeys.has(key)) return 'already in Master Leads';
    if (categories.get(String(place.categoryName ?? '').trim().toLowerCase()) === 'no') return 'category marked No';
    return notInstaller(place);
  };
}

/**
 * The core, with everything injected so it can be tested: sheets, bank, a scraper and the settings.
 * scraper = { name, wave, prepare(): {stop?, info?}, scrapeWave(rows): {results: [{ok, items, datasetId?, partial?, limit?, reason?}], stop?}, report?() }
 */
export async function runBank({ config: cfg, sheets, bank, scraper, options = {}, now = () => new Date(), log = console.log }) {
  const today = localDate(now(), cfg.timezone);
  const cov = cfg.coverageLog;
  const summary = { status: 'running', source: scraper.name, rowsFinished: [], rowsPartial: [], added: 0, found: 0, skipped: {}, failures: [], notes: [] };

  const skip = await loadSkip({ cfg, sheets });

  // Coverage Log rows still to do, top to bottom.
  const covRows = await sheets.readTab(cov.tab);
  if (!covRows.length) throw new Error(`The "${cov.tab}" tab is empty.`);
  const col = findColumns(covRows[0].map((h) => String(h).trim()), cov.columns, cov.tab, ['keyword', 'location', 'status', 'dateRun', 'results', 'notes']);
  const todo = new Set(cov.todoStatuses.map((s) => s.toLowerCase()));
  const pending = [];
  covRows.slice(1).forEach((row, i) => {
    const v = (key) => (col[key] >= 0 ? String(row[col[key]] ?? '').trim() : '');
    const loc = { rowNumber: i + 2, state: v('state'), county: v('county'), keyword: v('keyword'), location: v('location'), status: v('status'), notes: v('notes') };
    if (!todo.has(loc.status.toLowerCase()) || !loc.keyword || !loc.location) return;
    pending.push(loc);
  });
  const queue = options.maxLocations ? pending.slice(0, options.maxLocations) : pending;
  summary.pendingLocations = pending.length;

  if (!options.dryRun) await bank.ensure();
  const bankReady = options.dryRun ? { size: 0, offset: 0 } : { size: await bank.size(), offset: await bank.getOffset() };
  summary.bankBefore = bankReady.size - bankReady.offset;
  log(`${pending.length} location(s) waiting in "${cov.tab}". Lead Bank holds ${summary.bankBefore} unsent leads.`);

  const pre = await scraper.prepare();
  if (pre.info) summary.notes.push(pre.info);

  if (options.dryRun) {
    summary.status = 'dry run';
    summary.preview = queue.slice(0, 5).map((l) => ({ row: l.rowNumber, what: `${l.keyword} – ${l.location}` }));
    if (pre.stop) summary.notes.push(pre.stop);
    return summary;
  }
  if (pre.stop) {
    summary.status = `stopped: ${pre.stop}`;
    return summary;
  }

  const writeCoverage = (loc, status, results, text) => {
    const notes = mergeNotes(loc.notes, `Auto ${today}: ${text}`);
    loc.notes = notes;
    return sheets.writeCells(cov.tab, [
      { row: loc.rowNumber, col: col.status, value: status },
      { row: loc.rowNumber, col: col.dateRun, value: today },
      { row: loc.rowNumber, col: col.results, value: results },
      { row: loc.rowNumber, col: col.notes, value: asText(notes) },
    ]);
  };

  let failuresInARow = 0;
  const target = options.supplyTarget ?? null;
  for (let i = 0; i < queue.length; ) {
    if (target != null && summary.bankBefore + summary.added >= target) {
      summary.status = 'supply target reached';
      break;
    }
    const wave = queue.slice(i, i + Math.max(1, scraper.wave ?? 1));
    let outcome;
    try {
      outcome = await scraper.scrapeWave(wave);
    } catch (err) {
      if (err instanceof PlacesBudgetError) {
        summary.status = 'stopped: Google Places budget for this run used';
        summary.notes.push(err.message);
        break;
      }
      if (err instanceof PlacesAccessError) {
        summary.status = 'stopped: Google refused the request (key, billing or API not set up)';
        summary.notes.push(err.message);
        break;
      }
      throw err;
    }
    const results = outcome.results ?? [];
    let bankingFailed = false;
    // Results already paid for are banked first, even when the same wave also hit the budget limit.
    for (let k = 0; k < results.length; k++) {
      const loc = wave[k];
      const res = results[k];
      if (!res.ok) {
        if (!res.limit) {
          summary.failures.push(`row ${loc.rowNumber} (${res.reason})`);
          failuresInARow++;
        }
        continue;
      }
      failuresInARow = 0;
      let added;
      let skipped;
      try {
        ({ added, skipped } = await bank.add(res.items, { source: scraper.name, state: loc.state, county: loc.county, keyword: loc.keyword }, { today, skip }));
      } catch (err) {
        summary.failures.push(`row ${loc.rowNumber} (could not save to the Lead Bank: ${String(err.message).slice(0, 100)}${res.datasetId ? `; the paid results are still in Apify dataset ${res.datasetId}` : ''})`);
        bankingFailed = true;
        continue;
      }
      for (const [reason, n] of Object.entries(skipped)) summary.skipped[reason] = (summary.skipped[reason] ?? 0) + n;
      summary.added += added;
      summary.found += res.items.length;
      // Deliberately not the words "Apify dataset <id>": the nightly import would try to resume that row.
      const text =
        `${res.items.length} found, ${added} banked in Lead Bank (${scraper.name}${res.datasetId ? `, source dataset ${res.datasetId}` : ''})` +
        (res.partial ? '; stopped at the cost cap, rerun by hand to get the rest' : '');
      await writeCoverage(loc, res.partial ? cov.partialStatus : cov.doneStatus, res.items.length, text);
      (res.partial ? summary.rowsPartial : summary.rowsFinished).push(loc.rowNumber);
      log(`Row ${loc.rowNumber} (${loc.keyword}, ${loc.county || loc.location}): ${text}`);
    }
    i += wave.length;
    if (bankingFailed) {
      summary.status = 'stopped: could not save to the Lead Bank';
      break;
    }
    if (outcome.stop) {
      summary.status = `stopped: ${outcome.stop}`;
      break;
    }
    if (failuresInARow >= 2) {
      summary.status = 'stopped: two scrapes failed in a row';
      break;
    }
  }
  if (summary.status === 'running') {
    const tried = summary.rowsFinished.length + summary.rowsPartial.length + summary.failures.length;
    summary.status = tried < queue.length ? 'done' : pending.length > queue.length ? 'done (more rows waiting)' : 'ran out of locations';
  }
  summary.bankAfter = summary.bankBefore + summary.added;
  summary.scraperReport = await scraper.report?.();
  return summary;
}

// ---------- the two scrapers ----------

/** Apify: burn down the plan's remaining credit but never past `reserveUsd` below the limit. */
export function apifyScraper({ apify, cfg, options = {} }) {
  const reserveUsd = options.reserveUsd ?? 10;
  const rowCapUsd = options.rowCapUsd ?? 25;
  const spendUsd = options.spendUsd ?? Infinity;
  let startUsed = null;
  let last = null;
  let ownSpent = 0; // what our own finished runs say they cost, in case Apify's usage figure lags behind
  const input = (loc) => ({ searchStringsArray: [loc.keyword], locationQuery: loc.location, language: cfg.apify.language });
  const usedNow = () => Math.max(last.usedUsd, (startUsed ?? last.usedUsd) + ownSpent);
  const spent = () => (startUsed == null ? 0 : Math.max(0, usedNow() - startUsed));
  return {
    name: 'apify',
    wave: options.parallel ?? cfg.apify.parallelRuns ?? 1,
    async prepare() {
      last = await apify.usage();
      if (!last) return { stop: 'could not read the Apify usage (is APIFY_TOKEN set?), so spending cannot be capped' };
      startUsed = last.usedUsd;
      const info = `Apify this month: ${money(last.usedUsd)} of ${money(last.limitUsd)} used, ${money(last.leftUsd)} left, resets ${String(last.resetsAt ?? '?').slice(0, 10)}. Keeping ${money(reserveUsd)} in reserve.`;
      return last.leftUsd - reserveUsd < MIN_ROW_USD ? { stop: `Apify has ${money(last.leftUsd)} left, which is inside the ${money(reserveUsd)} reserve`, info } : { info };
    },
    async scrapeWave(rows) {
      last = (await apify.usage()) ?? last;
      const usable = Math.min(last.limitUsd - usedNow() - reserveUsd, spendUsd - spent());
      if (usable < MIN_ROW_USD) {
        return { results: [], stop: `Apify budget used (${money(spent())} spent this run, ${money(Math.max(0, last.limitUsd - usedNow()))} left of the limit, ${money(reserveUsd)} kept in reserve)` };
      }
      const cap = Math.min(rowCapUsd, usable / rows.length);
      // allSettled: one run hitting the limit must not throw away what the other runs already paid for.
      const settled = await Promise.allSettled(
        rows.map(async (loc) => {
          const run = await apify.run(input(loc), { maxChargeUsd: cap });
          ownSpent += run.costUsd ?? 0;
          if (!run.datasetId) return { ok: false, reason: `run ${run.runId ?? ''} ${run.status}`.trim() };
          let items;
          try {
            items = await apify.getItems(run.datasetId);
          } catch (err) {
            return { ok: false, reason: `could not read the results of Apify dataset ${run.datasetId}: ${String(err.message).slice(0, 80)}` };
          }
          if (run.status !== 'SUCCEEDED' && !items.length) return { ok: false, reason: `${run.status}, dataset ${run.datasetId}` };
          const hitCap = run.costUsd != null && run.costUsd >= cap * 0.97;
          return { ok: true, items, datasetId: run.datasetId, partial: run.status !== 'SUCCEEDED' || hitCap };
        }),
      );
      let stop = null;
      const results = settled.map((r) => {
        if (r.status === 'fulfilled') return r.value;
        if (r.reason instanceof ApifyLimitError) {
          stop = 'Apify budget used (Apify refused to start another run)';
          return { ok: false, limit: true, reason: 'Apify limit' };
        }
        return { ok: false, reason: String(r.reason?.message ?? r.reason).slice(0, 120) };
      });
      return { results, stop };
    },
    async report() {
      const u = (await apify.usage()) ?? last;
      return u ? `Apify now ${money(u.usedUsd)} of ${money(u.limitUsd)} used (about ${money(spent())} this run)` : 'Apify usage unknown';
    },
  };
}

/** Google Places API: official, priced per request, about 20,000 places a month free. */
export function placesScraper({ places }) {
  return {
    name: 'places',
    wave: 1,
    async prepare() {
      return {};
    },
    async scrapeWave([loc]) {
      try {
        const r = await places.scrapeArea({ keyword: loc.keyword, location: loc.location });
        return { results: [{ ok: true, items: r.items }] };
      } catch (err) {
        if (err instanceof PlacesBudgetError || err instanceof PlacesAccessError) throw err;
        return { results: [{ ok: false, reason: err.message.slice(0, 120) }] };
      }
    },
    report: () => `Google Places: ${places.stats.paidRequests} paid requests (about ${money(places.estimatedUsd())} at list price, before the free monthly allowances), ${places.stats.freeRequests} free id-only requests`,
  };
}

// ---------- command line ----------

/**
 * Google's Maps Platform terms (checked 2026-11-30) do not let customers "copy and save business names,
 * addresses" or "bulk download ... places information", and the Places API terms only allow caching the place ID
 * (latitude and longitude for 30 days). Saving phone numbers and names in a lead list is exactly that, so the
 * Places source stays off unless someone sets ALLOW_PLACES_STORAGE=true on purpose.
 */
export function assertPlacesAllowed(env = process.env) {
  if (env.ALLOW_PLACES_STORAGE === 'true') return;
  throw new Error(
    "The Google Places source is switched off. Google's terms (cloud.google.com/maps-platform/terms, section 3.2.3) do not allow copying and saving business names, addresses and other places information, which is what a lead list does. " +
      'Set ALLOW_PLACES_STORAGE=true only if you have decided to accept that risk. See "Google Places" in README.md.',
  );
}

function report(s) {
  const lines = [
    `Status: ${s.status}`,
    `Source: ${s.source}`,
    `Places found: ${s.found}   added to the Lead Bank: ${s.added}`,
    `Lead Bank unsent leads: ${s.bankBefore} before, ${s.bankAfter ?? s.bankBefore} after`,
    `Coverage Log rows finished: ${s.rowsFinished.length}, half done: ${s.rowsPartial.length}, still waiting overall: ${s.pendingLocations}`,
  ];
  for (const [reason, n] of Object.entries(s.skipped)) lines.push(`Left out (${reason}): ${n}`);
  if (s.failures.length) lines.push(`Scrape failures: ${s.failures.join(', ')}`);
  if (s.scraperReport) lines.push(s.scraperReport);
  for (const n of s.notes) lines.push(`Note: ${n}`);
  if (s.preview) lines.push(`Next rows:\n${JSON.stringify(s.preview, null, 2)}`);
  return lines.join('\n');
}

async function main() {
  loadEnv();
  const a = argv();
  const source = a.option('--source') ?? process.env.SOURCE ?? 'apify';
  const dryRun = a.flag('--dry-run') || process.env.DRY_RUN === 'true';
  const num = (flag, env) => a.number(flag) ?? (process.env[env] ? Number(process.env[env]) : null);
  const options = {
    dryRun,
    maxLocations: num('--max-locations', 'MAX_LOCATIONS'),
    supplyTarget: num('--supply-target', 'SUPPLY_TARGET'),
    reserveUsd: num('--reserve-usd', 'RESERVE_USD') ?? undefined,
    rowCapUsd: num('--row-cap-usd', 'ROW_CAP_USD') ?? undefined,
    spendUsd: num('--spend-usd', 'SPEND_USD') ?? undefined,
  };
  const maxPaidRequests = num('--max-paid-requests', 'MAX_PAID_REQUESTS') ?? undefined;

  const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
  need(['SHEET_ID', process.env.GOOGLE_SERVICE_ACCOUNT_FILE ? 'GOOGLE_SERVICE_ACCOUNT_FILE' : 'GOOGLE_SERVICE_ACCOUNT_JSON']);
  if (source === 'apify') need(['APIFY_TOKEN']);
  else if (source === 'places') {
    assertPlacesAllowed();
    need(['GOOGLE_PLACES_API_KEY']);
  }
  else throw new Error(`--source must be apify or places, not "${source}"`);

  const sheets = createSheetsClient({ serviceAccount: await loadServiceAccount(), spreadsheetId: sheetIdFromEnv() });
  const bank = createBank({ sheets, tab: config.bank?.tab ?? 'Lead Bank', stateTab: config.bank?.stateTab ?? 'Bank State' });
  const scraper =
    source === 'apify'
      ? apifyScraper({ apify: createApifyClient({ token: process.env.APIFY_TOKEN, actor: config.apify.actor, maxWaitMinutes: config.apify.maxWaitMinutes }), cfg: config, options })
      : placesScraper({
          places: createPlacesClient({
            apiKey: process.env.GOOGLE_PLACES_API_KEY,
            maxPaidRequests: maxPaidRequests ?? config.places?.maxPaidRequestsPerRun ?? 400,
            maxDepth: config.places?.maxDepth ?? 5,
            log: console.log,
          }),
        });

  let summary;
  let exitCode = 0;
  try {
    summary = await runBank({ config, sheets, bank, scraper, options });
  } catch (err) {
    summary = { status: `error: ${err.message}`, source, found: 0, added: 0, bankBefore: 0, pendingLocations: 0, skipped: {}, failures: [], rowsFinished: [], rowsPartial: [], notes: [] };
    console.error(`::error::${err.message}`);
    exitCode = 1;
  }
  const text = report(summary);
  console.log(`\n${text}`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Lead Bank fill (${source})\n\n\`\`\`\n${text}\n\`\`\`\n`);
  process.exitCode = exitCode;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
  });
}
