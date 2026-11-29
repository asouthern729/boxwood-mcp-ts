---
name: "employee-benefit-guide"
description: "Build a client-ready Employee Benefits Guide and 2-page employee overview in Boxwood branding from uploaded carrier quote PDFs, plan summaries, rate sheets, or a prior-year guide. Use for open enrollment guides, benefits booklets, or benefits-at-a-glance summaries."
---

# Employee Benefit Guide Builder

Produces two Word documents (plus PDFs for review) from **one config file**. The usual input is a set of
**carrier quote / proposal PDFs** (medical, dental, vision, life, disability, voluntary), sometimes with a
prior-year guide or draft. Every build should look like the MT&L 2027 reference build described under
"House standard" below.


1. **Full Employee Benefits Guide** — cover, welcome and checklist, contents, eligibility and
   enrollment, benefits at a glance, one section per offered benefit, cost tables (no chart),
   important contacts, required notices, notes page. Typically 25–40 pages.
2. **2-page Employee Overview** — key dates, how to enroll, medical plan comparison, what the
   employee pays, HSA basics, and one table of every other benefit with major coverage limits and cost.

The config file is the single source of truth. Claude reads the uploads and fills in the config; the
scripts do all layout. Nothing is typed into the document by hand.

## Files in this skill

| Path | Purpose |
|---|---|
| `templates/example-dodd.config.json` | A complete, worked example (Dodd Electric 2026–2027). **Start here.** |
| `templates/blank.config.json` | Skeleton with TODO placeholders and one example row per list |
| `scripts/build_guide.js` | Builds both documents from a config |
| `scripts/validate_config.js` | Pre-build checks (missing fields, typos, rate anomalies, bad tokens) |
| `scripts/check_output.py` | Renders to PDF/images, confirms the overview is exactly 2 pages |
| `scripts/prep_logo.py` | Makes a logo on a solid black/white background transparent |
| `scripts/lib.js`, `blocks.js`, `sections.js`, `overview.js`, `notices_render.js` | Design system and section modules (edit these to change the template) |
| `references/notices-library.json` | Standard notices with `{{tokens}}` for employer details |
| `references/data-schema.md` | Every config field and block type. Read before writing a config |
| `references/extraction-guide.md` | How to pull each benefit out of carrier documents; known pitfalls |
| `references/qa-checklist.md` | Final review before anything goes to a client |

## Workflow

### 1. Intake
- List the uploads (`/mnt/user-data/uploads`). Read each with the file-reading or pdf-reading skill.
  For **quote PDFs**: identify the carrier, the line, and the plan option(s) being offered (quotes often
  show several alternates — use only the option(s) the employer selected; ask if that is not clear).
  Take benefits from the benefit summary pages and rates from the rate page. Note whether rates are
  monthly, per pay period, or weekly; never convert unless the user confirms the pay frequency.
  Quotes rarely contain employer contribution strategy, eligibility, waiting period, enrollment
  dates/system, or HR contact — ask for these in the one consolidated question.
  Identify which benefits each document covers. A prior-year guide counts as a source but is **not**
  authoritative for numbers — carrier documents and rate sheets win. Say so if they conflict.
- Confirm or ask for anything the uploads do not contain. Needed for every guide:
  employer legal name and short name; logo; plan year dates; open enrollment dates and effective date;
  enrollment system name/URL/company ID; who employees call at the employer and at the agency;
  who pays for each line (employer vs employee); weekly vs monthly vs per-paycheck contribution basis.
  Needed only if notices are included: plan administrator name/title/phone/address, EIN, benefits
  contact, and whether the Medicare Part D drug coverage is creditable.
- Ask at most a few consolidated questions; fill everything else from the documents.

### 2. Build the config
1. Copy `templates/example-dodd.config.json` (or `blank.config.json`) to a working file.
2. Replace content section by section. See `references/data-schema.md` for fields and
   `references/extraction-guide.md` for where each fact lives in carrier documents.
3. **Include/exclude:** set `"enabled": false` on any section the employer does not offer, or delete it.
   Section numbers, contents tiles, Benefits at a Glance, the cost table, and the overview all adapt
   automatically. Remove matching columns from `contributions` and matching `notices.include` ids.
4. **Different benefit?** (FSA, pet, legal, 401(k), wellness) add a `generic` section: an `id`, a `title`,
   `intro`, optional `tiles`, and `blocks`. No code change needed.
5. Rules for content:
   - Use only what the documents support. Never invent a rate, limit, copay, network, or date.
   - Keep plan facts in the carrier's wording; shorten for readability but do not change meaning.
   - If a value is unclear, conflicting, or looks like a typo, write it as `==Up to $[CONFIRM]==`
     (renders yellow) and list it for the user. Do not guess.
   - Literal asterisks (footnote markers) must be written `\\*` in JSON so they are not read as bold.
   - Each included benefit needs a `glance` entry (Benefits at a Glance) and an `overview` entry
     (2-page overview). Keep overview text short — about 10 benefit rows maximum.

### House standard (from the MT&L 2027 reference build)
Apply these every time so guides come out the same:
- **No bar chart.** Never add `contributions.chart` (delete it when copying the example config) and never
  use `barchart` / `chart` blocks. The cost section is tables only.
