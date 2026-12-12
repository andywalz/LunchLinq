'use strict';

const Alexa = require('ask-sdk-core');
const menu = require('./menu');
const widget = require('./widget');
const menuDocument = require('./apl/menu.json');
const weekDocument = require('./apl/week.json');

const SKILL_NAME = 'Lunch Linq';
const LOOK_AHEAD_DAYS = 10; // covers weekends + a typical holiday break

// ---------- speech helpers ----------

function escapeSsml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function joinOr(items) {
  const list = items.map(escapeSsml);
  if (list.length <= 1) return list.join('');
  if (list.length === 2) return `${list[0]} or ${list[1]}`;
  return `${list.slice(0, -1).join(', ')}, or ${list[list.length - 1]}`;
}

function weekdayName(iso) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
}

function longDate(iso) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC',
  });
}

/** "today" / "tomorrow" / "on Monday" / "on Monday, December 21" */
function dayPhrase(iso, today) {
  if (iso === today) return 'today';
  if (iso === menu.addDays(today, 1)) return 'tomorrow';
  const diff = (Date.parse(iso) - Date.parse(today)) / 86400000;
  if (diff > 0 && diff < 7) return `on ${weekdayName(iso)}`;
  return `on ${longDate(iso)}`;
}

// ---------- slot parsing ----------

/**
 * AMAZON.DATE can be "2026-12-14", "2026-W50", "2026-W50-WE", "2026-12", etc.
 * We only care about specific days; anything else falls back to today.
 */
function resolveDate(handlerInput, today) {
  const value = Alexa.getSlotValue(handlerInput.requestEnvelope, 'date');
  if (value && /^\d{4}-\d{2}-\d{2}$/.test(value)) return { iso: value };
  // "this week" -> 2026-W50, "next week" -> 2026-W51 (weekend variants -> the following school week)
  const wk = value && value.match(/^(\d{4})-W(\d{1,2})(-WE)?$/);
  if (wk) {
    let monday = menu.isoWeekMonday(Number(wk[1]), Number(wk[2]));
    if (wk[3]) monday = menu.addDays(monday, 7);
    return { iso: monday, week: true };
  }
  return { iso: today };
}

function resolveMeal(handlerInput) {
  const slot = Alexa.getSlot(handlerInput.requestEnvelope, 'meal');
  const resolved =
    slot && slot.resolutions && slot.resolutions.resolutionsPerAuthority &&
    slot.resolutions.resolutionsPerAuthority[0] &&
    slot.resolutions.resolutionsPerAuthority[0].values &&
    slot.resolutions.resolutionsPerAuthority[0].values[0].value.name;
  const raw = (resolved || (slot && slot.value) || '').toLowerCase();
  return raw.startsWith('break') ? 'Breakfast' : 'Lunch';
}

// ---------- screen (Echo Show) ----------

function supportsApl(handlerInput) {
  const ifaces = Alexa.getSupportedInterfaces(handlerInput.requestEnvelope);
  return Boolean(ifaces && ifaces['Alexa.Presentation.APL']);
}

function addMenuScreen(handlerInput, result, meal, today) {
  if (!supportsApl(handlerInput)) return;
  // Primary plan(s) first, then alternates (e.g. allergen-free) labelled by plan name.
  const sections = [];
  for (const p of result.plans) {
    const alternate = menu.CONFIG.skipPlanPattern.test(p.plan);
    for (const c of p.categories) {
      sections.push({
        title: alternate ? `${c.name} · ${p.plan.replace(/\s*\d{2}\/\d{2}\s*$/, '')}` : c.name,
        color: c.color || '#5f5b5b',
        isMain: !alternate && /main entr[eé]e/i.test(c.name),
        items: c.items.join('\n'),
      });
    }
  }
  sections.sort((a, b) => Number(b.isMain) - Number(a.isMain));

  const when = dayPhrase(result.iso, today);
  handlerInput.responseBuilder.addDirective({
    type: 'Alexa.Presentation.APL.RenderDocument',
    token: 'menuToken',
    document: menuDocument,
    datasources: {
      menu: {
        header: `${meal} ${when === 'today' ? 'Today' : when === 'tomorrow' ? 'Tomorrow' : ''}`.trim(),
        subheader: longDate(result.iso),
        entrees: result.entrees.join('  ·  '),
        sections,
      },
    },
  });
}

// ---------- core ----------

