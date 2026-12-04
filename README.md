# Nightly lead import for RogoFX_Lead_Tracker (replaces the Make scenario)

Monday to Saturday at about 1:40am Chicago time (2:40am in summer), GitHub Actions runs this job. It doesn't run on Sunday. It doesn't need Make or a server, and your computer can be off.

## What it does each night

1. Counts how many leads were already added to **Master Leads** today. It will add 1,000 minus that number.
2. Goes down the **Coverage Log** from the top. It picks up every row marked `Not run`, plus the rows Make left on `Processing`.
3. Runs the Apify Google Maps scraper with that row's **Keyword** and **Location**. There's no limit on how many places it returns.
4. Skips anyone it shouldn't contact:
   - places with no phone number, or listed as closed
   - anyone on **Do Not Contact**
   - anyone already in **Master Leads** (matched on phone number)
   - anyone already in GHL
   - categories you marked **No** on the **Categories** tab, such as parks and plant nurseries
   - mowing and lawn-care crews (see "Installers only" below)
5. Creates everyone else in GHL with the same fields Make used: first name and company name (with LLC/Inc removed), phone, address, city, state and website. Then it puts each one in the **SMS Pipeline**, stage **New Prospect**, named after the business, as Make did. Landing in that stage is what starts the **Initial SMS Sequence (Add Leads Here)** workflow. The pipeline and stage are set in `config.json` under `ghl.opportunity`.
6. Adds each new lead to **Master Leads**.
7. Marks the Coverage Log row `Run`, with Date run, Results returned and a short note.
8. Stops at **1,000 new contacts** for the day.

The **Dashboard** tab updates by itself. "Counties run" counts the Coverage Log rows marked Run, and the funnel counts the rows in Master Leads.

### Leads already paid for come first (the paid backlog)

Make's old scrapes (October to 12 November) are saved in Apify as the dataset `rogofx-paid-backlog`: 10,031 businesses with a phone, after removing duplicates, closed places and anyone already in Master Leads. Every night the job works through that list **before scraping anything new**:

- Each lead gets the same checks as a new scrape: Do Not Contact, Master Leads, the Categories tab and a GHL duplicate check. Most of these businesses are probably in GHL already, so many are skipped.
- New ones are created in GHL and added to Master Leads with the Coverage Log row's state, county and keyword, and the note `Auto import (paid backlog)`.
- It stops at the daily limit and carries on from the same place the next night. Its place is saved in the Apify key-value store `rogofx-paid-backlog-state`.
- Nights spent on the backlog cost nothing in Apify. When the list runs out, that same night carries on with Coverage Log scraping as described above. The run report says how many backlog leads are left.
- The Coverage Log isn't changed for backlog leads, because their counties are already marked Run.
- To skip the backlog, delete the `backlog` block from `config.json`.

### The Lead Bank (scraping and texting are separate)

The **Lead Bank** tab in the sheet holds scraped businesses that are waiting to be texted. Scrapers fill it. The nightly import takes its daily share from it. Because the leads sit in your own sheet, they stay yours if you cancel a scraping subscription.

- **Fill it** with **Actions → Fill Lead Bank → Run workflow** (or `npm run bank`). It scrapes Coverage Log rows marked `Not run`, puts the usable businesses in the bank, and marks each row `Run` with a note. **It never talks to GHL and never sends a text.**
- **Same checks as the nightly import:** places with no phone, closed places, Do Not Contact, anyone already in Master Leads, categories marked No and mowing crews are left out before they reach the bank. The nightly import checks again (including GHL) when it takes a lead out.
- **The nightly import** uses the paid backlog first, then the bank, then (unless `scrapeNew` is `false`) scrapes new counties as before. Its place in the bank is saved in the **Bank State** tab, cell B2. **Don't sort or delete rows in the Lead Bank tab**, and don't edit B2: the place is a row number, so sorting would skip or repeat leads.
- **Texts per day:** the import takes up to `dailyLimit` leads a night. GHL's drip still decides how many first texts go out each day, so leads simply wait in the New Prospect stage.
- `scrapeNew: false` in `config.json` turns off scraping inside the nightly import. Use it once the bank is the only source.

