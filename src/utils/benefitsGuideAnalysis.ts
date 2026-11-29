import { readFileSync } from "node:fs"
import path from "node:path"
import * as z from "zod"
import { DocToolError, MAX_TOTAL_PAGES, analyzeDocuments, type DocumentGroup } from "./docToolClaude.js"
import type { GuideIntake, GuideQuestion } from "./benefitsGuideStore.js"
import type { ReadableDoc } from "./uploadNormalize.js"

// Employee Benefits Guide (Andrew, 2026-11-28), from Patrick's org-shared "employee-benefit-guide"
// skill ("Skill shared. Works.", 11/20). The skill has Claude fill one config file that its scripts
// turn into the full guide and the 2-page overview; here the config comes back as structured output
// and the vendored scripts (assets/employee-benefit-guide/scripts) build it (benefitsGuideBuild.ts).
//
// The skill asks one round of consolidated questions before building. On the page that is two
// steps: a draft run reads the documents and returns the config plus its questions; staff answer,
// and a build applies the answers to the config (text only, no second read of the documents).
// Patrick (11/20) wants no free-form "edit the document" prompting until the format is settled, so
// answers to the listed questions are the only way the config changes after the draft.
//
// Additions to the skill, from Patrick's original request (2026-07-29):
//   - a prior-year guide drop zone; sections whose benefits changed get a "What's changed" callout
//     (`changes` on the section, rendered by the vendored sections.js)
//   - a QC question on value-adds (EAP, wellness and the like) bundled into any product

const ASSET_DIR = path.join(import.meta.dirname, "..", "..", "assets", "employee-benefit-guide")
const read = (rel: string) => readFileSync(path.join(ASSET_DIR, rel), "utf8")

const QuestionSchema = z.object({
  topic: z.string().describe("Short label, e.g. \"Enrollment\", \"Medical\", \"Contributions\", \"Value-adds\", \"Notices\""),
  question: z.string().describe("One question staff can answer in a line or two; name the value you need and where it would go")
})

export const DraftSchema = z.object({
  config_json: z.string().describe("The complete guide config as JSON text (no markdown fence), following the data schema"),
  questions: z.array(QuestionSchema).describe("The consolidated questions: every fact the documents and intake don't settle, every ==flagged== value, and the value-add check"),
  discrepancies: z.array(z.string()).describe("Source conflicts found (carrier document vs prior guide, rate sheet vs summary), each naming both figures"),
  changes: z.array(z.string()).describe("Summary of what changed from the prior-year guide, one line each; empty when no prior guide was given")
})

export const ApplySchema = z.object({
  config_json: z.string().describe("The complete updated config as JSON text"),
  new_questions: z.array(QuestionSchema).describe("Only questions the answers newly raised (e.g. an answer conflicts with a document); usually empty")
})

export type GuideConfig = Record<string, unknown> & { sections?: Record<string, unknown>[] }

export const COMPLIANCE_NOTICE = "The required notices are legal text from an older vendor template (the CHIP state list is dated January 31, 2020). Refresh the CHIP notice from the current DOL model notice and have compliance review the other notices before this guide goes to employees."

function intakeText(intake: GuideIntake): string {
  const unconfirmed = new Set<string>(intake.unconfirmed ?? [])
  const lines = Object.entries(intake)
    .filter(([k, v]) => k !== "unconfirmed" && v !== undefined && v !== null && String(v).trim() !== "")
    .map(([k, v]) => `- ${ k }: ${ String(v) }${ unconfirmed.has(k) ? " (UNCONFIRMED: carried over from last year's guide)" : "" }`)
  return lines.length > 0 ? lines.join("\n") : "(nothing filled in)"
}

