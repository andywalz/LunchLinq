'use strict';

/**
 * Keeps the "Lunch This Week" Echo Show widget (skill-package/dataStorePackages/LunchWeek)
 * up to date by writing the week's entrees to the Alexa DataStore with the
 * Data Store REST API:
 *
 *   POST {apiEndpoint}/v1/datastore/commands
 *   { commands: [{ type: PUT_OBJECT, namespace: "lunchlinq", key: "week", content }],
 *     target: { type: "USER", id: <userId> } }
 *
 * Auth is an LWA client-credentials token (scope alexa::datastore) made from the skill's
 * "Alexa Skill Messaging" client id/secret (developer console → Build → Permissions).
 * Put them in LWA_CLIENT_ID / LWA_CLIENT_SECRET or lambda/secrets.json.
 */

const https = require('https');
const menu = require('./menu');

const NAMESPACE = 'lunchlinq';
const KEY = 'week';
const DEDUPE_MS = 30 * 60 * 1000;

function credentials() {
  let file = {};
  try {
    file = require('./secrets.json');
  } catch (e) {
    /* optional */
  }
  const id = process.env.LWA_CLIENT_ID || file.LWA_CLIENT_ID;
  const secret = process.env.LWA_CLIENT_SECRET || file.LWA_CLIENT_SECRET;
  return id && secret ? { id, secret } : null;
}

function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, timeout: 4000 }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let json = null;
        try {
          json = data ? JSON.parse(data) : null;
        } catch (e) {
          /* not JSON */
        }
        if (res.statusCode >= 300) {
          return reject(new Error(`HTTP ${res.statusCode} from ${url}: ${data.slice(0, 300)}`));
        }
        resolve(json);
      });
    });
    req.on('timeout', () => req.destroy(new Error(`Timed out: ${url}`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

let token = null; // { value, expiresAt }
async function accessToken(creds, now = Date.now()) {
  if (token && token.expiresAt - 60000 > now) return token.value;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: creds.id,
    client_secret: creds.secret,
    scope: 'alexa::datastore',
  }).toString();
  const res = await module.exports._request('https://api.amazon.com/auth/o2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    body,
  });
  token = { value: res.access_token, expiresAt: now + res.expires_in * 1000 };
  return token.value;
}

const SHORT_MONTH = (iso) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });

/** Monday of the week the widget should show: this week, or next week on Sat/Sun. */
function widgetMonday(today) {
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6 ? menu.mondayOf(menu.addDays(today, 2)) : menu.mondayOf(today);
}

/** DataStore object the widget document binds to as LW (d0..d4 = Mon..Fri). */
function buildContent(mondayIso, days, today) {
  const byIso = Object.fromEntries(days.map((d) => [d.iso, d]));
  const friday = menu.addDays(mondayIso, 4);
  const sameMonth = mondayIso.slice(5, 7) === friday.slice(5, 7);
  const content = {
    header: mondayIso === menu.mondayOf(today) ? 'Lunch This Week' : 'Lunch Next Week',
    range: `${SHORT_MONTH(mondayIso)} ${Number(mondayIso.slice(8))} – ${sameMonth ? '' : SHORT_MONTH(friday) + ' '}${Number(friday.slice(8))}`,
    updated: today,
  };
  for (let i = 0; i < 5; i++) {
    const iso = menu.addDays(mondayIso, i);
    const day = byIso[iso];
    const entrees = day ? day.entrees : [];
    content[`d${i}`] = {
      day: new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }).toUpperCase(),
      date: String(Number(iso.slice(8))),
      ymd: Number(iso.replace(/-/g, '')),
      food: entrees.length ? entrees.join(' · ') : 'No school lunch',
      noSchool: !entrees.length,
    };
  }
  return content;
}

let lastPushed = null; // JSON of last content pushed from this container, keyed by user

/**
 * Builds this week's content and writes it to the user's DataStore.
 * Never throws: widget problems must not break the voice answer.
 */
async function refresh(requestEnvelope, { force = false } = {}) {
  try {
    const creds = credentials();
    if (!creds) {
      console.info('Widget refresh skipped: no LWA_CLIENT_ID / LWA_CLIENT_SECRET configured');
      return 'skipped';
    }
    const system = requestEnvelope.context && requestEnvelope.context.System;
    const userId = system && system.user && system.user.userId;
    const apiEndpoint = (system && system.apiEndpoint) || 'https://api.amazonalexa.com';
    if (!userId) return 'skipped';

    const today = menu.todayIso();
    const monday = widgetMonday(today);
    const days = await menu.getRange({ startIso: monday, endIso: menu.addDays(monday, 4) });
    const content = buildContent(monday, days, today);

    const signature = `${userId}|${JSON.stringify(content)}`;
    // Skip identical pushes for a while, unless forced (widget just installed/updated/tapped:
    // the device's copy may have been cleared even though our last push looks the same).
    if (!force && lastPushed && signature === lastPushed.signature && Date.now() - lastPushed.at < DEDUPE_MS) {
      return 'unchanged';
    }

    const body = JSON.stringify({
      commands: [{ type: 'PUT_OBJECT', namespace: NAMESPACE, key: KEY, content }],
      target: { type: 'USER', id: userId },
    });
    await module.exports._request(`${apiEndpoint}/v1/datastore/commands`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await accessToken(creds)}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      body,
    });
    lastPushed = { signature, at: Date.now() };
    return 'pushed';
  } catch (err) {
    console.warn('Widget refresh failed', err.message);
    return 'failed';
  }
}

function _reset() {
  token = null;
  lastPushed = null;
}

module.exports = { refresh, buildContent, widgetMonday, NAMESPACE, KEY, _request: request, _reset };
