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
const widget = require(path.join(lambdaDir, 'widget.js'));
const pushes = [];
if (!live) {
  process.env.LWA_CLIENT_ID = 'test-client';
  process.env.LWA_CLIENT_SECRET = 'test-secret';
  widget._request = async (url, opts) => {
    if (url.includes('/auth/o2/token')) {
      assert.match(opts.body, /grant_type=client_credentials/);
      assert.match(opts.body, /scope=alexa%3A%3Adatastore/);
      return { access_token: 'tok', expires_in: 3600 };
    }
    assert.strictEqual(opts.headers.Authorization, 'Bearer tok');
    pushes.push({ url, body: JSON.parse(opts.body) });
    return { results: [] };
  };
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
        apiEndpoint: 'https://api.amazonalexa.com',
        device: { deviceId: 'd', supportedInterfaces: apl ? { 'Alexa.Presentation.APL': { runtime: { maxVersion: '2023.3' } } } : {} },
      },
    },
    request: { requestId: 'r', timestamp: new Date().toISOString(), locale: 'en-US', ...request },
  };
}

function rawRequest(type, extra = {}) {
  return { type, ...extra };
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
  assert.match(speech(wk), /this week.*Friday: Deep Dish Cheese Pizza or Chicken Fajitas/);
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

  // ---- Widget ----
  // Launch already pushed the week to the DataStore (once; later identical requests are skipped)
  assert.strictEqual(pushes.length, 1, 'one DataStore push for unchanged content');
  const push = pushes[0];
  assert.strictEqual(push.url, 'https://api.amazonalexa.com/v1/datastore/commands');
  assert.deepStrictEqual(push.body.target, { type: 'USER', id: 'u' });
  const cmd = push.body.commands[0];
  assert.deepStrictEqual([cmd.type, cmd.namespace, cmd.key], ['PUT_OBJECT', 'lunchlinq', 'week']);
  console.log('Widget data: ', JSON.stringify(cmd.content));
  assert.strictEqual(cmd.content.header, 'Lunch This Week');
  assert.strictEqual(cmd.content.range, 'Dec 7 – 11');
  assert.deepStrictEqual(cmd.content.d4, { day: 'FRI', date: '11', ymd: 20261211, food: 'Deep Dish Cheese Pizza · Chicken Fajitas', noSchool: false });
  assert.strictEqual(cmd.content.d0.noSchool, true); // fixture has no Monday Dec 7 data
  assert.ok(Buffer.byteLength(JSON.stringify(push.body)) < 16 * 1024, 'under 16 KB command limit');

  // Weekend -> next week, month-crossing range label
  assert.strictEqual(widget.widgetMonday('2026-12-12'), '2026-12-14');
  assert.strictEqual(widget.buildContent('2026-12-28', [], '2026-12-26').range, 'Dec 28 – Jan 1');
  assert.strictEqual(widget.buildContent('2026-12-28', [], '2026-12-26').header, 'Lunch Next Week');

  // Widget tap -> spoken week
  const tap = await invoke(rawRequest('Alexa.Presentation.APL.UserEvent', { arguments: ['openWeek'], source: {} }));
  assert.match(speech(tap), /Here's lunch for this week/);
  assert.strictEqual(pushes.length, 2, 'tap re-pushes even though content is unchanged');

  // Widget installed -> empty response, data pushed even though identical content was just pushed
  const installed = await invoke(rawRequest('Alexa.DataStore.PackageManager.UsagesInstalled', {
    payload: { packageId: 'LunchWeek', packageVersion: '1.0.0', usages: [{ location: 'FAVORITE' }] },
  }));
  assert.ok(!installed.outputSpeech);
  assert.strictEqual(pushes.length, 3, 'install triggers a push');
  const removed = await invoke(rawRequest('Alexa.DataStore.PackageManager.UsagesRemoved', { payload: { packageId: 'LunchWeek' } }));
  assert.ok(!removed.outputSpeech);
  assert.strictEqual(pushes.length, 3, 'removal does not push');

  // A failing DataStore push must not break the voice answer
  widget._reset();
  const realReq = widget._request;
  widget._request = async () => { throw new Error('HTTP 403 DATA_STORE_SUPPORT_REQUIRED'); };
  const stillWorks = await invoke({ type: 'LaunchRequest' });
  assert.match(speech(stillWorks), /Deep Dish Cheese Pizza/);
  widget._request = realReq;

  // No credentials -> skipped quietly (hide a real lambda/secrets.json if one exists locally)
  delete process.env.LWA_CLIENT_ID;
  try {
    const secretsPath = require.resolve(path.join(lambdaDir, 'secrets.json'));
    require.cache[secretsPath] = { id: secretsPath, filename: secretsPath, loaded: true, exports: {} };
  } catch (e) {
    /* no local secrets file */
  }
  assert.strictEqual(await widget.refresh(envelope({ type: 'LaunchRequest' })), 'skipped');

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
