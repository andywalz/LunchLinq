'use strict';

/**
 * Fetches and parses school menus from LINQ Connect's public (unauthenticated)
 * JSON API — the same one https://linqconnect.com/public/menu/<ID> calls.
 *
 *   GET https://api.linqconnect.com/api/FamilyMenu
 *       ?buildingId=<uuid>&districtId=<uuid>&startDate=M-D-YYYY&endDate=M-D-YYYY
 *
 * Response shape (trimmed):
 *   FamilyMenuSessions[]            -> ServingSession: "Breakfast" | "Lunch" | "Dinner"
 *     MenuPlans[]                   -> MenuPlanName: "Lunch 26/27 Roseville Elementary"
 *       Days[]                      -> Date: "12/11/2026" (school days only)
 *         MenuMeals[]
 *           RecipeCategories[]      -> CategoryName: "Main Entree", "Fruit", ...
 *             Recipes[]             -> RecipeName
 */

const https = require('https');
const cache = require('./cache');

const CONFIG = {
  buildingId: process.env.LINQ_BUILDING_ID || '625798a6-b6e6-ec11-8e22-dd79a2aded24',
  districtId: process.env.LINQ_DISTRICT_ID || 'c400a34a-dee1-ec11-b0eb-dba40cc280ea',
  timeZone: process.env.SCHOOL_TIME_ZONE || 'America/Chicago',
  // Menu plans whose name matches this are skipped when speaking entrees
  // (e.g. the "Top 9 Allergen Free" alternate menu). They still show on screen.
  skipPlanPattern: new RegExp(process.env.SKIP_PLAN_PATTERN || 'allergen', 'i'),
};

const MAIN_ENTREE = /main entr[eé]e/i;

// LINQ's bot protection rejects (HTTP 403) requests that don't look like a browser,
// including an honest skill User-Agent. Requests are cached per month (see cache.js),
// so this runs only a few times a month.
const USER_AGENT =
  process.env.LINQ_USER_AGENT ||
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, timeout: 6000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return reject(new Error(`LINQ API returned HTTP ${res.statusCode}`));
        }
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error('LINQ API returned non-JSON response'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('LINQ API timed out')));
    req.on('error', reject);
  });
}

/** Today's date (YYYY-MM-DD) in the school's time zone, not the server's (UTC). */
function todayIso(timeZone = CONFIG.timeZone) {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date());
}

