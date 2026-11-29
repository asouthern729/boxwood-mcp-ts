# Extracting benefit data from carrier documents

Read each upload fully before writing config. Typical sources and what to take from them:

| Benefit | Best source | Take |
|---|---|---|
| Medical | SBC / summary of benefits, plan comparison, carrier renewal summary | Plan names, network name, deductible (ind/fam), out-of-pocket max, coinsurance, office visit, specialist, urgent care, ER, inpatient/outpatient, Rx tiers (retail and mail), preventive, HSA eligibility |
| HSA | Plan docs + HSA administrator instructions | Eligibility rules, administrator, activation steps, support contact. Contribution limits come from the **IRS** for the calendar year (check the current Rev. Proc.); never copy limits from an old guide |
| Dental | Dental summary | Classes and coinsurance (in/out of network), deductible, annual maximum, orthodontia, waiting periods, special programs |
| Vision | Vision summary | Exam/materials copays, frame and lens/contact allowances, frequency, network |
| Life / AD&D | Life summary, rate sheet | Employer-paid amount, voluntary increments and maximums, guarantee-issue amounts, reduction schedule, age-banded rates |
| Disability | STD/LTD summary, rate sheet | Elimination period, benefit %, weekly/monthly max, duration, pre-existing limit, who pays |
| Accident, Critical Illness, Hospital Indemnity | Voluntary product summaries, rate sheets | Benefit schedule, lump-sum options, wellness benefit, pre-existing limit, rates by tier or age |
| EAP / extras | Carrier flyer | Services, access code and phone, fine print |
| Rates / contributions | Renewal/rate sheet and the employer’s contribution strategy | Employee cost per pay period or week by tier. Ask which basis to show; **do not convert** pay periods unless the user confirms the pay frequency |
| Contacts, dates | Employer / account manager | HR contact, agency team, enrollment dates and system |

## Judgment rules
- **Carrier documents beat a prior-year guide.** If they differ, use the carrier figure and tell the user.
- **Never fill a gap with a typical value.** If a limit is missing, flag it with `==...==` and ask.
- **Percentages:** note whether the plan shows what the plan pays or what the member pays (coinsurance shown
  "from the member’s perspective"). Keep the source’s convention and keep its footnote.
- **Keep the source’s names** for plans and benefits (HSA LCP, OAP, etc.).
- **One fact, one place:** a rate or limit appears in several sections (guide, glance, overview). Fill it
  from the same source value each time; check they match.
- **Sections that do not apply:** disable them. Do not leave empty sections or "N/A" pages.

## Problems found in real source documents (check for them every time)
These all appeared in one prior-year guide and are common in vendor templates:
1. **Typos in money figures** ("Up to $5,00"). Flag; never guess.
2. **Rate tables that go down with age** (e.g. $0.45 at 45–49, then $0.39 at 50–54). Verify against the rate sheet.
3. **Reduction schedules written backwards** ("reduced to 35% at 65" when the carrier means reduced *by* 35%).
4. **Narrative contradicts table** (specialist copay $75 in text; $75 shown on "X-Ray & Lab" row). Report both.
5. **Missing asterisks / footnote markers** on one cell of a row of otherwise-marked cells.
6. **Duplicated paragraphs** from copy/paste in notices. Remove duplicates; never alter legal text otherwise.
7. **Old statutory figures** (HSA limits, CHIP state list dates, ACA affordability %). Re-check the year.
8. **Leftover template placeholders** ("[C_Officalname]") and vendor copyright lines from the old template. Do not carry over.
9. **Literal asterisks** in source text (footnote marks). Escape as `\\*` in config.
10. **Stock photos** in a prior guide are licensed to that vendor. Do not reuse them.

## When the uploads cannot answer something
Ask once, listing every gap together. If the user cannot answer, build with `==flag==` values and say so
in the delivery note. A guide with flagged blanks is better than one with confident guesses.