/** Reads (and shows) main entrees for Mon–Fri of the week starting at mondayIso. */
async function answerWeek(handlerInput, { meal = 'Lunch', mondayIso }) {
  const today = menu.todayIso();
  const rb = handlerInput.responseBuilder;
  const mealWord = meal.toLowerCase();
  let days;
  try {
    days = await menu.getRange({ startIso: mondayIso, endIso: menu.addDays(mondayIso, 4), meal });
  } catch (err) {
    console.error('Menu fetch failed', err);
    return rb.speak("Sorry, I couldn't reach the school menu right now. Try again in a minute.").getResponse();
  }
  const label = mondayIso === menu.mondayOf(today) ? 'this week' : `the week of ${longDate(mondayIso)}`;
  if (!days.length) return rb.speak(`I don't see any school ${mealWord} ${label}.`).getResponse();

  const parts = days.map((d) => `${weekdayName(d.iso)}: ${d.entrees.length ? joinOr(d.entrees) : 'no main entree listed'}.`);
  const speech = `Here's ${mealWord} for ${label}. <break time="300ms"/>${parts.join(' <break time="300ms"/>')}`;

  if (supportsApl(handlerInput)) {
    rb.addDirective({
      type: 'Alexa.Presentation.APL.RenderDocument',
      token: 'weekToken',
      document: weekDocument,
      datasources: {
        week: {
          header: `${meal} ${label === 'this week' ? 'This Week' : ''}`.trim(),
          subheader: `Week of ${longDate(mondayIso).replace(/^\w+, /, '')}`,
          days: days.map((d) => ({
            day: weekdayName(d.iso).slice(0, 3).toUpperCase(),
            date: String(Number(d.iso.slice(8))),
            isToday: d.iso === today,
            entrees: d.entrees.join('\n\n'),
          })),
        },
      },
    });
  }
  return rb
    .speak(speech)
    .withSimpleCard(`${SKILL_NAME} – ${label}`, days.map((d) => `${weekdayName(d.iso)}: ${d.entrees.length ? d.entrees.join(', ') : 'no main entree listed'}`).join('\n'))
    .getResponse();
}

async function answerMenu(handlerInput, { meal = 'Lunch', iso }) {
  const today = menu.todayIso();
  const rb = handlerInput.responseBuilder;
  let result;
  try {
    result = await menu.getMeal({ iso, meal, lookAhead: LOOK_AHEAD_DAYS });
  } catch (err) {
    console.error('Menu fetch failed', err);
    return rb.speak("Sorry, I couldn't reach the school menu right now. Try again in a minute.").getResponse();
  }

  const mealWord = meal.toLowerCase();
  if (!result) {
    return rb
      .speak(`I couldn't find a ${mealWord} menu ${dayPhrase(iso, today)} or for the next couple of weeks.`)
      .getResponse();
  }

  const when = dayPhrase(result.iso, today);
  const entrees = result.entrees.length ? joinOr(result.entrees) : null;
  let speech;
  if (result.rolledForward) {
    const asked = dayPhrase(iso, today);
    speech = `There's no school ${mealWord} ${asked}. `;
    speech += entrees
      ? `The next ${mealWord} is ${when}, and it's ${entrees}.`
      : `The next ${mealWord} is ${when}.`;
  } else {
    speech = entrees
      ? `For ${mealWord} ${when}, it's ${entrees}.`
      : `There's a ${mealWord} menu ${when}, but no main entree is listed.`;
  }

  addMenuScreen(handlerInput, result, meal, today);
  return rb.speak(speech).withSimpleCard(`${SKILL_NAME} – ${longDate(result.iso)}`, result.entrees.join('\n')).getResponse();
}

// ---------- handlers ----------

const LaunchRequestHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope) === 'LaunchRequest',
  handle: (h) => answerMenu(h, { meal: 'Lunch', iso: menu.todayIso() }),
};

const GetMenuIntentHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest' &&
    Alexa.getIntentName(h.requestEnvelope) === 'GetMenuIntent',
  handle: (h) => {
    const { iso, week } = resolveDate(h, menu.todayIso());
    const meal = resolveMeal(h);
    return week ? answerWeek(h, { meal, mondayIso: iso }) : answerMenu(h, { meal, iso });
  },
};

const GetWeekIntentHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest' &&
    Alexa.getIntentName(h.requestEnvelope) === 'GetWeekIntent',
  // On Sat/Sun "this week" means the upcoming school week.
  handle: (h) => answerWeek(h, { meal: resolveMeal(h), mondayIso: widget.widgetMonday(menu.todayIso()) }),
};

