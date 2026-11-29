import { existsSync, rmSync } from "node:fs"
import path from "node:path"
import { createDocToolStore, type BaseJobEntry, type DocToolAttachment, type DocToolUser } from "./docToolStore.js"

// Storage for the Employee Benefits Guide (Benefits page, Andrew 2026-11-28), on the shared
// upload-and-run store (docToolStore.ts) under <OUTPUT_ROOT>/benefits-guide/. One run record per
// guide; it goes draft → built and can be rebuilt as questions are answered. Its working files
// (the skill's config.json, the employer logo) live in jobs/<id>/.

export type GuideRole = "carrier" | "prior_guide" | "contributions" | "logo"
export const GUIDE_ROLES: readonly GuideRole[] = ["carrier", "prior_guide", "contributions", "logo"]

export type GuideUser = DocToolUser
export type GuideAttachment = DocToolAttachment<GuideRole>

export const PAY_BASES = ["weekly", "biweekly", "semimonthly", "monthly"] as const
export const CREDITABLE = ["yes", "no", "unknown"] as const

// What staff tell the page up front: the facts carrier documents rarely hold (the skill's intake
// list). Every field is optional; whatever is missing becomes a question.
export type GuideIntake = {
  employer_name?: string
  employer_short?: string
  plan_year?: string
  open_enrollment?: string
  effective_date?: string
  enrollment_system?: string
  enrollment_url?: string
  company_id?: string
  hr_contact?: string
  agency_contact?: string
  pay_basis?: typeof PAY_BASES[number]
  employee_count?: number
  include_notices?: boolean
  medicare_creditable?: typeof CREDITABLE[number]
  plan_admin?: string
  ein?: string
  notes?: string
  // Fields the page filled from last year's guide that staff never touched: used, but highlighted
  // and confirmed in the draft's questions (benefitsGuideIntake.ts).
  unconfirmed?: (keyof Omit<GuideIntake, "unconfirmed" | "notes" | "include_notices">)[]
}

export type GuideQuestion = {
  id: string
  topic: string
  question: string
  answer: string | null
  // The answer the current config already reflects; a build re-applies only answers that differ.
  applied?: string | null
}

export type GuideEntry = BaseJobEntry<GuideRole> & {
  stage: "draft" | "built"
  intake: GuideIntake
  questions: GuideQuestion[]
  discrepancies: string[]
  changes: string[]
  flags: number
  warnings: string[]
  pages?: { guide: number; overview: number }
  includes_notices: boolean
}

const store = createDocToolStore<GuideRole, GuideEntry>("benefits-guide")

export const {
  OUTPUT_DIR, saveAttachment, makeReadable, getOwnedAttachment, updateAttachment, deleteAttachment, readAttachmentDoc, attachmentFilePath,
  writeJob, getJob, listJobs, createJob, markRunning, finishRunning, isRunning, saveFindings, readFindings, reportPath, writeReport, reportSize
} = store

export const attachmentSummary = (record: GuideAttachment) => store.attachmentSummary(record)

export const workDir = (id: string) => path.join(OUTPUT_DIR, "jobs", id)

export function deleteJob(entry: GuideEntry): void {
  store.deleteJob(entry)
  const dir = workDir(entry.id)
  if(existsSync(dir)) rmSync(dir, { recursive: true, force: true })
}