function addDays(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** "2026-12-11" -> "12-11-2026" (API query format) */
function toApiDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${m}-${d}-${y}`;
}

/** "12/11/2026" -> "2026-12-11" (API response format) */
function fromApiDate(s) {
  const [m, d, y] = s.split('/').map(Number);
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

async function fetchMenus(startIso, endIso, cfg = CONFIG) {
  const url =
    'https://api.linqconnect.com/api/FamilyMenu' +
    `?buildingId=${encodeURIComponent(cfg.buildingId)}` +
    `&districtId=${encodeURIComponent(cfg.districtId)}` +
    `&startDate=${toApiDate(startIso)}&endDate=${toApiDate(endIso)}`;
  return getJson(url);
}

/**
 * Flattens the API response into:
 *   { "2026-12-11": { Lunch: [ { plan, categories: [ {name, color, items[]} ] } ], Breakfast: [...] } }
 */
function indexByDate(data) {
  const out = {};
  for (const session of data.FamilyMenuSessions || []) {
    const sessionName = session.ServingSession;
    for (const plan of session.MenuPlans || []) {
      for (const day of plan.Days || []) {
        const iso = fromApiDate(day.Date);
        const categories = [];
        for (const meal of day.MenuMeals || []) {
          for (const cat of meal.RecipeCategories || []) {
            const items = (cat.Recipes || []).map((r) => (r.RecipeName || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
            if (items.length) categories.push({ name: cat.CategoryName, color: cat.Color, items });
          }
        }
        if (!categories.length) continue;
        out[iso] = out[iso] || {};
        out[iso][sessionName] = out[iso][sessionName] || [];
        out[iso][sessionName].push({ plan: plan.MenuPlanName, categories });
      }
    }
  }
  return out;
}

/** Main entree names for a meal on a day, from the primary (non-skipped) plans. */
function mainEntrees(plans, cfg = CONFIG) {
  const names = [];
  for (const p of plans || []) {
    if (cfg.skipPlanPattern.test(p.plan)) continue;
    for (const c of p.categories) {
      if (MAIN_ENTREE.test(c.name)) names.push(...c.items);
    }
  }
  return [...new Set(names)];
}

/**
 * Looks up a meal for a date. If `lookAhead` is set and there is no menu that
 * day (weekend, holiday), returns the next day that has one instead.
 *   -> { iso, requestedIso, plans, entrees, rolledForward } | null
 */
/** "2026-12-11" -> ["2026-12-01", "2026-12-31"] */
function monthBounds(iso) {
  const [y, m] = iso.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return [`${y}-${mm}-01`, `${y}-${mm}-${String(last).padStart(2, '0')}`];
}

/**
 * Menus indexed by date for [startIso, endIso], fetched one whole month at a time
 * and cached per month (CACHE_TTL_HOURS, default 30 days).
 */
async function getMenuIndex(startIso, endIso, cfg = CONFIG) {
  const ttlMs = Number(process.env.CACHE_TTL_HOURS || 24 * 30) * 3600 * 1000;
  const months = [];
  for (let d = startIso; d <= endIso; d = addDays(monthBounds(d)[1], 1)) months.push(monthBounds(d));
  const parts = await Promise.all(
    months.map(([first, last]) =>
      cache.getOrFetch(`${cfg.buildingId}/${first.slice(0, 7)}.json`, ttlMs, async () =>
        indexByDate(await module.exports.fetchMenus(first, last, cfg)))),
  );
  return Object.assign({}, ...parts);
}

async function getMeal({ iso, meal = 'Lunch', lookAhead = 0, cfg = CONFIG }) {
  const byDate = await getMenuIndex(iso, addDays(iso, lookAhead), cfg);
  for (let i = 0; i <= lookAhead; i++) {
    const d = addDays(iso, i);
    const plans = byDate[d] && byDate[d][meal];
    if (plans && plans.length) {
      return { iso: d, requestedIso: iso, plans, entrees: mainEntrees(plans, cfg), rolledForward: i > 0 };
    }
  }
  return null;
}

/**
 * Main entrees for each school day in [startIso, endIso].
 *   -> [ { iso, entrees: [...] } ]   (days without a menu are omitted)
 */
async function getRange({ startIso, endIso, meal = 'Lunch', cfg = CONFIG }) {
  const byDate = await getMenuIndex(startIso, endIso, cfg);
  const days = [];
  for (let d = startIso; d <= endIso; d = addDays(d, 1)) {
    const plans = byDate[d] && byDate[d][meal];
    if (plans && plans.length) days.push({ iso: d, entrees: mainEntrees(plans, cfg) });
  }
  return days;
}

/** Monday of the ISO week, e.g. isoWeekMonday(2026, 50) -> "2026-12-07" */
function isoWeekMonday(year, week) {
  const jan4 = new Date(Date.UTC(year, 0, 4, 12));
  const dow = jan4.getUTCDay() || 7;
  jan4.setUTCDate(jan4.getUTCDate() - (dow - 1) + (week - 1) * 7);
  return jan4.toISOString().slice(0, 10);
}

/** Monday of the week containing iso. */
function mondayOf(iso) {
  const dow = new Date(`${iso}T12:00:00Z`).getUTCDay() || 7;
  return addDays(iso, 1 - dow);
}

module.exports = {
  CONFIG,
  monthBounds,
  getMenuIndex,
  getRange,
  isoWeekMonday,
  mondayOf,
  todayIso,
  addDays,
  toApiDate,
  fromApiDate,
  fetchMenus,
  indexByDate,
  mainEntrees,
  getMeal,
};
