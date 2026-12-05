import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import * as z from "zod"
import { errorResult, textResult } from "../utils/mcpHelpers.js"
import { logger } from "../utils/logger.js"
import { GuideRefused, saveAnswers, startBuild, startDraft } from "../utils/benefitsGuideRun.js"
import { CREDITABLE, PAY_BASES, getJob, listJobs, type GuideEntry, type GuideUser } from "../utils/benefitsGuideStore.js"
import { COMPLIANCE_NOTICE } from "../utils/benefitsGuideAnalysis.js"
import { noteScope } from "../utils/usageLog.js"

// Employee Benefits Guide (Andrew, 2026-11-28): the Benefits page chat's tools, registered only on
// that chat's own server (utils/benefitsGuideChat.ts) and bound to the signed-in staff member.
// `touched.id` records the guide the turn worked on, so the page can select and poll it.

const UNCONFIRMABLE = ["employer_name", "employer_short", "plan_year", "open_enrollment", "effective_date", "enrollment_system", "enrollment_url", "company_id",
  "hr_contact", "agency_contact", "pay_basis", "employee_count", "medicare_creditable", "plan_admin", "ein"] as const

export const IntakeSchema = {
  employer_name: z.string().optional().describe("Employer legal name"),
  employer_short: z.string().optional().describe("Short name used in the text"),
  plan_year: z.string().optional().describe("e.g. \"January 1, 2027 – December 31, 2027\""),
  open_enrollment: z.string().optional().describe("Open enrollment dates"),
  effective_date: z.string().optional(),
  enrollment_system: z.string().optional().describe("e.g. Employee Navigator"),
  enrollment_url: z.string().optional(),
  company_id: z.string().optional().describe("Enrollment system company identifier"),
  hr_contact: z.string().optional().describe("Employer HR/benefits contact: name, phone, email"),
  agency_contact: z.string().optional().describe("Boxwood contact for employees"),
  pay_basis: z.enum(PAY_BASES).optional(),
  employee_count: z.number().int().nonnegative().optional(),
  include_notices: z.boolean().optional(),
  medicare_creditable: z.enum(CREDITABLE).optional(),
  plan_admin: z.string().optional().describe("Plan administrator name, title, phone, address"),
  ein: z.string().optional(),
  notes: z.string().optional().describe("Anything else staff said about the employer's benefits"),
  unconfirmed: z.array(z.enum(UNCONFIRMABLE)).optional()
    .describe("Fields filled automatically from last year's guide that staff haven't confirmed; the draft highlights them and asks")
}

function summary(entry: GuideEntry) {
  return {
    guide_id: entry.id,
    employer: entry.client_name,
    status: entry.status,
    stage: entry.stage,
    ...(entry.error ? { error: entry.error } : {}),
    questions: entry.questions.map(({ id, topic, question, answer }) => ({ id, topic, question, answer })),
    flags_left: entry.flags,
    discrepancies: entry.discrepancies,
    changes: entry.changes,
    warnings: entry.warnings,
    built: Boolean(entry.files),
    ...(entry.pages ? { pages: entry.pages } : {}),
    ...(entry.includes_notices && entry.files ? { compliance_notice: COMPLIANCE_NOTICE } : {})
  }
}

export function registerBenefitsGuideTools(server: McpServer, user: GuideUser, touched: { id: string | null }) {
  const fail = (error: unknown, label: string, extra: object) => {
    if(error instanceof GuideRefused) return errorResult(error)
    logger.error({ err: error, ...extra }, `${ label } failed`)
    return errorResult(error)
  }

  server.registerTool(
    "benefits_guide_draft",
    {
      description: "Starts a draft Employee Benefits Guide from the files on the page: reads the carrier documents (plus any prior-year guide and contribution sheet), fills the guide, and lists the questions staff need to answer before building. Runs in the background for a few minutes — this returns as soon as it starts.",
      inputSchema: {
        attachment_ids: z.array(z.string()).describe("Ids of every read file on the page, logo included"),
        intake: z.object(IntakeSchema).optional().describe("The page's intake form plus anything the person told you in chat")
      }
    },
    async ({ attachment_ids, intake }) => {
      noteScope("uploaded")
      try {
        const entry = startDraft(user, attachment_ids, intake ?? {})
        touched.id = entry.id
        return textResult({ started: true, guide_id: entry.id, message: "The draft is running. It takes a few minutes; its questions will appear on the page." })
      } catch(error) {
        return fail(error, "benefits_guide_draft", { attachment_ids })
      }
    }
  )

  server.registerTool(
    "benefits_guide_status",
    {
      description: "Reads one of the person's guides: status, the open questions with any answers so far, flags left, discrepancies, what changed from last year, and warnings. Without guide_id, uses their most recent guide.",
      inputSchema: { guide_id: z.string().optional() }
    },
    async ({ guide_id }) => {
      noteScope("uploaded")
      const entry = guide_id ? getJob(guide_id) : listJobs().find((j) => j.created_by.sub === user.sub)
      if(!entry || entry.created_by.sub !== user.sub) return errorResult(new Error("No guide of yours was found."))
      touched.id = entry.id
      return textResult(summary(entry))
    }
  )

  server.registerTool(
    "benefits_guide_answer",
    {
      description: "Saves the person's answers to a guide's questions without building. Answers merge with what's saved; an empty string clears one.",
      inputSchema: {
        guide_id: z.string(),
        answers: z.record(z.string(), z.string()).describe("Question id (e.g. \"q3\") → the person's answer, in their words")
      }
    },
    async ({ guide_id, answers }) => {
      noteScope("uploaded")
      try {
        const entry = saveAnswers(user, guide_id, answers)
        touched.id = entry.id
        return textResult({ saved: true, open_questions: entry.questions.filter((q) => !q.answer).length })
      } catch(error) {
        return fail(error, "benefits_guide_answer", { guide_id })
      }
    }
  )

  server.registerTool(
    "benefits_guide_build",
    {
      description: "Builds (or rebuilds) the Word guide and the 2-page employee overview, applying any answers given here or saved before. Every question needs an answer first (\"leave it out\" is fine); the finished documents never show flags or notes. Runs in the background for a few minutes.",
      inputSchema: {
        guide_id: z.string(),
        answers: z.record(z.string(), z.string()).optional().describe("Any further answers to save first")
      }
    },
    async ({ guide_id, answers }) => {
      noteScope("uploaded")
      try {
        const entry = startBuild(user, guide_id, answers ?? {})
        touched.id = entry.id
        return textResult({ started: true, guide_id: entry.id, message: "The build is running. It takes a few minutes; both documents will appear on the page." })
      } catch(error) {
        return fail(error, "benefits_guide_build", { guide_id })
      }
    }
  )
}
