#!/usr/bin/env node
/**
 * Fetch all Whacky Dub workshop items from Steam API
 * and save to workshop-names.json
 *
 * Usage:
 *   node scripts/fetch-workshop-items.js              # incremental (only since last fetch)
 *   node scripts/fetch-workshop-items.js --full        # force full catalog refresh
 *   STEAM_API_KEY=xxx node scripts/fetch-workshop-items.js
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const fs = require('fs');
const path = require('path');

const WORKSHOP_CACHE_FILE = path.join(__dirname, '..', 'workshop-names.json');
const STEAM_APP_ID = 1495860;

async function resolveCreatorNames(apiKey, creatorToPackIds) {
  if (creatorToPackIds.size === 0) return {};

  console.log(`Resolving ${creatorToPackIds.size} creator names...`);
  const steamIds = [...creatorToPackIds.keys()];
  const creatorNames = {};

  for (let i = 0; i < steamIds.length; i += 100) {
    const batch = steamIds.slice(i, i + 100);
    try {
      const url = new URL('https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/');
      url.searchParams.set('key', apiKey);
      url.searchParams.set('steamids', batch.join(','));
      const res = await fetch(url.toString());
      if (res.ok) {
        const data = await res.json();
        const players = data.response?.players || [];
        for (const player of players) {
          creatorNames[player.steamid] = player.personaname;
        }
      }
      await new Promise(r => setTimeout(r, 1500));
    } catch (e) {
      console.warn(`Failed to resolve creator names batch: ${e.message}`);
    }
  }

  return creatorNames;
}

async function fetchAllWorkshopItems() {
  const apiKey = process.env.STEAM_API_KEY;
  if (!apiKey) {
    console.error('Error: STEAM_API_KEY not set. Set it in .env or as an environment variable.');
    process.exit(1);
  }

  const forceFull = process.argv.includes('--full');

  // Load existing cache
  let cache = {};
  let lastFetch = 0;
  try {
    const raw = JSON.parse(fs.readFileSync(WORKSHOP_CACHE_FILE, 'utf-8'));
    lastFetch = raw._lastFetch || 0;
    for (const [k, v] of Object.entries(raw)) {
      if (k === '_lastFetch') continue;
      cache[k] = v;
    }
    console.log(`Loaded ${Object.keys(cache).length} existing entries from cache`);
  } catch {
    console.log('No existing cache found, starting fresh');
  }

  const now = Math.floor(Date.now() / 1000);
  const isIncremental = !forceFull && lastFetch > 0;

  if (isIncremental) {
    const daysSince = Math.floor((now - lastFetch) / 86400);
    console.log(`Incremental fetch — last fetch ${daysSince} day(s) ago`);
  } else {
    console.log('Full catalog fetch...');
  }

  let cursor = '*';
  let totalFetched = 0;
  let newEntries = 0;
  let updatedEntries = 0;
  const creatorToPackIds = new Map();

  while (cursor) {
    let url;
    if (isIncremental) {
      url = new URL('https://api.steampowered.com/IPublishedFileService/QueryFiles/v1/');
      url.searchParams.set('key', apiKey);
      const inputJson = {
        appid: STEAM_APP_ID,
        query_type: 1,
        cursor,
        numperpage: 100,
        return_details: true,
        date_range_updated: { timestamp_start: lastFetch, timestamp_end: now }
      };
      url.searchParams.set('input_json', JSON.stringify(inputJson));
    } else {
      url = new URL('https://api.steampowered.com/IPublishedFileService/QueryFiles/v1/');
      url.searchParams.set('key', apiKey);
      url.searchParams.set('appid', STEAM_APP_ID);
      url.searchParams.set('query_type', '1');
      url.searchParams.set('cursor', cursor);
      url.searchParams.set('numperpage', '100');
      url.searchParams.set('return_details', 'true');
    }

    const res = await fetch(url.toString());

    if (res.status === 429) {
      const retryAfter = res.headers.get('Retry-After');
      const waitMs = retryAfter ? parseInt(retryAfter) * 1000 : 120000;
      console.log(`Rate limited, waiting ${waitMs / 1000}s...`);
      await new Promise(r => setTimeout(r, waitMs));
      continue;
    }

    if (!res.ok) {
      console.error(`API returned HTTP ${res.status}, stopping`);
      break;
    }

    const data = await res.json();
    const response = data.response || {};
    const items = response.publishedfiledetails || [];
    cursor = response.next_cursor || '';

    for (const item of items) {
      const id = item.publishedfileid;
      const title = item.title;
      const creatorId = item.creator;
      if (id && title) {
        const existing = cache[id];
        const existingCreator = (existing && typeof existing === 'object') ? existing.creator : null;
        if (!existing) {
          newEntries++;
        } else if ((typeof existing === 'string' ? existing : existing.name) !== title) {
          updatedEntries++;
        }
        cache[id] = { name: title, creator: existingCreator };
        if (creatorId && !existingCreator) {
          if (!creatorToPackIds.has(creatorId)) creatorToPackIds.set(creatorId, new Set());
          creatorToPackIds.get(creatorId).add(id);
        }
      }
    }

    totalFetched += items.length;
    console.log(`Fetched ${totalFetched} items (${newEntries} new, ${updatedEntries} updated)`);

    if (!cursor || items.length === 0) break;

    // Polite delay between pages
    await new Promise(r => setTimeout(r, 1500));
  }

  // Resolve creator Steam IDs to display names
  const creatorNames = await resolveCreatorNames(apiKey, creatorToPackIds);
  let creatorsResolved = 0;
  for (const [steamId, packIds] of creatorToPackIds) {
    const name = creatorNames[steamId];
    if (name) {
      for (const packId of packIds) {
        if (cache[packId] && typeof cache[packId] === 'object') {
          cache[packId].creator = name;
          creatorsResolved++;
        }
      }
    }
  }
  console.log(`Resolved ${Object.keys(creatorNames).length} unique creator names (${creatorsResolved} entries updated)`);

  // Save to disk with timestamp
  cache._lastFetch = now;
  fs.writeFileSync(WORKSHOP_CACHE_FILE, JSON.stringify(cache, null, 2));
  console.log(`\nDone! Total: ${Object.keys(cache).length - 1} entries`);
  console.log(`  New: ${newEntries}`);
  console.log(`  Updated: ${updatedEntries}`);
  console.log(`Saved to ${WORKSHOP_CACHE_FILE}`);
}

fetchAllWorkshopItems().catch(e => {
  console.error('Fatal error:', e.message);
  process.exit(1);
});