// ---------- Echo Show widget (skill-package/dataStorePackages/LunchWeek) ----------

/** Tapping the widget opens the skill with this week's menu. */
const WidgetTapHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === 'Alexa.Presentation.APL.UserEvent' &&
    (h.requestEnvelope.request.arguments || [])[0] === 'openWeek',
  handle: (h) => answerWeek(h, { meal: 'Lunch', mondayIso: widget.widgetMonday(menu.todayIso()) }),
};

/**
 * Widget lifecycle (UsagesInstalled / UsagesRemoved / UpdateRequest / InstallationError)
 * and DataStore delivery errors. The data push itself happens in the interceptors below.
 */
const DataStoreRequestHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope).startsWith('Alexa.DataStore'),
  handle: (h) => {
    const r = h.requestEnvelope.request;
    if (/Error/.test(r.type)) console.warn('DataStore error', JSON.stringify(r));
    else console.info('Widget lifecycle', r.type, r.packageId || (r.payload && r.payload.packageId));
    return h.responseBuilder.getResponse();
  },
};

const REFRESH_ON = new Set([
  'LaunchRequest',
  'IntentRequest',
  'Alexa.Presentation.APL.UserEvent',
  'Alexa.DataStore.PackageManager.UsagesInstalled',
  'Alexa.DataStore.PackageManager.UpdateRequest',
]);

/** Starts the widget refresh in parallel with handling the request... */
const StartWidgetRefresh = {
  process(h) {
    if (REFRESH_ON.has(Alexa.getRequestType(h.requestEnvelope))) {
      const type = Alexa.getRequestType(h.requestEnvelope);
      const force = type.startsWith('Alexa.DataStore') || type === 'Alexa.Presentation.APL.UserEvent';
      h.attributesManager.getRequestAttributes().widgetRefresh = widget.refresh(h.requestEnvelope, { force });
    }
  },
};

/** ...and waits for it before responding (Lambda freezes once the response is returned). */
const FinishWidgetRefresh = {
  async process(h) {
    const pending = h.attributesManager.getRequestAttributes().widgetRefresh;
    if (pending) console.info('Widget refresh:', await pending);
  },
};

const HelpIntentHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest' &&
    Alexa.getIntentName(h.requestEnvelope) === 'AMAZON.HelpIntent',
  handle: (h) =>
    h.responseBuilder
      .speak("You can ask what's for lunch today, what's for lunch tomorrow, what's for lunch this week, or what's for breakfast on Monday. What would you like?")
      .reprompt("Try asking, what's for lunch tomorrow?")
      .getResponse(),
};

const CancelAndStopIntentHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest' &&
    ['AMAZON.CancelIntent', 'AMAZON.StopIntent'].includes(Alexa.getIntentName(h.requestEnvelope)),
  handle: (h) => h.responseBuilder.speak('Enjoy your lunch!').getResponse(),
};

const FallbackIntentHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest' &&
    Alexa.getIntentName(h.requestEnvelope) === 'AMAZON.FallbackIntent',
  handle: (h) =>
    h.responseBuilder
      .speak("Sorry, I only know the school menu. Try asking, what's for lunch today?")
      .reprompt("What's for lunch today?")
      .getResponse(),
};

const SessionEndedRequestHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope) === 'SessionEndedRequest',
  handle: (h) => h.responseBuilder.getResponse(),
};

const ErrorHandler = {
  canHandle: () => true,
  handle: (h, error) => {
    console.error('Unhandled error', error);
    return h.responseBuilder.speak('Sorry, something went wrong. Please try again.').getResponse();
  },
};

exports.handler = Alexa.SkillBuilders.custom()
  .addRequestHandlers(
    LaunchRequestHandler,
    GetMenuIntentHandler,
    GetWeekIntentHandler,
    WidgetTapHandler,
    DataStoreRequestHandler,
    HelpIntentHandler,
    CancelAndStopIntentHandler,
    FallbackIntentHandler,
    SessionEndedRequestHandler,
  )
  .addRequestInterceptors(StartWidgetRefresh)
  .addResponseInterceptors(FinishWidgetRefresh)
  .addErrorHandlers(ErrorHandler)
  .withCustomUserAgent('lunchlinq/1.0')
  .lambda();

// exported for local tests
exports._internal = { answerMenu, answerWeek, resolveDate, joinOr, dayPhrase, escapeSsml };
