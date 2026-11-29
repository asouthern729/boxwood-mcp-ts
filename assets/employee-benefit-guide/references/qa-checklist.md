# QA checklist — run before delivering

**Build**
- [ ] `validate_config.js`: no errors; every warning explained or fixed
- [ ] `check_output.py`: overview is exactly 2 pages; guide page count is sensible
- [ ] Opened every page image: no orphaned headings, near-empty pages, clipped tables, overlapping text

**Content accuracy** (spot-check against the carrier documents, not the prior guide)
- [ ] Employer name, plan year, enrollment dates, effective date correct everywhere (cover, welcome, overview)
- [ ] Each medical plan: deductible, out-of-pocket max, copays/coinsurance match the SBC
- [ ] Every contribution figure matches the rate sheet; tier labels match the employer’s tiers
- [ ] Guide, Benefits at a Glance, and overview agree with each other for every figure
- [ ] Who pays (employer vs employee) is right for every benefit
- [ ] Phone numbers, emails, websites, access codes match the source; contacts are current people
- [ ] Disabled benefits do not appear anywhere (contents, glance, cost columns, overview, contacts, notices)
- [ ] No `==flagged==` yellow text remains unless the user was told and agreed to ship it

**Notices**
- [ ] User told the notices need compliance review and the CHIP state list needs the current DOL version
- [ ] COBRA included only if the employer is 20+ employees (or the user confirmed)
- [ ] Medicare Part D notice matches the plan’s creditable / non-creditable status
- [ ] No unfilled notice tokens (the build prints warnings for any)

**Brand**
- [ ] Arial throughout; Boxwood logo is the official file; employer logo is crisp and on a white background
- [ ] Banners, tables, and callouts follow the Boxwood palette (no stray colors)

**Delivery message must include:** items flagged for confirmation, source discrepancies, assumptions,
the notices caveat, and that layout was checked in LibreOffice (ask for a Word check).
