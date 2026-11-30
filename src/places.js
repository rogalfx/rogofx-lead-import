// Google Places API (New) scraper: the official, per-request-priced alternative to the Apify Google Maps actor.
//
// NOT IN USE. Google's Maps Platform terms (section 3.2.3) forbid copying and saving business names, addresses
// and other places information, and the Places terms only allow caching the place ID. A lead list stores exactly
// that, so bank-run.js refuses this source unless ALLOW_PLACES_STORAGE=true. Kept so the choice stays open.
//
// Why this is cheap: Text Search returns up to 20 places per request and bills per REQUEST, not per place.
// "Text Search Enterprise" (the tier that includes phone and website) is $35 per 1,000 requests, with the
// first 1,000 requests each month free, so a full page is about $1.75 per 1,000 places, and about 20,000
// places a month cost nothing. Text Search with only the place id ("IDs Only") is free and unlimited, so
// the area is first explored with free id-only searches to find where the 60-result cap is hit, and the
// paid requests are only spent on tiles that are small enough to return everything.
//
// Prices checked on developers.google.com/maps/billing-and-pricing/pricing, 2026-11-30.
import { HttpError, request as httpRequest } from './http.js';

const API = 'https://places.googleapis.com/v1/places:searchText';
const PAGE_SIZE = 20; // the API maximum
const RESULT_CAP = 60; // Text Search never returns more than 3 pages for one query
const ENTERPRISE_USD_PER_REQUEST = 35 / 1000; // list price, 0 to 100,000 requests a month (first 1,000 a month are free)
const PRO_USD_PER_REQUEST = 32 / 1000; // the one area lookup per row (first 5,000 a month are free)

// Id-only fields keep the request in the free "Essentials (IDs Only)" tier.
const IDS_MASK = 'places.id,nextPageToken';
// Phone, website and rating make it an Enterprise request. Everything else here rides along at no extra cost.
const FULL_MASK = [
  'places.id',
  'places.displayName',
  'places.formattedAddress',
  'places.addressComponents',
  'places.nationalPhoneNumber',
  'places.internationalPhoneNumber',
  'places.websiteUri',
  'places.googleMapsTypeLabel',
  'places.primaryTypeDisplayName',
  'places.businessStatus',
  'places.rating',
  'places.userRatingCount',
  'places.googleMapsUri',
  'nextPageToken',
].join(',');
const VIEWPORT_MASK = 'places.id,places.displayName,places.viewport';

/** The key is wrong, the API is not switched on, or billing is off: nothing else will work either. */
export class PlacesAccessError extends Error {}
/** The run's cap on paid requests would be exceeded. Nothing was spent on the area that triggered it. */
export class PlacesBudgetError extends Error {
  constructor(needed, left) {
    super(`Google Places budget for this run is used up (this area needs about ${needed} paid requests, ${left} left).`);
    this.needed = needed;
    this.left = left;
  }
}

const component = (p, type) => (p.addressComponents ?? []).find((c) => (c.types ?? []).includes(type));

/** A Places API place -> the same fields the Apify Google Maps actor returned, so the importer needs no changes. */
export function toItem(p) {
  const number = component(p, 'street_number')?.longText;
  const route = component(p, 'route')?.longText;
  const street = [number, route].filter(Boolean).join(' ') || String(p.formattedAddress ?? '').split(',')[0].trim();
  const city = (component(p, 'locality') ?? component(p, 'postal_town') ?? component(p, 'sublocality_level_1') ?? component(p, 'administrative_area_level_3'))?.longText ?? '';
  const intl = String(p.internationalPhoneNumber ?? '').replace(/[^\d+]/g, '');
  return {
    title: p.displayName?.text ?? '',
    street,
    city,
    state: component(p, 'administrative_area_level_1')?.longText ?? '', // "Alabama", like the Apify actor
    phone: p.nationalPhoneNumber ?? '',
    phoneUnformatted: intl.startsWith('+') ? intl : intl ? `+${intl}` : '',
    website: p.websiteUri ?? '',
    // Google Maps' own label ("Landscaper", "Lawn care service") matches the Categories tab best.
    categoryName: p.googleMapsTypeLabel?.text ?? p.primaryTypeDisplayName?.text ?? '',
    permanentlyClosed: p.businessStatus === 'CLOSED_PERMANENTLY',
    temporarilyClosed: p.businessStatus === 'CLOSED_TEMPORARILY',
    totalScore: p.rating ?? null,
    reviewsCount: p.userRatingCount ?? null,
    placeId: p.id ?? '',
    url: p.googleMapsUri ?? '',
  };
}