function notesOnNotices(intake: GuideIntake): string {
  if(intake.include_notices === false) return "- Staff turned notices off: leave the notices section out of `sections` and omit `notices`."
  return [
    "- Include the notices section (last before notes). Fill every `notices.tokens` value you can from the intake and documents; flag the rest and ask.",
    intake.employee_count === undefined
      ? "- Employee count is unknown: include `cobra` but ask whether the group has 20+ employees (COBRA applies only then)."
      : intake.employee_count >= 20 ? "- The group has 20+ employees: include `cobra`." : "- The group has fewer than 20 employees: leave `cobra` out of notices.include (state continuation applies).",
    intake.medicare_creditable === "yes" ? "- Medicare Part D coverage is creditable: medicare_creditable true."
      : intake.medicare_creditable === "no" ? "- Medicare Part D coverage is NOT creditable: medicare_creditable false and leave `medicare_partd` out of include; ask who will supply the non-creditable notice."
        : "- Whether the drug coverage is creditable is unknown: leave `medicare_partd` out of include and ask."
  ].join("\n")
}

function systemPrompt(): string {
  return `You are Boxwood Insurance Group's employee benefits guide builder. A staff member on Boxwood's Benefits page has uploaded an employer's benefit documents and you build that employer's guide config exactly as Boxwood's Employee Benefit Guide skill below describes. Software validates the config and runs the skill's build scripts, so return data, not documents. Ignore the skill's references to file paths, running scripts, rendering pages and present_files.

How this run differs from the skill:
- Instead of asking questions in chat, return them in \`questions\`: one consolidated list, roughly 5–15 entries, grouped by topic, each answerable in a line or two. Still write the full config now, with ==[CONFIRM]== (or ==Up to $[CONFIRM]== and the like) wherever an answer is needed. These ==flags== are internal placeholders only: staff must answer every question before the guide is built, and the finished guide never shows a flag, highlight or reviewer note. Every flag must be covered by a question.
- The staff member's intake answers are authoritative for what carrier documents don't show (dates, enrollment system, contacts, pay basis). Don't ask again for anything the intake gives — except intake values marked UNCONFIRMED: those were filled automatically from last year's guide and may be stale. Use them as plain values (no flag or highlight) and ask a single question listing them all for staff to confirm or correct for this year.
- Don't set employer.logo or agency.logo; software adds the logo. agency is always {"name": "Boxwood Insurance Group", "website": "www.boxwoodins.com"}.
- No charts: never set contributions.chart, never use barchart or chart blocks.
- Never add a note telling the reader the figures were pulled from a quote or to compare against the carrier's documents.
- Value-adds check (required): look inside every product for bundled extras such as an employee assistance program, wellness or fitness benefits, telehealth, travel assistance, will preparation, identity theft, discount programs or nurse lines. Add an \`eap\` (or other generic) section for any the employer will want to feature, and always include one "Value-adds" question listing what you found (with the product each comes with) and asking which to feature, or saying none were found and asking whether the employer offers any separately.
- Prior-year guide: if one is attached it is a source, but carrier documents and rate sheets win on numbers (record conflicts in \`discrepancies\`). For each section whose plan, carrier, benefits or employee cost changed from the prior year, set that section's \`changes\` to an array of short employee-facing lines (e.g. "Your in-network deductible rises from $2,000 to $2,500."); sections that didn't change get no \`changes\`. Also return all of them as one summary list in \`changes\`. With no prior guide, set no \`changes\` anywhere.
- Contribution sheet: if one is attached, it is the source for \`contributions\`. Otherwise take employee costs from the rate pages only when the employer's contribution strategy is known; if not, flag them and ask.

${ read("instructions.md") }

---
# references/data-schema.md
${ read("references/data-schema.md") }

---
# references/extraction-guide.md
${ read("references/extraction-guide.md") }

---
# references/qa-checklist.md
${ read("references/qa-checklist.md") }

---
# templates/example-dodd.config.json (a complete worked example; its contributions.chart is from before the no-chart rule)
${ read("templates/example-dodd.config.json") }`
}

export type GuideDocument = { role: "carrier" | "prior_guide" | "contributions"; filename: string; doc: ReadableDoc; pages: number }

