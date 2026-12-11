'use strict';
/**
 * Offline tests: run the real skill handler against a saved LINQ API response.
 *   node test/test.js           -> uses test/fixture.json (dates 12/11/2026 Fri, 12/14/2026 Mon)
 *   node test/test.js --live    -> hits the live LINQ API for today / this week
 */
const assert = require('assert');
const path = require('path');
const lambdaDir = path.join(__dirname, '..', 'lambda');
const menu = require(path.join(lambdaDir, 'menu.js'));
const live = process.argv.includes('--live');

if (!live) {
  const fixture = require('./fixture.json');
  var fetchCalls = [];
  menu.fetchMenus = async (start, end) => (fetchCalls.push(`${start}..${end}`), fixture);
  menu.todayIso = () => '2026-12-11'; // pretend today is Friday Dec 11, 2026
}
const skill = require(path.join(lambdaDir, 'index.js'));

function envelope(request, { apl = true } = {}) {
  return {
    version: '1.0',
    session: { new: true, sessionId: 's', application: { applicationId: 'a' }, user: { userId: 'u' } },
    context: {
      System: {
        application: { applicationId: 'a' },
        user: { userId: 'u' },
        device: { deviceId: 'd', supportedInterfaces: apl ? { 'Alexa.Presentation.APL': { runtime: { maxVersion: '2023.3' } } } : {} },
      },
    },
    request: { requestId: 'r', timestamp: new Date().toISOString(), locale: 'en-US', ...request },
  };
}

function intent(name, slots = {}) {
  const s = {};
  for (const [k, v] of Object.entries(slots)) s[k] = { name: k, value: v };
  return { type: 'IntentRequest', intent: { name, confirmationStatus: 'NONE', slots: s } };
}

function invoke(req, opts) {
  return new Promise((resolve, reject) =>
    skill.handler(envelope(req, opts), {}, (err, res) => (err ? reject(err) : resolve(res.response))));
}

const speech = (r) => r.outputSpeech.ssml;

(async () => {
  const launch = await invoke({ type: 'LaunchRequest' });
  console.log('Launch:      ', speech(launch));

  if (live) {
    const week = await invoke(intent('GetWeekIntent'));
    console.log('Week:        ', speech(week));
    assert.doesNotMatch(speech(launch) + speech(week), /couldn't reach/, 'live API fetch failed');
    console.log('\nLive API OK.');
    return;
  }

  assert.match(speech(launch), /Deep Dish Cheese Pizza or Chicken Fajitas/);
  assert.doesNotMatch(speech(launch), /Drumstick/, 'allergen-free plan should not be spoken');
  assert.strictEqual(launch.directives[0].type, 'Alexa.Presentation.APL.RenderDocument');
  const ds = launch.directives[0].datasources.menu;
  assert.strictEqual(ds.sections[0].isMain, true);
  console.log('  screen sections:', ds.sections.map((s) => s.title).join(' | '));

  const noScreen = await invoke({ type: 'LaunchRequest' }, { apl: false });
  assert.ok(!noScreen.directives || !noScreen.directives.length, 'no APL on non-screen devices');

  // Saturday -> rolls forward to Monday
  const sat = await invoke(intent('GetMenuIntent', { meal: 'lunch', date: '2026-12-12' }));
  console.log('Saturday:    ', speech(sat));
  assert.match(speech(sat), /no school lunch tomorrow.*Monday.*Chicken Parmesan or Cheesy Mozzarella Bites/);

  // Breakfast, with & escaped for SSML
  const bk = await invoke(intent('GetMenuIntent', { meal: 'breakfast' }));
  console.log('Breakfast:   ', speech(bk));
  assert.match(speech(bk), /Egg, Cheese &amp; Turkey Sausage/);

  // Week via AMAZON.DATE week value and via GetWeekIntent
  const wk = await invoke(intent('GetMenuIntent', { meal: 'lunch', date: '2026-W50' }));
  console.log('Week (slot): ', speech(wk));
  assert.match(speech(wk), /this week.*Friday, Deep Dish Cheese Pizza or Chicken Fajitas/);
  const wk2 = await invoke(intent('GetWeekIntent'));
  assert.strictEqual(speech(wk2), speech(wk));
  const days = wk2.directives[0].datasources.week.days;
  assert.strictEqual(days.find((d) => d.isToday).day, 'FRI');

  const nextWk = await invoke(intent('GetMenuIntent', { date: '2026-W51' }));
  console.log('Next week:   ', speech(nextWk));

  assert.strictEqual(menu.isoWeekMonday(2026, 50), '2026-12-07');
  assert.strictEqual(menu.mondayOf('2026-12-11'), '2026-12-07');

  // Monthly cache: every request above was in December -> exactly one API call, for the whole month
  console.log('API calls:   ', fetchCalls.join(', '));
  assert.deepStrictEqual(fetchCalls, ['2026-12-01..2026-12-31']);
  // A range crossing into January fetches January once, December stays cached
  await menu.getRange({ startIso: '2026-12-28', endIso: '2027-01-01' });
  assert.deepStrictEqual(fetchCalls, ['2026-12-01..2026-12-31', '2027-01-01..2027-01-31']);

  // TTL expiry + stale fallback
  const cache = require(path.join(lambdaDir, 'cache.js'));
  let n = 0;
  const t0 = 1e12, ttl = 1000;
  assert.strictEqual(await cache.getOrFetch('k', ttl, async () => ++n, t0), 1);
  assert.strictEqual(await cache.getOrFetch('k', ttl, async () => ++n, t0 + 500), 1, 'fresh -> cached');
  assert.strictEqual(await cache.getOrFetch('k', ttl, async () => ++n, t0 + 2000), 2, 'expired -> refetch');
  const stale = await cache.getOrFetch('k', ttl, async () => { throw new Error('403'); }, t0 + 9000);
  assert.strictEqual(stale, 2, 'refresh failure -> serve stale');
  await assert.rejects(cache.getOrFetch('nope', ttl, async () => { throw new Error('403'); }));

  console.log('\nAll tests passed.');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
