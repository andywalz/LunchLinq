# Lunch Linq — Alexa skill

Ask an Echo what's for school lunch. Data comes from the district's public
[LINQ Connect menu](https://linqconnect.com/public/menu/FEZ8UV?buildingId=625798a6-b6e6-ec11-8e22-dd79a2aded24).

The skill shows as **Lunch Linq**; you say it as "lunch link", because Alexa's speech recognition hears the made-up spelling "linq" as "link".

> "Alexa, open lunch link" → *"For lunch today, it's Deep Dish Cheese Pizza or Chicken Fajitas."*

| Say | Gets you |
|---|---|
| Alexa, open lunch link | Today's lunch entrees (or the next school day's, on weekends/holidays) |
| Alexa, ask lunch link what's for lunch tomorrow / on Monday | That day's entrees |
| Alexa, ask lunch link what's for breakfast | Breakfast entrees |
| Alexa, ask lunch link what's for lunch this week / next week | Mon–Fri entrees |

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
  its own, add an Alexa Routine**: weekdays at 7:00 AM → *Skills* → "open lunch link"
  (on the Echo Show). That also gives the kids the day's lunch at breakfast.

Setup steps are under **Deploy → Echo Show widget** below.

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
- optionally in **S3** (`S3_PERSISTENCE_BUCKET`), so it survives Lambda cold starts.
  See *Optional: persistent cache* below.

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

## Deploy (your own AWS account, one command)

The developer console only offers self-hosting for new skills (no Alexa-hosted option), so this uses
**"Provision your own"**. The [ASK CLI](https://developer.amazon.com/en-US/docs/alexa/smapi/quick-start-alexa-skills-kit-command-line-interface.html)
does the AWS work: [ask-resources.json](ask-resources.json) tells it to create the IAM
role and a Node.js 20 Lambda (8 s timeout) in your AWS account, upload `lambda/`, wire
the skill's endpoint, and upload `skill-package/` (interaction model, APL, widget).
Expected cost is $0: a few requests a day is far inside the Lambda free tier.

**One-time setup**

1. An AWS account. In IAM, create a user with access keys (for a family project,
   `AdministratorAccess` is simplest; the deployer needs IAM + Lambda rights).
2. Install and link the CLIs:
   ```bash
   npm install -g ask-cli
   ```
   ```bash
   ask configure
   ```
   This opens a browser to sign in to your **Amazon developer account** (use the same
   Amazon account as your Echo), then asks to link an **AWS profile**. Say yes and paste
   the IAM user's access key and secret. Pick region `us-east-1`.

**Deploy** (from the repo root, and again after any change):

```bash
ask deploy
```

The first run **creates the skill** in your developer console. If you already clicked
*Create Skill* in the console, either delete that empty skill, or reuse it by creating
`.ask/ask-states.json` before the first deploy:

```json
{ "askcliStatesVersion": "2020-03-31", "profiles": { "default": { "skillId": "amzn1.ask.skill.YOUR-ID" } } }
```

(The skill ID is under the skill's name in the console list, via *Copy Skill ID*.)

**Then, in the developer console → your skill:**

- **Test** tab → set testing to **Development** → type "open lunch link".
  Your Echo devices on that account can now use it too.

**Echo Show widget** (optional, after the skill works):

1. Console → **Build → Permissions** → **Alexa Skill Messaging**: copy the *Client Id*
   and *Client Secret* into `lambda/secrets.json` (copy
   [lambda/secrets.example.json](lambda/secrets.example.json); it's gitignored but is
   included in the Lambda upload).
2. `ask deploy` again.
3. On the Show: open the widget panel (or long-press the home screen) → **+** /
   *Widget Gallery* → *Lunch This Week*. Say "Alexa, open lunch link" once to fill it.

**Optional: persistent cache.** Without a bucket, the monthly cache lives in Lambda
memory and is rebuilt after cold starts (still only a handful of LINQ requests a
month). To keep it across cold starts, create an S3 bucket, give the Lambda's
`ask-lambda-…` role `s3:GetObject`/`s3:PutObject` on it, and add
`"S3_PERSISTENCE_BUCKET": "<bucket>"` to `environmentVariables` in ask-resources.json.

## Notes / limitations

- If the district changes menu plans at the start of a school year, nothing needs to
  change — plans are found by date, not by ID. If the *building* changes, update
  `LINQ_BUILDING_ID`.
- This uses an undocumented API. If LINQ changes it, `menu.js` is the only file to fix.
