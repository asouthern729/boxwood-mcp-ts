import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod"
import { PDFDocument } from "pdf-lib"
import * as z from "zod"
import { DOC_TOOL_MODEL, DocToolError, anthropic } from "./docToolClaude.js"
import { PAY_BASES, type GuideAttachment, type GuideRole } from "./benefitsGuideStore.js"
import { TEXT_PAGE_CHARS, WORKBOOK_NOTE, documentBlock, type ReadableDoc } from "./uploadNormalize.js"

// Pre-filling the Benefits Guide intake form (Andrew, 2026-11-28): staff wanted the form's fields
// filled from the uploads, not typed. Each upload gets a quick benefits-specific read as it lands
// (beside the shared document profile), and suggestionsFor() merges those reads into one suggested
// value per field, naming the file it came from. Staff can overwrite any of it. The draft still reads
// everything in full.

const ContactSchema = z.object({
  name: z.string().nullable().describe("Person's name, or a department such as \"Human Resources\""),
  phone: z.string().nullable(),
  email: z.string().nullable()
}).nullable()

const HintsSchema = z.object({
  employer_name: z.string().nullable().describe("The employer/group's legal name as printed (the policyholder or group name, never the carrier or the agency)"),
  employer_short: z.string().nullable().describe("A shorter name the document itself uses for the employer in running text, if any"),
  plan_year_start: z.string().nullable().describe("First day of the plan year or coverage period these benefits are for, YYYY-MM-DD"),
  plan_year_end: z.string().nullable().describe("Last day of that plan year or coverage period, YYYY-MM-DD"),
  effective_date: z.string().nullable().describe("Effective date of the coverage or renewal, YYYY-MM-DD"),
  enrollment_system: z.string().nullable().describe("Name of the online enrollment system, e.g. Employee Navigator"),
  enrollment_url: z.string().nullable(),
  company_id: z.string().nullable().describe("The employer's company id/code for logging in to the enrollment system"),
  hr_contact: ContactSchema.describe("The employer's own HR/benefits contact for employees"),
  agency_contact: ContactSchema.describe("The insurance agency's contact for employees (Boxwood Insurance Group)"),
  plan_admin: ContactSchema.describe("Plan administrator named in the legal notices"),
  ein: z.string().nullable().describe("Employer EIN, NN-NNNNNNN"),
  pay_basis: z.enum(PAY_BASES).nullable().describe("How often employees are paid / how payroll deductions are shown"),
  employee_count: z.number().int().nullable().describe("Number of eligible or enrolled employees for the group"),
  medicare_creditable: z.enum(["yes", "no"]).nullable().describe("Whether the Medicare Part D notice says the prescription coverage is creditable")
})

type Hints = z.infer<typeof HintsSchema>
export type Contact = { name?: string; phone?: string; email?: string }

// What each kind of upload can be trusted for. A prior-year guide's dates and head count are last
// year's, and a carrier quote doesn't know the employer's payroll or enrollment setup.
const FIELDS_BY_ROLE: Record<Exclude<GuideRole, "logo">, (keyof Hints)[]> = {
  carrier: ["employer_name", "plan_year_start", "plan_year_end", "effective_date", "employee_count"],
  contributions: ["employer_name", "employer_short", "plan_year_start", "plan_year_end", "effective_date", "pay_basis", "employee_count"],
  prior_guide: ["employer_name", "employer_short", "enrollment_system", "enrollment_url", "company_id", "hr_contact", "agency_contact", "plan_admin", "ein", "pay_basis", "medicare_creditable"]
}

const ROLE_TEXT: Record<Exclude<GuideRole, "logo">, string> = {
  carrier: "This is a carrier document (quote, renewal, SBC, plan summary or rate sheet) for an employer's group benefits.",
  contributions: "This is the employer's contribution sheet: what the employer and employees pay for each benefit.",
  prior_guide: "This is the employer's employee benefits guide from last year. Read its contacts, enrollment instructions and legal notices."
}

export type IntakeHints = Partial<Omit<Hints, "hr_contact" | "agency_contact" | "plan_admin">> & {
  hr_contact?: Contact
  agency_contact?: Contact
  plan_admin?: Contact
}

const PRIOR_GUIDE_PAGES = 60
const PRIOR_GUIDE_ENDS = 12
const CARRIER_PAGES = 6

async function pagesToRead(pdf: Buffer, role: Exclude<GuideRole, "logo">): Promise<Buffer> {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false })
  const count = doc.getPageCount()
  let keep: number[]
  if(role === "prior_guide") {
    // A guide's contacts and enrollment steps are up front; its notices and contact page at the back.
    keep = count <= PRIOR_GUIDE_PAGES ? [...Array(count).keys()]
      : [...[...Array(PRIOR_GUIDE_ENDS).keys()], ...[...Array(PRIOR_GUIDE_ENDS).keys()].map((i) => count - PRIOR_GUIDE_ENDS + i)]
  } else {
    keep = [...Array(Math.min(count, CARRIER_PAGES)).keys()]
  }
  if(keep.length === count) return pdf
  const out = await PDFDocument.create()
  for(const page of await out.copyPages(doc, keep)) out.addPage(page)
  return Buffer.from(await out.save())
}

const clean = (s: string | null | undefined) => (typeof s === "string" && s.trim() ? s.trim() : undefined)

function cleanContact(c: z.infer<typeof ContactSchema>): Contact | undefined {
  if(!c) return undefined
  const out: Contact = { name: clean(c.name), phone: clean(c.phone), email: clean(c.email) }
  return out.name || out.phone || out.email ? JSON.parse(JSON.stringify(out)) as Contact : undefined
}

const ISO = /^\d{4}-\d{2}-\d{2}$/

