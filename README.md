# School Lunch — Alexa skill

Ask an Echo what's for school lunch. Data comes from the district's public
[LINQ Connect menu](https://linqconnect.com/public/menu/FEZ8UV?buildingId=625798a6-b6e6-ec11-8e22-dd79a2aded24).

> "Alexa, open school lunch" → *"For lunch today, it's Deep Dish Cheese Pizza or Chicken Fajitas."*

| Say | Gets you |
|---|---|
| Alexa, open school lunch | Today's lunch entrees (or the next school day's, on weekends/holidays) |
| Alexa, ask school lunch what's for lunch tomorrow / on Monday | That day's entrees |
| Alexa, ask school lunch what's for breakfast | Breakfast entrees |
| Alexa, ask school lunch what's for lunch this week / next week | Mon–Fri entrees |

On an **Echo Show** it also shows a screen: the full day's menu (entrees big, then
grain/fruit/veg/milk/etc. and the allergen-free alternate), or a Mon–Fri grid for the
week with today highlighted.

## Echo Show widget: "Lunch This Week"

<img src="assets/widget-preview.png" width="200" align="right" alt="Widget preview">

A home-screen widget showing Monday–Friday main entrees, with today highlighted. It
switches to next week on Saturday. Tapping it opens the skill and reads the week aloud.

How it works:

- The widget is an APL package in
  [skill-package/dataStorePackages/LunchWeek](skill-package/dataStorePackages/LunchWeek).
  It has no code of its own; it shows whatever is in the Alexa **DataStore** under
  `lunchlinq / week`.
- The skill writes that data ([lambda/widget.js](lambda/widget.js)) using the Data Store
  REST API. It writes when the widget is installed, every time anyone uses the skill,
  and when the widget is tapped. Unchanged data isn't re-sent, and a failed write never
  affects the spoken answer.
- The today highlight is worked out on the device, so it moves day to day without a
  new push. The week itself only changes when the skill runs. **To keep it fresh on
  its own, add an Alexa Routine**: weekdays at 7:00 AM → *Skills* → "open school lunch"
  (on the Echo Show). That also gives the kids the day's lunch at breakfast.

### Widget setup (after the skill itself is working)

1. **Credentials:** developer console → your skill → **Build → Permissions** → scroll
   to **Alexa Skill Messaging** and copy the *Client Id* and *Client Secret*. Put them
   in `lambda/secrets.json` (copy [lambda/secrets.example.json](lambda/secrets.example.json)).
   That file is gitignored here. In the Alexa-hosted Code tab, create it next to `index.js`.
2. **Interfaces:** **Build → Interfaces** → turn on **Data Store Packages**, then
   **Save** and **Build**.
3. **Upload the widget package.** The console Code tab can't upload `dataStorePackages`,
   so use the ASK CLI from an Alexa-hosted project (`ask init --hosted-skill-id <id>`),
   copy this repo's `skill-package/` and `lambda/` over it, then `ask deploy`.
4. **Install it on the Show:** swipe to the widget panel (or long-press the home
   screen) → **+** / *Widget Gallery* → *Lunch This Week*. Then say "Alexa, open school
   lunch" once to fill it.

## How the data is fetched

No scraping needed — the LINQ page is an Angular app that calls a public,
unauthenticated JSON API:

```
GET https://api.linqconnect.com/api/FamilyMenu
    ?buildingId=625798a6-b6e6-ec11-8e22-dd79a2aded24
    &districtId=c400a34a-dee1-ec11-b0eb-dba40cc280ea
    &startDate=12-11-2026&endDate=12-11-2026
```

(`districtId` comes from `GET /api/FamilyMenuIdentifier?identifier=FEZ8UV`.)
Only days with a menu are returned, so weekends and holidays are just missing.
Parsing lives in [lambda/menu.js](lambda/menu.js). Main entrees are read from every
lunch plan except ones matching `/allergen/i` (the "Top 9 Allergen Free" menu), which
still shows on screen.

### Bot protection and caching