#### Send the bank to GHL by hand (Bank to GHL)

**Actions → Send Lead Bank to GHL → Run workflow** (or `npm run bank-to-ghl -- --limit 50`) sends leads from the bank into GoHighLevel without the nightly import. Each lead becomes a contact plus a card in SMS Pipeline › New Prospect, which starts the SMS workflow, so GHL's drip decides how many first texts go out per day.

- **You type how many:** the **limit** box is the number of *new* contacts to send. Leads that are skipped (already in GHL, Do Not Contact, no longer pass the filters) don't count. A blank or non-numeric limit stops the run before anything happens.
- **Ignores `dailyLimit`** and how many were already added today, so a test batch of 50 and then the rest can run on the same day. It carries on from the saved place in the bank (Bank State, B2), so no lead is sent twice.
- **Never scrapes, never touches Apify, skips the paid backlog.** Same checks, filters, Master Leads rows and GHL steps as the nightly import.
- **It does not need the nightly workflow enabled and does not enable it.** Keep `nightly.yml` disabled: while it is, the 4:30 AM dispatch from cron-job.org does nothing.
- **Dry run is ticked by default:** it reads the sheet and says how many leads the bank holds. Untick it to send.
- **Think about the queue first:** every lead sent waits in the New Prospect stage for the drip. Check the drip's daily cap and days of the week in GHL before sending thousands.

### Installers only (no mowing crews)

RogoFX sells to hardscapers and landscape designers whose installs run $5k and up. A crew that mows lawns can't use those leads, so the job skips:

- places whose Google category is in `installersOnly.skipCategories`: Lawn care service, Gardener, Pressure washing service, Plant nursery and the like;
- places whose name says mowing: lawn, lawn care, mow, mowing, cuts, cutz (`installersOnly.skipName`).

A name that also says hardscape, pavers, patio, design, outdoor living, stone, pool, lighting, irrigation or turf is always kept (`installersOnly.keepName`), so "Coastal Lawn & Hardscape" is still contacted. This check wins over a **Yes** on the Categories tab. The run report lists these as "not an installer". Make's paid backlog is about 39 % mowing crews by this test, so expect plenty of skips there. Delete the `installersOnly` block from `config.json` to contact everyone again.

### Funnel tab

After the import, the job reads GHL and rewrites a **Funnel** tab in the sheet, creating the tab the first time. It shows texted → replied → booked → showed → no-show → signed, plus booked per text, show rate and close rate. It splits by the month the lead was added and by installer vs mowing crew.

- **Texted** means contacts tagged `sms`, so test contacts and inbound leads stay out.
- **Replied** means a "positive replied", "hot lead" or "not interested" tag, or an SMS Pipeline card past New Prospect.
- **Booked** means the `demo call booked` tag or a Sales Pipeline card.
- **Showed** and **Signed** come from the Sales Pipeline stages: Appointment Showed, No-Show and New Client.
- **Signed value** is the card's value: put the real monthly fee there.

The numbers are only as good as the stages. Nothing showed or signed is counted until those cards get moved, so the GHL workflows that move them matter. Run it by hand with `npm run funnel`. The stage and tag names are under `funnel` in `config.json`.

### Never paying Apify twice for the same county

- As soon as a scrape finishes, its row is marked `Partial` and the Apify dataset ID is saved in Notes.
- If the job reaches 1,000 partway through a county, or crashes, the next night finishes that county from the saved results instead of scraping it again.
- To save time, it scrapes up to 3 counties at once. Any that are left over at the end of the night are saved the same way.
- Rows you marked `Partial` by hand (with no saved dataset) are left alone, just as Make leaves them.