export async function readIntakeHints(readable: ReadableDoc, filename: string, role: GuideRole): Promise<IntakeHints> {
  if(role === "logo") return {}
  const doc: ReadableDoc = readable.format === "text"
    ? { format: "text", data: readable.data.slice(0, (role === "prior_guide" ? PRIOR_GUIDE_PAGES : CARRIER_PAGES) * TEXT_PAGE_CHARS) }
    : { format: "pdf", data: await pagesToRead(readable.data, role) }

  const response = await anthropic().beta.messages.parse({
    model: DOC_TOOL_MODEL,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: betaZodOutputFormat(HintsSchema) },
    system: `You pre-fill an insurance agency's Employee Benefits Guide form from one uploaded document. Report only what the document actually states; null for anything it doesn't. Never guess, infer from typical practice, or take a value from the carrier's or agency's own details when the field is about the employer. Dates as YYYY-MM-DD. ${ WORKBOOK_NOTE }`,
    messages: [{
      role: "user",
      content: [documentBlock(doc, filename), { type: "text", text: `${ ROLE_TEXT[role] } Fill the form fields it states.` }]
    }]
  })
  if(response.stop_reason === "refusal" || !response.parsed_output) throw new DocToolError("This document couldn't be read. Try a different copy of the file.")

  const raw = response.parsed_output as Hints
  const hints: IntakeHints = {}
  for(const key of FIELDS_BY_ROLE[role]) {
    const value = raw[key]
    if(key === "hr_contact" || key === "agency_contact" || key === "plan_admin") {
      const contact = cleanContact(value as z.infer<typeof ContactSchema>)
      if(contact) hints[key] = contact
    } else if(key === "employee_count") {
      if(typeof value === "number" && value > 0) hints.employee_count = value
    } else if(key === "plan_year_start" || key === "plan_year_end" || key === "effective_date") {
      const s = clean(value as string | null)
      if(s && ISO.test(s)) hints[key] = s
    } else {
      const s = clean(value as string | null)
      if(s) (hints as Record<string, unknown>)[key] = s
    }
  }
  return hints
}

// ---------- Merging the reads into one suggestion per field ----------

export type Suggestion<T> = {
  value: T
  source: { attachment_id: string; filename: string; role: GuideRole }
  // Other values different files gave, so the page can say the files disagree
  others?: { value: T; filename: string }[]
}

type Field = keyof IntakeHints | "plan_year"
export type IntakeSuggestions = Partial<{
  [K in Exclude<Field, "plan_year" | "plan_year_start" | "plan_year_end">]: Suggestion<NonNullable<IntakeHints[K]>>
}> & { plan_year?: Suggestion<{ start: string; end: string | null }> }

// Which upload wins for each field, best first.
const PRECEDENCE: Record<string, GuideRole[]> = {
  employer_name: ["carrier", "contributions", "prior_guide"],
  employer_short: ["prior_guide", "contributions"],
  plan_year: ["carrier", "contributions"],
  effective_date: ["carrier", "contributions"],
  employee_count: ["contributions", "carrier"],
  pay_basis: ["contributions", "prior_guide"]
}

const sameKey = (v: unknown) => typeof v === "string"
  ? v.toLowerCase().replace(/[.,]/g, "").replace(/\b(inc|llc|l\.l\.c|corp|corporation|co|company|ltd|pllc|pc)\b/g, "").replace(/\s+/g, " ").trim()
  : JSON.stringify(v)

export type HintedAttachment = GuideAttachment & {
  intake_hints?: IntakeHints
  // On last year's guide / a contribution sheet: the logo attachment found inside it
  found_logo_id?: string
  // On a logo attachment made that way: the file it came from
  found_in?: { attachment_id: string; filename: string }
}

export function suggestionsFor(attachments: HintedAttachment[]): IntakeSuggestions {
  const out: Record<string, Suggestion<unknown>> = {}
  const fields: Field[] = ["employer_name", "employer_short", "plan_year", "effective_date", "enrollment_system", "enrollment_url", "company_id",
    "hr_contact", "agency_contact", "plan_admin", "ein", "pay_basis", "employee_count", "medicare_creditable"]

  for(const field of fields) {
    const found: { value: unknown; a: HintedAttachment }[] = []
    for(const a of attachments) {
      const h = a.intake_hints
      if(!h) continue
      if(field === "plan_year") {
        if(h.plan_year_start) found.push({ value: { start: h.plan_year_start, end: h.plan_year_end ?? null }, a })
      } else if(h[field] !== undefined) {
        found.push({ value: h[field], a })
      }
    }
    if(found.length === 0) continue

    const order = PRECEDENCE[field] ?? ["prior_guide", "contributions", "carrier"]
    const rank = (r: GuideRole) => (order.includes(r) ? order.indexOf(r) : order.length)
    // Dates: a renewal beside last year's SBC is about the coming year, so the latest start wins.
    const dateOf = (v: unknown) => (field === "plan_year" ? (v as { start: string }).start : field === "effective_date" ? String(v) : "")
    found.sort((x, y) => rank(x.a.role) - rank(y.a.role) || dateOf(y.value).localeCompare(dateOf(x.value)))
    const best = found[0]

    const seen = new Set([sameKey(best.value)])
    const others: { value: unknown; filename: string }[] = []
    for(const f of found.slice(1)) {
      const k = sameKey(f.value)
      if(seen.has(k)) continue
      seen.add(k)
      others.push({ value: f.value, filename: f.a.filename })
    }
    out[field] = {
      value: best.value,
      source: { attachment_id: best.a.id, filename: best.a.filename, role: best.a.role },
      ...(others.length > 0 ? { others } : {})
    }
  }
  return out as IntakeSuggestions
}
