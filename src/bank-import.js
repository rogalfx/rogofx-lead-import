// One-time: copies the leads still unused in the old Apify "paid backlog" dataset into the Lead Bank,
// so everything lives in the sheet and nothing depends on the Apify account after the plan is cancelled.
//
//   node src/bank-import.js --dry-run   shows how many would be copied
//   node src/bank-import.js             copies them and marks the backlog finished
//
// Afterwards delete the "backlog" block from config.json (the importer then no longer needs Apify at all).
import { readFile } from 'node:fs/promises';
import { createApifyClient } from './apify.js';
import { createBank } from './bank.js';
import { argv, loadEnv, loadServiceAccount, need, sheetIdFromEnv } from './env.js';
import { loadSkip } from './bank-run.js';
import { localDate } from './pipeline.js';
import { createSheetsClient } from './sheets.js';

const PAGE = 1000;

export async function importBacklog({ config: cfg, sheets, apify, bank, dryRun = false, now = () => new Date(), log = console.log }) {
  const bl = cfg.backlog;
  if (!bl?.datasetId) throw new Error('config.json has no backlog block: nothing to import.');
  const today = localDate(now(), cfg.timezone);
  const progress = (await apify.getRecord(bl.stateStoreId, 'progress')) ?? {};
  const total = await apify.datasetSize(bl.datasetId);
  const from = Number(progress.offset) || 0;
  log(`Paid backlog: ${from} of ${total} already used, ${Math.max(0, total - from)} to copy.`);
  const result = { total, from, read: 0, added: 0, skipped: {} };
  if (dryRun) return result;

  await bank.ensure();
  const skip = await loadSkip({ cfg, sheets });
  for (let offset = from; offset < total; offset += PAGE) {
    const page = await apify.getItemsPage(bl.datasetId, offset, PAGE);
    if (!page.length) break;
    const byCounty = new Map();
    for (const item of page) {
      const k = `${item.sourceState}|${item.sourceCounty}|${item.sourceKeyword}`;
      if (!byCounty.has(k)) byCounty.set(k, []);
      byCounty.get(k).push(item);
    }
    for (const items of byCounty.values()) {
      const meta = { source: 'apify (paid backlog)', state: items[0].sourceState, county: items[0].sourceCounty, keyword: items[0].sourceKeyword };
      const { added, skipped } = await bank.add(items, meta, { today, skip });
      result.added += added;
      for (const [reason, n] of Object.entries(skipped)) result.skipped[reason] = (result.skipped[reason] ?? 0) + n;
    }
    result.read += page.length;
    log(`  copied through ${offset + page.length} of ${total}: ${result.added} in the bank so far`);
  }
  // Mark it finished so the importer never reads the Apify dataset again.
  await apify.setRecord(bl.stateStoreId, 'progress', { offset: total, total, updated: now().toISOString(), note: 'copied to the Lead Bank' });
  return result;
}

async function main() {
  loadEnv();
  const a = argv();
  const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
  need(['SHEET_ID', 'APIFY_TOKEN', process.env.GOOGLE_SERVICE_ACCOUNT_FILE ? 'GOOGLE_SERVICE_ACCOUNT_FILE' : 'GOOGLE_SERVICE_ACCOUNT_JSON']);
  const sheets = createSheetsClient({ serviceAccount: await loadServiceAccount(), spreadsheetId: sheetIdFromEnv() });
  const apify = createApifyClient({ token: process.env.APIFY_TOKEN, actor: config.apify.actor, maxWaitMinutes: config.apify.maxWaitMinutes });
  const bank = createBank({ sheets, tab: config.bank?.tab ?? 'Lead Bank', stateTab: config.bank?.stateTab ?? 'Bank State' });
  const dryRun = a.flag('--dry-run') || process.env.DRY_RUN === 'true';
  const r = await importBacklog({ config, sheets, apify, bank, dryRun });
  const text = [`${dryRun ? 'Dry run: ' : ''}Backlog leads read: ${r.read} of ${r.total - r.from} remaining, added to the Lead Bank: ${r.added}`, ...Object.entries(r.skipped).map(([k, n]) => `Left out (${k}): ${n}`)].join('\n');
  console.log(`\n${text}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Backlog to Lead Bank\n\n\`\`\`\n${text}\n\`\`\`\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
  });
}