## One-time setup

### 1. Google: let the job read and write the sheet

1. Go to <https://console.cloud.google.com> and create a project (any name).
2. Go to **APIs & Services → Library**, search for **Google Sheets API**, and click **Enable**.
3. Go to **IAM & Admin → Service Accounts → Create service account**. Any name works, and you can skip the roles step.
4. Open the new service account and go to **Keys → Add key → Create new key → JSON**. A `.json` file downloads.
5. Open **RogoFX_Lead_Tracker**, click **Share**, and paste the service account's email address (it ends in `iam.gserviceaccount.com` and is listed as `client_email` in the JSON file). Give it **Editor** access.

### 2. GoHighLevel and Apify

- **GHL token:** in the sub-account, go to **Settings → Private Integrations → Create new integration**. Give it the **View Contacts**, **Edit Contacts**, **View Opportunities** and **Edit Opportunities** scopes, then copy the token.
- **GHL location ID:** the part after `/location/` in your GHL web address.
- **Apify token:** in the Apify Console, go to **Settings → API & Integrations** and copy the token.

### 3. GitHub

1. Create a repository at <https://github.com/new>. Expect a night to take around an hour, mostly waiting for Apify. That gives you two choices:
   - **Public repository:** unlimited free minutes. Your tokens are stored as secrets, so nobody can see them, but anyone can read the code.
   - **Private repository:** 2,000 free minutes a month, which a month of nightly runs can go over. By default GitHub then stops running jobs until the next month. To prevent that, set a small spending limit (a few dollars) under **Settings → Billing**.
2. Upload every file in this folder, including the hidden `.github` folder. In Finder, press **Cmd+Shift+.** to show hidden files. Don't upload a `.env` file or your Google JSON key.
3. In the repository, go to **Settings → Secrets and variables → Actions → New repository secret** and add each of these:

| Secret | Value |
|---|---|
| `SHEET_ID` | The sheet's link (the job pulls the ID out of it) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | The entire contents of the downloaded JSON key file |
| `APIFY_TOKEN` | Apify token |
| `GHL_TOKEN` | GHL Private Integration token |
| `GHL_LOCATION_ID` | GHL location ID |

`GHL_WORKFLOW_ID` is optional. Leave it out, because Make never added contacts to a workflow; your GHL trigger does that.

## Switching over from Make

1. **Dry run:** go to **Actions → Nightly lead import → Run workflow**, leave **Dry run** ticked, and run it. This only reads the sheet. It shows today's budget, how many rows are waiting, and the next 5 rows it would scrape.
2. **Small real run:** run the workflow again with **Dry run** unticked, **limit** `5` and **max locations** `1`. These 5 are real leads, and GHL will text them as on any normal night. Then check:
   - the 5 contacts appear in GHL and the SMS workflow starts for them
   - 5 new rows appear at the bottom of Master Leads
   - the Coverage Log row shows `Run` (or `Partial`), and the Dashboard has updated
3. **Go live:** the nightly schedule stays off until you switch it on, so it can't run alongside Make by accident.
   1. Turn off the Make scenario. Don't run both, or they'll scrape and create contacts twice.
   2. In the repository, go to **Settings → Secrets and variables → Actions → Variables → New repository variable**. Name it `NIGHTLY_ENABLED` and set it to `true`.

   From then on, the job runs Monday to Saturday by itself.

## Day to day

