# Config schema

One JSON file per employer per plan year. Strings may use: `{{employer.name}}` tokens (any dotted path
in the config), `**bold**`, `==yellow flag for confirmation==`, and `\\*` for a literal asterisk.

## Top level
| Key | Required | Notes |
|---|---|---|
| `employer` | yes | `name` (legal), `short`, `logo` (path relative to the config; optional) |
| `agency` | yes | `name`, `website`, optional `logo` (default is the Boxwood logo) |
| `plan_year` | yes | `label` ("November 2026 – October 2027"), `year_label` ("2026–2027") |
| `enrollment` | yes | `opens`, `closes`, `effective`, optional `opens_short`/`closes_short`/`effective_short` (tile text), `life_event_days`, `system:{name,url,company_id}` |
| `welcome` | no | Override `headline`, `paragraphs[]`, `callout_title`, `callout[]`, `checklist[]` |
| `cover` | no | `eyebrow`, `subtitle` |
| `contributions` | if a cost section is used | See below |
| `contacts` | if contacts section | `rows[{org,contact,phone,web}]` (values may be arrays for several people), `quick[{eyebrow,lines[]}]` (up to 4; used on contents page and overview), optional `disclaimer` |
| `notices` | if notices section | `include[]` ids, `medicare_creditable`, `tokens{}` |
| `overview` | no | `title`, `who_and_how[]` (bullets), `page2_title`, `disclaimer` |
| `sections` | yes | Ordered array; order here is the order in the guide |

## sections[]
Every entry has `id` and optional `enabled` (default true), `title`, `blurb` (contents tile text),
`glance:{name,highlights,who_pays}`, `overview:{name,what,cost}`. `cost` may be a string or array of lines.
Section type is the `id` for special sections; anything else is `generic`.

Special ids: `eligibility`, `glance`, `medical`, `cost`, `contacts`, `notices`, `notes`.
Common generic ids (used for default titles/blurbs): `hsa`, `dental`, `vision`, `life`, `disability`,
`accident`, `critical_illness`, `hospital_indemnity`, `eap`. Any new id works (`fsa`, `pet`, `legal`, ...).

### eligibility
`data:{ tiles[], who:{text,inline}, waiting, enroll:{intro,steps[{t,d}]}, changes:{intro,events[],callout:{title,text}} }` — every part optional.

### medical
`carrier`, `intro[]`, `cards_title`, `plans[{name,color(dk|green|mu),network,network_short}]`,
`cards[{label,values[],overview:true|false,guide:false}]` (one value per plan; `overview:true` shows the row in the
2-page overview; `guide:false` hides it from the guide cards), `callouts[{title,text}]`,
`basics[{title,text}]` (pairs of explainer tiles), `comparison:{title,intro,header[],rows[],footnote}`
(`rows` entries are arrays or `{"group":"Retail Prescription Drugs"}`), `blocks[]` appended at the end.

### generic section
`intro[]` (paragraphs), `tiles:{items[],cols,center,bigSize}` or a plain array, `page_break:false` to
continue on the same page, `blocks[]`.

### contributions
`tiers[]`, `columns[{group,label,values[]}]` (one value per tier; columns with the same `group` are
headed "Group / label"), `intro[]`, `table_title`, `overview_title`, `chart:{group,title}` (draws a
grouped bar chart of that group\u2019s columns; numeric values only), `blocks[]` (extra tables after the
chart), `note`, `overview_note`.

### notices
`include`: any of `chip, whcra, cobra, hipaa_special, hipaa_privacy, hipaa_availability, newborns,
medicare_partd, marketplace`. `tokens` required: `employer_name, plan_admin_name, plan_admin_title,
plan_admin_phone, plan_admin_address, benefits_contact_name, benefits_contact_email, ein, notice_date,
medical_carrier, street, city, state_name, zip, eligible_employees_text, eligible_dependents_text`.

## Block types (used in `blocks[]`)
| type | fields |
|---|---|
| `sub` | `text`, `before` — green sub-header with rule |
| `h3` | `text` |
| `p` | `text`, `keepNext` |
| `small` | `text`, `size`, `line`, `bold`, `italic` — footnote / fine print |
| `bullets` | `items[]`, `size`, `line`, `after` |
| `tiles` | `items[{eyebrow,big,label,sub,fill}]`, `cols`, `center`, `bigSize`, `lsize`, `ssize`, `padV` |
| `table` | `header[]`, `rows[]`, `widths[]` (DXA, auto-normalized to 10440), `aligns[]` (`l/c/r`), `firstBold`, `size`; cells are strings, arrays (multiple lines) or `{t,b,color,align,span}`; `{group:"..."}` rows |
| `pairs` | `items[[label,value],...]` — 4-column compact list (accident, covered conditions) |
| `callout` | `title`, `text` (string or array), `style` (`important` = tinted) |
| `steps` | `items[{t,d}]` — numbered steps; `d` string or array |
| `timeline` | `items[{label,title,text,color}]` — colored phase boxes |
| `columns` | `left[]`, `right[]` — two columns of other blocks |
| `barchart` | `categories[]`, `series[{name,values[]}]`, `prefix` |
| `chart` | `file` (existing PNG) |
| `spacer`, `pagebreak` | |

Tile `fill`: `C8DED1` (tint) or `F7F7F7` (light gray). Colors for plan cards/timeline: `dk`, `green`, `mu`.
