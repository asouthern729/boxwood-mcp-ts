import { dollars, labels, netChange, premiumChange } from "./premiumAuditFigures.js"
import type { AuditDetails, AuditLine, Basis } from "./premiumAuditStore.js"

// The Premium Audit Review's standing wording, from Patrick's premium-audit-summary skill
// (references/plain-english.md §3-4). "Disputing the result" is Boxwood-approved text: word for word,
// no edits. On a return the skill has a next step only for Travelers (carrier-formats.md §7), so other
// carriers get none (Andrew, 2026-12-30: defer to the skill).

const joinNames = (names: string[], word = "and") => (names.length < 3 ? names.join(` ${ word } `) : `${ names.slice(0, -1).join(", ") }, ${ word } ${ names.at(-1) }`)

const EXAMPLES: Partial<Record<Basis, string>> = {
  "Gross Sales": "projected sales", "Square Footage": "projected square footage", "Per Unit": "projected unit counts", "Admissions": "projected admissions"
}

// The skill's payroll/subcontractor/sales examples, unless the account is rated on none of the first two.
function projected(d: AuditDetails): string {
  const bases = new Set(d.lines.flatMap((l) => l.classes.map((c) => c.basis)))
  if(bases.has("Payroll") || bases.has("Subcontracted Cost")) return "projected payroll, projected subcontractor costs, or projected sales"
  return joinNames([...bases].flatMap((b) => EXAMPLES[b] ?? []), "or") || "projected activity for the year"
}

export function aboutParagraphs(d: AuditDetails): string[] {
  const paragraphs = [
    `Your commercial policies were written at the start of the term using estimated exposures — ${ projected(d) }. Because no one knows a year's actual figures in advance, every policy of this type is issued on an estimate and then reconciled at the end of the term through a premium audit.`,
    "At the end of the policy period, the carrier reviews your actual records and recalculates the premium using the real numbers. If your actual exposures came in higher than the estimate, the carrier bills the difference as additional premium. If they came in lower, the carrier issues a return premium.",
    "The pages that follow show, line by line, what was estimated, what the audit found, and how that changed your premium."
  ]
  // With several lines the summary table says this.
  if(d.lines.length === 1) {
    const change = premiumChange(d.lines[0])
    paragraphs.push(change === 0 ? "This audit didn't change your premium." : `This audit resulted in ${ change > 0 ? "an additional" : "a return" } premium of ${ dollars(Math.abs(change)) }.`)
  }
  return paragraphs
}

export const changeLabel = (change: number) => (change < 0 ? "Return Premium" : "Additional Premium")
export const netLabel = (d: AuditDetails) => (netChange(d) < 0 ? "Net Return Premium" : "Net Amount Due")

// The skill: a client is entitled to know which figures didn't come from the carrier.
export function calculatedNote(l: AuditLine): string | null {
  const calculated = l.classes.filter((c) => c.estimate_source === "calculated" && c.estimated !== null).length
  if(calculated === 0) return null
  const which = calculated === l.classes.filter((c) => c.estimated !== null).length ? "The" : "Some of the"
  return `${ which } ${ labels(l).estimatedExposure.toLowerCase() } exposures above are approximate. The carrier's statement doesn't print them, so they were calculated from the premium and rate it does show.`
}

export type NextStep = { lead: string; text: string; points?: string[] }

export function nextSteps(d: AuditDetails): NextStep[] {
  const carriers = (matches: (change: number) => boolean) => joinNames([...new Set(d.lines.filter((l) => matches(premiumChange(l))).map((l) => l.carrier))])
  const billing = carriers((c) => c > 0)
  const travelersReturn = d.lines.some((l) => premiumChange(l) < 0 && /\btravelers\b/i.test(l.carrier))
  const steps: NextStep[] = []

  if(billing) steps.push({ lead: "The invoice.", text: `The additional premium is billed by the carrier, not the agency. Watch for it directly from ${ billing }. Terms are typically due on receipt or within 30 days depending on the carrier and whether the policy was financed.` })
  if(travelersReturn) steps.push({ lead: "The credit.", text: "Travelers credits the return premium under separate cover." })
  if(billing && d.financed) steps.push({ lead: "If the policy was financed.", text: "An audit balance is usually billed separately and is not automatically added to the existing finance agreement." })
  steps.push({ lead: "Disputing the result.", text: "If the audited figures don't match your records, let us know quickly. Carriers allow a limited window to request a re-audit, and it's far easier to correct before the balance ages." })
  if(d.lines.some((l) => l.classes.some((c) => c.basis === "Subcontracted Cost"))) {
    steps.push({
      lead: "Reducing next year's surprise.",
      text: "Two things drive most audit bills on contracting accounts: subcontractor costs coming in above estimate, and uninsured subcontractors being charged back to your policy as if they were your own payroll.",
      points: [
        "Collect a certificate of insurance from every subcontractor before they start work, and keep it on file through the end of the policy term.",
        "Keep payroll records that separate overtime, and separate by class of work, so the carrier can apply the correct rate rather than defaulting to the highest one."
      ]
    })
  }
  if(billing) steps.push({ lead: "Updating the estimate.", text: "If this year's actual figures reflect a new normal for the business, the renewal estimates should be raised to match so the same gap doesn't repeat." })
  return steps
}