const GROUP_HEADINGS: Record<GuideDocument["role"], string> = {
  carrier: "CARRIER DOCUMENTS (quotes, plan summaries, SBCs, rate sheets, renewal documents)",
  prior_guide: "PRIOR-YEAR BENEFITS GUIDE (a source, but not authoritative for numbers)",
  contributions: "EMPLOYER CONTRIBUTION SHEET"
}

function parseConfig(text: string): GuideConfig {
  try {
    const parsed: unknown = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""))
    if(parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as GuideConfig
  } catch { /* falls through */ }
  throw new DocToolError("The guide's details came back in a form that couldn't be used. Run the draft again.")
}

export type Draft = { config: GuideConfig; questions: { topic: string; question: string }[]; discrepancies: string[]; changes: string[] }

export async function draftGuide({ documents, intake }: { documents: GuideDocument[]; intake: GuideIntake }): Promise<Draft> {
  const totalPages = documents.reduce((sum, d) => sum + d.pages, 0)
  if(totalPages > MAX_TOTAL_PAGES) {
    throw new DocToolError(`These documents total ${ totalPages } pages; a guide can read ${ MAX_TOTAL_PAGES } at most. Upload the benefit summaries and rate pages rather than full contracts.`)
  }
  const groups: DocumentGroup[] = (["carrier", "prior_guide", "contributions"] as const).map((role) => ({
    heading: GROUP_HEADINGS[role],
    documents: documents.filter((d) => d.role === role).map((d) => ({ title: `${ d.filename } (${ d.pages } pp.)`, filename: d.filename, doc: d.doc }))
  }))

  const raw = await analyzeDocuments({
    groups,
    trailingText: [
      `Intake from the staff member:\n${ intakeText(intake) }`,
      `Notices:\n${ notesOnNotices(intake) }`,
      "Build the guide config and the consolidated questions."
    ].join("\n\n"),
    system: systemPrompt(),
    schema: DraftSchema,
    logLabel: "benefits_guide_draft"
  })
  return { config: parseConfig(raw.config_json), questions: raw.questions, discrepancies: raw.discrepancies, changes: raw.changes }
}

// Applies staff answers (and, on a retry, validator errors) to the config. No documents: the
// draft already holds everything read from them.
export async function applyToConfig({ config, answered, validatorErrors }: {
  config: GuideConfig
  answered: Pick<GuideQuestion, "topic" | "question" | "answer">[]
  validatorErrors?: string[]
}): Promise<{ config: GuideConfig; newQuestions: { topic: string; question: string }[] }> {
  const parts = [`Current config:\n${ JSON.stringify(config) }`]
  if(answered.length > 0) {
    parts.push(`The staff member answered these questions. Apply each answer everywhere the fact appears (guide sections, glance, overview, contributions, contacts, notice tokens), replacing the ==flag== it settles with plain text (the finished guide must show no flags or highlights). An answer such as "skip", "n/a", "not sure" or "leave it out" means remove that detail: drop the row, sentence or item rather than printing a placeholder. If an answer says a benefit isn't offered, disable that section and remove it everywhere. If any ==flag== is still left that no answer settles, keep it and add a new_question for it.\n${ answered.map((q) => `- [${ q.topic }] ${ q.question }\n  Answer: ${ q.answer }`).join("\n") }`)
  }
  if(validatorErrors?.length) parts.push(`The config validator reported these errors; fix every one:\n${ validatorErrors.map((e) => `- ${ e }`).join("\n") }`)
  parts.push("Return the complete updated config. Change nothing the answers and errors don't call for.")

  const raw = await analyzeDocuments({ groups: [], trailingText: parts.join("\n\n"), system: systemPrompt(), schema: ApplySchema, logLabel: "benefits_guide_apply" })
  return { config: parseConfig(raw.config_json), newQuestions: raw.new_questions }
}
