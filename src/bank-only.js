// "Bank to GHL": send leads from the Lead Bank into GoHighLevel on demand.
//
// It is the nightly importer with three differences, all set here:
//   - nothing is scraped (scrapeNew off, no Apify), so it costs nothing in Apify;
//   - the paid backlog is skipped (it is already copied into the bank);
//   - the count comes from the limit you type (index.js passes it on as options.limit), not from
//     dailyLimit and not from how many leads were already added today, so you can send a test
//     batch and then the rest on one day.
// Everything else (duplicate checks, Do Not Contact, categories, installers only, Master Leads,
// SMS Pipeline > New Prospect) is the same code the nightly import runs.

/** Returns a copy of the config with scraping off and the daily cap replaced by `limit`. */
export function bankOnlyConfig(config, limit) {
  if (!config.bank) throw new Error('config.json has no "bank" block, so there is no Lead Bank to send from.');
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error('Bank to GHL needs a limit: how many new contacts to send (a whole number, 1 or more). Nothing was sent.');
  }
  // The pipeline works out its budget as dailyLimit minus today's additions, then caps it at `limit`.
  // A huge dailyLimit leaves `limit` as the only cap.
  return { ...config, scrapeNew: false, backlog: null, dailyLimit: Number.MAX_SAFE_INTEGER };
}