/** Splits a rectangle into its 4 quarters. */
export function quarters({ low, high }) {
  const midLat = (low.latitude + high.latitude) / 2;
  const midLng = (low.longitude + high.longitude) / 2;
  return [
    { low: { latitude: low.latitude, longitude: low.longitude }, high: { latitude: midLat, longitude: midLng } },
    { low: { latitude: low.latitude, longitude: midLng }, high: { latitude: midLat, longitude: high.longitude } },
    { low: { latitude: midLat, longitude: low.longitude }, high: { latitude: high.latitude, longitude: midLng } },
    { low: { latitude: midLat, longitude: midLng }, high: { latitude: high.latitude, longitude: high.longitude } },
  ];
}

export function createPlacesClient({ apiKey, request = httpRequest, maxDepth = 5, maxPaidRequests = Infinity, log = () => {} }) {
  const stats = { freeRequests: 0, paidRequests: 0, viewportRequests: 0 };

  async function post(body, fieldMask, label) {
    try {
      return await request(API, { method: 'POST', headers: { 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': fieldMask }, body, label });
    } catch (err) {
      if (err instanceof HttpError && (err.status === 400 || err.status === 401 || err.status === 403) && /API key|PERMISSION_DENIED|billing|not enabled|has not been used/i.test(JSON.stringify(err.data ?? ''))) {
        throw new PlacesAccessError(
          `Google Places refused the request (${err.status}). Check that Places API (New) is enabled, billing is on for the project, and GOOGLE_PLACES_API_KEY is the right key. ${err.message}`,
        );
      }
      throw err;
    }
  }

  /** All pages (up to 3) of one text search inside a rectangle. */
  async function searchTile(keyword, rect, mask, counter) {
    const places = [];
    let pageToken;
    for (let page = 0; page < RESULT_CAP / PAGE_SIZE; page++) {
      const body = { textQuery: keyword, pageSize: PAGE_SIZE, locationRestriction: { rectangle: rect }, ...(pageToken ? { pageToken } : {}) };
      const res = await post(body, mask, 'Google Places search');
      stats[counter]++;
      places.push(...(res?.places ?? []));
      pageToken = res?.nextPageToken;
      if (!pageToken) break;
    }
    return places;
  }

  /** The map rectangle of a named area such as "Autauga County, Alabama, USA". */
  async function viewportFor(location) {
    const res = await post({ textQuery: location, pageSize: 1 }, VIEWPORT_MASK, 'Google Places find area');
    stats.viewportRequests++;
    const v = res?.places?.[0]?.viewport;
    if (!v?.low || !v?.high) throw new Error(`Google could not find the area "${location}"`);
    return { low: v.low, high: v.high };
  }

  return {
    stats,
    /** Upper-bound dollars so far at list price (ignores the free monthly allowances). */
    estimatedUsd: () => stats.paidRequests * ENTERPRISE_USD_PER_REQUEST + stats.viewportRequests * PRO_USD_PER_REQUEST,

    /**
     * Every place for one Coverage Log row: { items, tiles, paidRequests }.
     * Step 1 (free): search id-only, splitting any tile that hits the 60-result cap into 4.
     * Step 2 (paid): fetch phone, website and category for each tile, one request per 20 places.
     */
    async scrapeArea({ keyword, location }) {
      const area = await viewportFor(location);
      const leaves = [];
      const explore = async (rect, depth) => {
        const ids = await searchTile(keyword, rect, IDS_MASK, 'freeRequests');
        if (ids.length >= RESULT_CAP && depth < maxDepth) {
          for (const q of quarters(rect)) await explore(q, depth + 1);
        } else if (ids.length > 0) {
          leaves.push({ rect, count: ids.length, capped: ids.length >= RESULT_CAP });
        }
      };
      await explore(area, 0);

      const needed = leaves.reduce((sum, l) => sum + Math.ceil(l.count / PAGE_SIZE), 0);
      const left = maxPaidRequests - stats.paidRequests;
      if (needed > left) throw new PlacesBudgetError(needed, left);

      const seen = new Map();
      for (const leaf of leaves) {
        for (const p of await searchTile(keyword, leaf.rect, FULL_MASK, 'paidRequests')) if (p.id && !seen.has(p.id)) seen.set(p.id, toItem(p));
      }
      const capped = leaves.filter((l) => l.capped).length;
      log(`Places "${keyword}" in ${location}: ${seen.size} places, ${leaves.length} tiles, ${needed} paid requests${capped ? `, ${capped} tile(s) hit the 60 cap at the finest zoom` : ''}`);
      return { items: [...seen.values()], tiles: leaves.length, paidRequests: needed, cappedTiles: capped };
    },
  };
}
