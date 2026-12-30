import * as z from "zod"
import { createDocToolStore, type BaseJobEntry, type DocToolAttachment, type DocToolUser } from "./docToolStore.js"

// Storage for the Premium Audit page (Commercial, Andrew 2026-12-30), on the shared upload-and-run
// store (docToolStore.ts) under <OUTPUT_ROOT>/premium-audit/. One run record per audit: a draft read
// from the uploads, corrected by staff, then built (and rebuilt) into the client's review.

export type AuditRole = "audit"
export type AuditUser = DocToolUser
export type AuditAttachment = DocToolAttachment<AuditRole>

// The most the details form can save; a read that finds more is refused rather than cut short.
export const MAX_LINES = 12
export const MAX_CLASSES = 100
export const MAX_FEES = 40
export const MAX_BILLED = 15
export const MAX_TEXT = 300
export const MAX_NARRATIVE = 3000

// Premium bases as the client sees them (the skill's plain-english.md §2).
export const BASES = ["Payroll", "Subcontracted Cost", "Gross Sales", "Square Footage", "Per Unit", "Admissions", "Other"] as const
export type Basis = typeof BASES[number]

// Where a class's estimated exposure came from. "calculated" is worked out from the deposit premium
// and rate; "not_on_policy" is a class the audit added; "not_shown" has no figure yet.
export const ESTIMATE_SOURCES = ["printed", "calculated", "not_on_policy", "not_shown"] as const

// What the audited figures are compared with. A revision compares two audits, not an estimate.
export const COMPARISONS = ["estimated", "deposit", "prior_audit"] as const

const text = z.string().trim().max(MAX_TEXT)
const amount = z.number().min(-1e12).max(1e12)

export const ClassSchema = z.object({
  code: text,
  description: text,
  // Street address and town on a multi-location account, else "".
  location: text,
  basis: z.enum(BASES),
  estimated: amount.nullable(),
  estimate_source: z.enum(ESTIMATE_SOURCES),
  audited: amount.nullable(),
  // Null when the carrier doesn't print premium by class.
  audited_premium: amount.nullable()
})

export const FeeSchema = z.object({ description: text, amount })

export const LineSchema = z.object({
  lob: text,
  carrier: text,
  policy_number: text,
  policy_period: text,
  // The audited term; differs from the policy period on a multi-year policy.
  term: text,
  workers_comp: z.boolean(),
  compared_with: z.enum(COMPARISONS),
  estimated_premium: amount.nullable(),
  audited_premium: amount.nullable(),
  // The additional premium the carrier printed (negative for a return), to check ours against.
  printed_change: amount.nullable(),
  classes: z.array(ClassSchema).max(MAX_CLASSES),
  // Premium that isn't a classification: expense constant, terrorism, experience modification, ...
  fees: z.array(FeeSchema).max(MAX_FEES),
  fees_label: text,
  fees_itemized: z.boolean(),
  narrative: z.string().trim().max(MAX_NARRATIVE)
})

export const DetailsSchema = z.object({
  client_name: text,
  policy_term: text,
  financed: z.boolean(),
  lines: z.array(LineSchema).max(MAX_LINES),
  // Surplus lines accounts: what the invoice adds up to, with taxes and fees. Empty otherwise.
  billed: z.array(FeeSchema).max(MAX_BILLED)
})

export type AuditDetails = z.infer<typeof DetailsSchema>
export type AuditLine = AuditDetails["lines"][number]
export type AuditClass = AuditLine["classes"][number]

export type AuditEntry = BaseJobEntry<AuditRole> & {
  stage: "draft" | "built"
  details: AuditDetails | null
  // Goes up with every change to the details, so a save from an out-of-date form is refused.
  details_version: number
  // The details as first read, to tell when figures changed but the text about them didn't.
  drafted: AuditDetails | null
  review_notes: string[]
  // The details the current document was built from, so the page can say when it's out of date.
  built_from?: string
  // Finished builds so far. Part of the filename, so a rebuild never writes over the current document.
  builds?: number
}

const store = createDocToolStore<AuditRole, AuditEntry>("premium-audit")

export const {
  saveAttachment, makeReadable, getOwnedAttachment, updateAttachment, deleteAttachment, readAttachmentDoc,
  writeJob, getJob, listJobs, createJob, finishRunning, reportPath, writeReport, reportSize, deleteJob, removeReport
} = store

export const attachmentSummary = (record: AuditAttachment) => store.attachmentSummary(record)
