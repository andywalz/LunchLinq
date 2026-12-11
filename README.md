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

Config via environment variables (defaults are for this school):
`LINQ_BUILDING_ID`, `LINQ_DISTRICT_ID`, `SCHOOL_TIME_ZONE` (default `America/Chicago`),
`SKIP_PLAN_PATTERN`.

## Layout

```
lambda/            skill code (Node.js, ask-sdk-core)
  index.js         intent handlers, speech, APL directives
  menu.js          LINQ API client + parser
  apl/menu.json    Echo Show screen: one day
  apl/week.json    Echo Show screen: Mon–Fri
skill-package/     skill manifest + interaction model (ASK CLI format)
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
   add `menu.js`, create an `apl/` folder with `menu.json` and `week.json`. **Deploy**.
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