LINQ's API sits behind bot protection that returns **403** to anything that doesn't
look like a browser (including an honest `LunchLinq-Alexa-Skill/1.0` User-Agent), so
[lambda/menu.js](lambda/menu.js) sends a browser User-Agent. This could stop working
if LINQ tightens their rules. If it does, the skill keeps answering from its cache
(see below) and you'll see `LINQ API returned HTTP 403` in the CloudWatch logs.

To keep requests to a minimum, menus are fetched **a whole month at a time** and
cached per month ([lambda/cache.js](lambda/cache.js)):

- in memory, for as long as the Lambda container stays warm
- in **S3**, so the cache survives cold starts. Alexa-hosted skills come with a bucket
  (`S3_PERSISTENCE_BUCKET`) that the code picks up automatically, with no setup needed.

Each month is re-fetched after `CACHE_TTL_HOURS` (default 720 = 30 days). In practice
that's about one request per month, or two when a "this week" or look-ahead crosses into
the next month. If a refresh fails, the old copy is served. The tradeoff: if the
district swaps an entree mid-month, the skill won't notice until the next refresh. Set
`CACHE_TTL_HOURS=168` for weekly refreshes if that becomes a problem.

### Config

Environment variables (defaults are for this school):
`LINQ_BUILDING_ID`, `LINQ_DISTRICT_ID`, `SCHOOL_TIME_ZONE` (default `America/Chicago`),
`SKIP_PLAN_PATTERN`, `CACHE_TTL_HOURS`, `LINQ_USER_AGENT`, `LWA_CLIENT_ID` /
`LWA_CLIENT_SECRET` (widget; or `lambda/secrets.json`).

## Layout

```
lambda/            skill code (Node.js, ask-sdk-core)
  index.js         intent handlers, speech, APL directives
  menu.js          LINQ API client + parser
  cache.js         monthly cache (memory + S3)
  widget.js        pushes the week to the widget via the Data Store REST API
  apl/menu.json    Echo Show screen: one day
  apl/week.json    Echo Show screen: Mon–Fri
skill-package/     skill manifest + interaction model (ASK CLI format)
  dataStorePackages/LunchWeek/   the Echo Show widget (APL package)
assets/            widget icon + preview images (served from GitHub raw URLs)
test/              offline tests against a saved API response
```

## Test locally

```bash
cd lambda && npm install && cd ..
node test/test.js          # offline, uses test/fixture.json
node test/test.js --live   # hits the real LINQ API
```

## Deploy (Alexa-hosted, free, ~10 minutes)

You need a free Amazon developer account **on the same Amazon account as your Echo** —
then the skill works on your devices in "development" mode without ever being published.

1. Go to <https://developer.amazon.com/alexa/console/ask> → **Create Skill**.
   Name: *School Lunch*, locale English (US), type **Other → Custom**, hosting
   **Alexa-hosted (Node.js)**, template **Start from Scratch**.
2. **Build → Interaction Model → JSON Editor**: paste
   `skill-package/interactionModels/custom/en-US.json`, **Save**, **Build skill**.
3. **Build → Interfaces**: turn on **Alexa Presentation Language** (check Echo Show
   device types), **Save**.
4. **Code** tab: replace `index.js` and `package.json` with the ones in `lambda/`,
   add `menu.js` and `cache.js`, create an `apl/` folder with `menu.json` and `week.json`. **Deploy**.
5. **Test** tab: set testing to **Development**, then type "open school lunch".
   Your Echo devices on that account can now use it too.

Alternatively, with the [ASK CLI](https://developer.amazon.com/docs/smapi/quick-start-alexa-skills-kit-command-line-interface.html):
`ask new` (Alexa-hosted, Node.js), copy `lambda/` and `skill-package/` over the
generated ones, then `git push` inside that project to deploy.

## Notes / limitations

- If the district changes menu plans at the start of a school year, nothing needs to
  change — plans are found by date, not by ID. If the *building* changes, update
  `LINQ_BUILDING_ID`.
- This uses an undocumented API. If LINQ changes it, `menu.js` is the only file to fix.
