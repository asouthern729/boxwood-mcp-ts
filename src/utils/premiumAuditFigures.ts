import type { AuditClass, AuditDetails, AuditLine, Basis } from "./premiumAuditStore.js"

// The Premium Audit's arithmetic and checks. Claude only copies printed figures (premiumAuditRead.ts);
// every sum, difference and total is worked out here, and nothing is built until it all adds up: the
// client will check it (the skill's "single worst failure mode").

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

// ---------- Formatting ----------

// Whole dollars; money back to the client in parentheses.
export function dollars(value: number): string {
  const n = Math.round(value)
  const shown = `$${ Math.abs(n).toLocaleString("en-US") }`
  return n < 0 ? `(${ shown })` : shown
}

// Cents, only for the billed amounts the client matches against an invoice.
export function dollarsAndCents(value: number): string {
  const shown = `$${ Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) }`
  return value < 0 ? `(${ shown })` : shown
}

const MONEY_BASES: readonly Basis[] = ["Payroll", "Subcontracted Cost", "Gross Sales"]

// Square feet, units and admissions aren't money.
export const exposure = (value: number, basis: Basis): string =>
  MONEY_BASES.includes(basis) ? dollars(value) : value.toLocaleString("en-US", { maximumFractionDigits: 2 })

// ---------- Sums ----------

// Both premiums are known by the time anything is printed (auditIssues).
export const premiumChange = (l: AuditLine): number => (l.audited_premium ?? 0) - (l.estimated_premium ?? 0)
export const netChange = (d: AuditDetails): number => sum(d.lines.map(premiumChange))
export const feesTotal = (l: AuditLine): number => sum(l.fees.map((f) => f.amount))
export const billedTotal = (d: AuditDetails): number => Math.round(sum(d.billed.map((b) => b.amount)) * 100) / 100

export const showsEstimates = (l: AuditLine): boolean => l.classes.some((c) => c.estimated !== null)
export const showsClassPremium = (l: AuditLine): boolean => l.classes.some((c) => c.audited_premium !== null)

// One total per basis in use. "Per Unit" and "Other" rows can count different things, so they have none.
export function basisTotals(l: AuditLine): { basis: Basis; estimated: number | null; audited: number }[] {
  const bases = [...new Set(l.classes.map((c) => c.basis))].filter((b) => b !== "Per Unit" && b !== "Other")
  return bases.map((basis) => {
    const rows = l.classes.filter((c) => c.basis === basis)
    const estimates = rows.flatMap((c) => (c.estimated === null ? [] : [c.estimated]))
    return { basis, estimated: estimates.length > 0 ? sum(estimates) : null, audited: sum(rows.map((c) => c.audited ?? 0)) }
  })
}

// Estimated exposure from a deposit premium and rate, when the carrier doesn't print it (the skill's
// carrier-formats.md §9). The premium was rounded to the dollar, so a range of exposures fits it; the
// roundest one is almost always what was on the policy ($9,000,000, not $8,999,874).
export function calculatedExposure(premium: number, rate: number, per: number): number | null {
  if(!(premium > 0) || !(rate > 0) || !(per > 0)) return null
  const low = (premium - 0.5) / rate * per
  const high = (premium + 0.5) / rate * per
  const middle = premium / rate * per
  for(let step = 10 ** Math.floor(Math.log10(high)); step >= 1; step /= 10) {
    const round = Math.round(middle / step) * step
    if(round >= low && round <= high) return round
  }
  return Math.round(middle)
}

// ---------- Checks ----------

export const labels = (l: AuditLine) => ({
  estimatedPremium: { estimated: "Estimated", deposit: "Deposit", prior_audit: "Prior Audited" }[l.compared_with],
  estimatedExposure: l.compared_with === "prior_audit" ? "Prior Audited" : "Estimated",
  audited: l.compared_with === "prior_audit" ? "Revised Audited" : "Audited"
})

// `line` is the position in details.lines, null for the audit as a whole.
export type AuditCheck = { line: number | null; message: string }

// Carriers round each item, so a column of them can miss the printed total by a dollar or two.
const tolerance = (items: number) => Math.max(2, Math.ceil(items / 2))