- **Cost section:** main weekly (or per-pay-period) table with columns grouped Medical (one per plan),
  Dental, Vision, and any tier-rated voluntary line (e.g. Accident). If a second pay basis is provided
  (e.g. bi-weekly), add it as one extra `table` block in `contributions.blocks`. Keep the intro to two
  short paragraphs (who pays + pre-tax/post-tax and any "no change in cost" note) so the section fits on
  one page with no spill-over page.
- **Medical:** plan cards (deductible, OOP max, coinsurance, office visit, urgent care; preventive in
  overview only), four `basics` explainer tiles, and a comparison table with In-Network and Out-of-Network
  columns per plan when the quote has both, Rx grouped as Retail and Mail Order, footnote stating whether
  coinsurance is plan-pays or member-pays.
- **Voluntary sections:** benefit schedule as `pairs`, rates in a table with one column per pay basis
  provided (Weekly / Bi-weekly). Age-banded products (critical illness, voluntary life) show the age table.
- **Disability:** timeline (waiting period → STD → LTD) plus comparison table including rate basis.
- **Life:** four tiles (employer basic, employee / spouse / child voluntary max with guarantee issue),
  beneficiary callout, EOI callout, monthly rate per $1,000 table, child rate table.
- **Overview:** page 1 medical + weekly contribution table; page 2 one row per other benefit. Keep each
  `overview.what` to ~2 lines.
- **Standard flags** — check and `==flag==` when the quotes don't settle them: enrollment method/system,
  days to report a life event, missing contribution tiers (e.g. 2-tier dental), ambiguous age-reduction
  wording ("reduced to" vs "reduced by"), notice date, plan sponsor legal name (notices often use a
  parent/holding company name), and any rate where second pay basis ≠ 2× weekly beyond a penny of rounding.

### 3. Validate
```
node scripts/validate_config.js my-config.json
```
Fix every error. Read every warning: rate tables that decrease with age, money typos such as `$5,00`,
unfilled TODOs, unresolved tokens, and `==flagged==` values.

### 4. Build
```
node scripts/build_guide.js my-config.json --out /mnt/user-data/outputs
python3 scripts/check_output.py /mnt/user-data/outputs
```
Output names: `<Employer>_<year>_Benefits_Guide.docx` and `..._Benefits_Overview.docx`. The checker
renders both and fails if the overview is not exactly 2 pages. If it overflows, shorten `overview`
text or drop a row; do not shrink fonts.

### 5. QA and deliver
Look at every rendered page image (`*_p-NN.jpg`). Work through `references/qa-checklist.md`.
Fix near-empty spill-over pages (most often after the cost section) by shortening intro/note text.
Confirm no chart appears anywhere in the guide.
Deliver the .docx files (and PDFs) with `present_files`. In the reply, list: items flagged for
confirmation, source discrepancies found, anything assumed, and notices that need compliance review.
Layout was verified in LibreOffice, not Word — say so and ask for a Word check.

## Notices — handle with care
`references/notices-library.json` holds the standard notices (CHIP/Medicaid premium assistance, WHCRA,
COBRA, HIPAA special enrollment, HIPAA privacy, privacy availability, Newborns\u2019 and Mothers\u2019,
Medicare Part D creditable coverage, Marketplace). They are **legal text.**
- Never paraphrase or edit them in a config. Fill only the `notices.tokens`.
- The library text originated in a 2018–2020 vendor template. In particular the CHIP state list is
  dated January 31, 2020. **Tell the user it must be refreshed from the current DOL model notice, and the
  other notices reviewed by compliance, before distribution.** To update, edit the library JSON.
- COBRA applies to employers with 20+ employees; small employers fall under state continuation
  rules. Ask before including it for a small group.
- Only the **creditable** Medicare Part D notice is in the library. If coverage is not creditable,
  set `medicare_creditable` to false (the notice is skipped with a warning) and supply the correct notice.
- Leave `notices` out of `sections` entirely if the client will attach notices separately.

## Editing the template over time
- **Look and feel** (colors, fonts, banners, tables): `scripts/lib.js`. Palette follows the Boxwood
  spec: Arial; green `458B61`; dark green `2D6B47`; table header `C8DED1`; alt rows `F7F7F7`.
- **Default wording** (welcome letter, checklist, disclaimer, contents blurbs): `scripts/sections.js`;
  any of it can be overridden per employer in the config (`welcome.paragraphs`, `welcome.checklist`, ...).
- **New block type** (a new kind of table or callout): add a `case` in `scripts/blocks.js`, then use it
  in any section\u2019s `blocks`.
- **New standard section type**: add a function in `sections.js` and a `case` in `build_guide.js`.
- **Notice text**: `references/notices-library.json`.
- **Logos**: agency logo is `assets/boxwood-logo.png` (the official file; never substitute another).
  Employer logo path is set in the config; run `scripts/prep_logo.py` if it has a solid background.
- After any change, rebuild the Dodd example and confirm it still validates and builds.

## Requirements
Node with the `docx` package (preinstalled), Python 3 with Pillow and matplotlib, and LibreOffice +
poppler (`pdftoppm`, `pdfinfo`) for the render check.