- **What happened last night:** look at the Dashboard, the Coverage Log Notes, or the run on the **Actions** page.
- **Problems:** if a run fails, GitHub emails you. That includes running out of `Not run` rows before reaching 1,000.
- **What starts it each morning:** a free timer at cron-job.org starts the job at **4:30am Chicago time**, Monday to Saturday (setup below). A night takes about 30–60 minutes, so contacts are in the SMS pipeline well before 7am. GitHub's own timer (the `cron` line in `.github/workflows/nightly.yml`, 07:37 UTC) is only a backup: GitHub started it about 8 hours late on 12 and 13 November. When the backup starts after the morning run, it sees the day's 1,000 are already in Master Leads and stops.
- **Apify spending limit:** each run prints this month's Apify spend. If the limit is used up (or less than `apify.stopBelowUsd` is left), the run stops before scraping, says how much is used and when it resets, and GitHub emails you. Nothing in the sheet or GHL changes. Raise the limit at <https://console.apify.com/billing/limits> or wait for the reset.
- **Pause it:** turn the job off at cron-job.org **and** change the `NIGHTLY_ENABLED` variable to `false` (that one only stops GitHub's backup timer). Manual runs from the Actions page still work while it's paused.

## Starting on time with cron-job.org (one-time setup)

1. **A GitHub token that can only start this job:** go to <https://github.com/settings/personal-access-tokens/new>.
   - Token name: `cron-job.org lead import`. Expiration: 1 year.
   - Repository access: **Only select repositories**, then pick `rogofx-lead-import`.
   - Permissions: **Actions → Read and write**. Leave everything else as it is.
   - Click **Generate token** and copy it.
2. **The timer:** sign up free at <https://cron-job.org>, then **Create cronjob**.
   - URL: `https://api.github.com/repos/rogalfx/rogofx-lead-import/actions/workflows/nightly.yml/dispatches`
   - Schedule: **Custom**, every day of the month, Monday to Saturday, at **04:30**. Time zone: **America/Chicago**, so it moves with daylight saving time by itself.
   - **Advanced** tab:
     - Request method: **POST**
     - Headers: `Authorization` = `Bearer ` followed by the token; `Accept` = `application/vnd.github+json`
     - Request body: `{"ref":"main","inputs":{"dry_run":"false"}}`. Without `"dry_run":"false"` it would only do a dry run.
   - Save, then press **Test run**. GitHub answers **204**, and a new run appears on the **Actions** page.
3. When the token expires next year, make a new one and paste it into the cron job's `Authorization` header.

## Settings (`config.json`)

| Setting | Now | What it does |
|---|---|---|
| `dailyLimit` | 1000 | The most new contacts per day |
| `apify.parallelRuns` | 3 | How many counties are scraped at once |
| `backlog` | Make's paid scrapes | The Apify dataset worked through before any new scraping (see "Leads already paid for come first") |
| `bank` | Lead Bank tab | Where scraped leads wait. Remove the block to run without a bank |
| `places` | 400 paid requests a run | Caps for the Google Places scraper (`maxPaidRequestsPerRun`, `maxDepth`) |
| `scrapeNew` | on (not set) | Set to `false` to stop the nightly import scraping new counties; it then uses only the backlog and the bank |
| `apify.stopBelowUsd` | 3 | Don't start another scrape when less than this many dollars of the Apify monthly limit is left, so a county isn't cut off halfway and still billed |
| `masterLeads.status` | Texted | The Status written on new Master Leads rows. The Dashboard counts these under "Texted". |
| `installersOnly` | on | Skips mowing and lawn-care crews by category or name (see "Installers only") |
| `funnel` | SMS + Sales pipelines | Tags and stage names the Funnel tab counts |
| `skipClosedPlaces` | true | Skips businesses Google lists as closed. This is checked here, after the scrape: Apify's own "skip closed places" filter is billed on every place, so it isn't used |

## Google Places API (built, switched off)

`node src/bank-run.js --source places` fills the bank from Google's **Places API (New)**. It is built and tested, but **it is off and should stay off unless you decide otherwise**, because it conflicts with Google's terms.

**What the terms say (read 30 Nov 2026).** Google Maps Platform Terms of Service, section 3.2.3(a), bans copying and saving business names, addresses and reviews, and bulk-downloading places information. The Places API's own terms only allow caching the place ID (latitude and longitude for 30 days). A lead list in a sheet and in GHL stores exactly the names, addresses and phone numbers those terms rule out, so there is no compliant way to use this API for this job. The job refuses `--source places` unless the setting `ALLOW_PLACES_STORAGE` is `true` (a repository variable on GitHub). Apify's Google Maps actor scrapes Google Maps pages directly, which Google's terms do not allow either; that is the risk of today's setup, not something new.

**Why it was attractive anyway.** One Text Search request returns up to 20 places and costs the same however many places come back. The tier with phone numbers and websites is $35 per 1,000 requests with the first 1,000 a month free, and the search that returns only place IDs is free. So the job explores an area with free ID-only searches (splitting it into quarters whenever one search hits Google's 60-result cap) and pays for one request per 20 places. At best that is about $1.75 per 1,000 places, against Apify's $3–4. These figures are from the price list; nothing has been run with a real key.

If you ever do turn it on: use a **separate Google Cloud project** with billing, enable Places API (New), restrict the key to it, set a daily quota cap and a budget alert, and add the key as the repository secret `GOOGLE_PLACES_API_KEY`. `places.maxPaidRequestsPerRun` in `config.json` (400, about $14 at list price) is a second cap. Compare one county with what Apify found before relying on it: businesses that travel to customers may not appear with a map position.

**Sources that do allow storing the data** would be a licensed lead-data provider or an open dataset such as Overture Maps (free, open licence). Neither is wired in. A quick look at Overture found far fewer landscapers in North Carolina than Google has, so it would need its own test.

## Using up the Apify plan first, then switching

Apify has a monthly limit and the job can burn down what is left without passing it:

1. **Dry run:** Actions → Fill Lead Bank, source `apify`, leave **Dry run** ticked. It prints this month's Apify spend, the limit, the reset date and the next rows.
2. **Run:** untick Dry run. It keeps `reserve_usd` (default $10) unspent, caps every single scrape with Apify's `maxTotalChargeUsd` so one big county cannot jump past the limit, re-reads the usage before every wave of 3 scrapes, and also adds up what its own runs cost in case Apify's number is late. `spend_usd` limits one run further.
3. A scrape that was cut off by its cost cap is marked `Partial`, not `Run`. A scrape whose results could not be read is left `Not run` and the run report names the Apify dataset that holds the paid results.
4. **Leads already in `rogofx-paid-backlog`:** run **copy-backlog** once (Fill Lead Bank, task `copy-backlog`). It copies the unused ones into the bank and marks the backlog finished, so the importer never needs Apify to read it.
5. **After the plan is used up:** set `scrapeNew` to `false` so the nightly import works only from the backlog and the bank, and decide where new leads come from (see "Google Places API (built, switched off)"). Don't cancel or downgrade Apify until the unused backlog is copied.

## Running it on your own computer (optional)

You'll need Node 22 or later. Copy `.env.example` to `.env`, fill it in, and put the Google JSON key next to it as `service-account.json`. Then:

```bash
npm run dry-run
```

```bash
npm test
```

## Costs

- **GitHub Actions:** free for a public repository. A private repository may run a few dollars over its free minutes (see the GitHub step above).
- **Apify:** billed per place scraped, about $3–4 per 1,000 places depending on your Apify plan, plus a few cents a run. Many places are skipped (no phone, already contacted), so 1,000 new contacts can take 2,000–3,000 places: roughly $6–12 a night, or $150–300 over a month of Monday-to-Saturday runs. An $80 monthly limit covers about a week to ten days. With no place limit, big counties return more places and cost more, but every place is used: whatever isn't processed tonight is saved for tomorrow.
- **GHL:** no extra cost.
- **Google Places:** off, see above. The price list suggests $2–5 per 1,000 places, never measured.
- **Scraping ahead:** only scrape what you can text. GHL sends first texts to about 300 new contacts a day, so a bank bigger than a few weeks' worth just sits there.