// "Loc. 001", "Location 2", "#3": a number the client can't place. The street address is needed.
export const isLocationNumber = (location: string) => /^(loc(ation)?s?\.?|bldg\.?|building|premises)?\s*(no\.?|#)?\s*\d+$/i.test(location.trim())

const className = (c: AuditClass, i: number) => [c.code, c.description].filter(Boolean).join(" ") || `class ${ i + 1 }`

function lineIssues(l: AuditLine): string[] {
  const issues: string[] = []
  const label = labels(l)
  if(!l.lob) issues.push("Enter the line of business.")
  if(!l.carrier) issues.push("Enter the carrier.")
  if(!l.term) issues.push("Enter the audited term.")
  if(l.estimated_premium === null) issues.push(`Enter the ${ label.estimatedPremium.toLowerCase() } premium.`)
  if(l.audited_premium === null) issues.push(`Enter the ${ label.audited.toLowerCase() } premium.`)
  if(l.classes.length === 0) issues.push("Add at least one class.")
  if(!l.narrative) issues.push("Write the What Changed and Why text.")

  const estimates = showsEstimates(l) || l.classes.some((c) => c.estimate_source === "not_on_policy")
  const premiums = showsClassPremium(l)
  l.classes.forEach((c, i) => {
    const name = className(c, i)
    if(!c.description) issues.push(`Enter the description of ${ name }.`)
    if(c.audited === null) issues.push(`Enter the audited exposure of ${ name }.`)
    if(isLocationNumber(c.location)) issues.push(`Enter the street address and town for ${ c.location } (${ name }).`)
    if(estimates && c.estimated === null && c.estimate_source !== "not_on_policy") issues.push(`Enter the estimated exposure of ${ name }, or mark it as not on the policy at the start.`)
    if(premiums && c.audited_premium === null) issues.push(`Enter the audited premium of ${ name }.`)
  })
  l.fees.forEach((f, i) => void (f.description || issues.push(`Describe charge ${ i + 1 } (${ dollars(f.amount) }).`)))

  if(premiums && l.audited_premium !== null && l.classes.every((c) => c.audited_premium !== null)) {
    const items = sum(l.classes.map((c) => c.audited_premium!)) + feesTotal(l)
    if(Math.abs(items - l.audited_premium) > tolerance(l.classes.length + l.fees.length)) {
      issues.push(`The classes and charges add up to ${ dollars(items) }, but the audited premium is ${ dollars(l.audited_premium) } (${ dollars(l.audited_premium - items) } apart). A class, a charge or half of a split premium column may be missing.`)
    }
  }
  if(l.printed_change !== null && l.estimated_premium !== null && l.audited_premium !== null && Math.abs(premiumChange(l) - l.printed_change) > 2) {
    issues.push(`Audited minus ${ label.estimatedPremium.toLowerCase() } premium is ${ dollars(premiumChange(l)) }, but the carrier shows ${ dollars(l.printed_change) }. One of the three figures is wrong.`)
  }
  return issues
}

// What stops a build.
export function auditIssues(d: AuditDetails): AuditCheck[] {
  const issues: AuditCheck[] = []
  if(!d.client_name) issues.push({ line: null, message: "Enter the client's name." })
  if(!d.policy_term) issues.push({ line: null, message: "Enter the audited policy term." })
  if(d.lines.length === 0) issues.push({ line: null, message: "Add at least one line of business." })
  d.billed.forEach((b, i) => void (b.description || issues.push({ line: null, message: `Describe billed amount ${ i + 1 } (${ dollarsAndCents(b.amount) }).` })))
  return [...issues, ...d.lines.flatMap((l, line) => lineIssues(l).map((message) => ({ line, message })))]
}

// Only what the explanation is about: filling in an address or a policy number doesn't date it.
const figures = (l: AuditLine) => JSON.stringify([
  l.estimated_premium, l.audited_premium, l.classes.map((c) => [c.code, c.basis, c.estimated, c.audited, c.audited_premium]), l.fees.map((f) => f.amount)
])

// Worth a look, but staff may be right to build anyway.
export function auditWarnings(d: AuditDetails, drafted: AuditDetails | null): AuditCheck[] {
  const warnings: AuditCheck[] = []
  d.lines.forEach((l, line) => {
    const first = drafted?.lines.find((x) => x.narrative === l.narrative)
    if(l.narrative && first && figures(first) !== figures(l)) warnings.push({ line, message: "This line's figures changed after its What Changed and Why text was written. Read the text again." })
    if(l.classes.length > 0 && !showsClassPremium(l)) warnings.push({ line, message: "The carrier doesn't show premium by class, so the audited premium couldn't be checked against its parts." })
    if(l.classes.some((c) => c.estimate_source === "calculated" && c.estimated !== null)) warnings.push({ line, message: "Some estimated exposures were calculated from the premium and rate. The document says so. Replace them with the declarations page's figures if you have it." })
  })
  if(d.billed.length > 0 && !d.billed.some((b) => Math.abs(b.amount - netChange(d)) <= 2)) {
    warnings.push({ line: null, message: `None of the billed amounts matches the premium change of ${ dollars(netChange(d)) }. Check them against the invoice or endorsement.` })
  }
  return warnings
}
