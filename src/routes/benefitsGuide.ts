import express, { Router } from "express"
import type { NextFunction, Request, Response } from "express"
import { readFileSync } from "node:fs"
import path from "node:path"
import * as z from "zod"
import auth0 from "../middleware/auth/auth0/index.js"
import asyncHandler from "../middleware/async/index.js"
import { IntakeSchema } from "../tools/benefitsGuide.js"
import { COMPLIANCE_NOTICE } from "../utils/benefitsGuideAnalysis.js"
import { runBenefitsGuideChatTurn } from "../utils/benefitsGuideChat.js"
import { GuideBusy, GuideRefused, MAX_NOTES_LENGTH, saveAnswers, startBuild, startDraft } from "../utils/benefitsGuideRun.js"
import {
  GUIDE_ROLES, attachmentFilePath, attachmentSummary, deleteAttachment, deleteJob, getJob, getOwnedAttachment, listJobs, makeReadable, reportPath,
  saveAttachment, updateAttachment, type GuideAttachment, type GuideEntry, type GuideIntake, type GuideRole
} from "../utils/benefitsGuideStore.js"
import { DocToolError } from "../utils/docToolClaude.js"
import { currentUser, viewerSub } from "../utils/docToolUser.js"
import { recordDownload } from "../utils/downloadLog.js"
import { PdfConverterUnavailableError, pdfForDocx } from "../utils/docxToPdf.js"
import { runReadOnlyQuery } from "../db.js"
import { systemEmployeeCondition } from "../utils/employeeClassification.js"
import { ErrorResponse, errorCause } from "../utils/errorResponse.js"
import { logger } from "../utils/logger.js"
import { readDocumentProfile } from "../utils/policyCheckAnalysis.js"
import { LOGO_ROLES, findEmployerLogo } from "../utils/benefitsGuideLogo.js"
import { readIntakeHints, suggestionsFor, type HintedAttachment, type IntakeHints } from "../utils/benefitsGuideIntake.js"
import { ACCEPTED_FILES_MESSAGE, sniffUpload, uploadExt } from "../utils/uploadNormalize.js"

// Employee Benefits Guide (Andrew, 2026-11-28) — the first tool on the Benefits page, from Patrick's
// employee-benefit-guide skill. Staff upload carrier documents (+ optional prior-year guide,
// contribution sheet, employer logo), fill the intake, draft, answer the draft's questions, build.
// Same contract shape as routes/coverageGap.ts; a run is a "guide" with a draft → built stage and
// two documents (guide + overview). Frontend: ui-agent, route benefits/benefits-guide.
export const router = Router()

const BASE = "/api/v1/boxwood-mcp/benefits-guide" as const
const DOCX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const MAX_CHAT_MESSAGE_LENGTH = 2000
const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024
const MAX_ATTACHMENTS_PER_TURN = 40
const NOT_FOUND = { error: "not_found", error_description: "This guide doesn't exist." }
const ATTACHMENT_NOT_FOUND = { error: "not_found", error_description: "This file doesn't exist." }

const validIds = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.length <= MAX_ATTACHMENTS_PER_TURN && ids.every((id) => typeof id === "string")
const Intake = z.object(IntakeSchema).strict().refine((i) => (i.notes?.length ?? 0) <= MAX_NOTES_LENGTH, { message: `notes must be ${ MAX_NOTES_LENGTH } characters or fewer` })
const Answers = z.record(z.string(), z.string())

function parseIntake(value: unknown): { ok: true; intake: GuideIntake } | { ok: false; message: string } {
  if(value === undefined || value === null) return { ok: true, intake: {} }
  const parsed = Intake.safeParse(value)
  return parsed.success ? { ok: true, intake: parsed.data } : { ok: false, message: `intake: ${ parsed.error.issues.map((i) => `${ i.path.join(".") || "intake" } ${ i.message }`).join("; ") }` }
}

// The intake goes back only to the guide's owner; `applied` is internal.
function publicEntry(entry: GuideEntry, viewer: string) {
  const { intake, questions, includes_notices, cause: _cause, ...rest } = entry
  return {
    ...rest,
    ...(entry.created_by.sub === viewer ? { intake } : {}),
    questions: questions.map(({ id, topic, question, answer }) => ({ id, topic, question, answer })),
    open_questions: questions.filter((q) => !q.answer).length,
    compliance_notice: includes_notices ? COMPLIANCE_NOTICE : ""
  }
}

function refusal(res: Response, error: unknown): boolean {
  if(error instanceof GuideBusy) {
    res.status(409).json({ error: "running", error_description: error.message })
    return true
  }
  if(error instanceof GuideRefused) {
    res.status(400).json({ error: "invalid_request", error_description: error.message })
    return true
  }
  return false
}

// ---------- Manifest ----------

router.get(`${ BASE }/manifest`, auth0, (req: Request, res: Response) => {
  const sub = viewerSub(req)
  const entries = listJobs()

  if(req.query.scope === "all") {
    const groups = new Map<string, { prepared_by: string | null; guides: ReturnType<typeof publicEntry>[] }>()
    for(const entry of entries) {
      const key = entry.prepared_by.toLowerCase()
      const group = groups.get(key) ?? { prepared_by: entry.prepared_by, guides: [] }
      group.guides.push(publicEntry(entry, sub))
      groups.set(key, group)
    }
    res.json({ viewer_sub: sub, groups: [...groups.values()].sort((a, b) => (a.prepared_by ?? "").localeCompare(b.prepared_by ?? "")) })
    return
  }

  res.json({ viewer_sub: sub, groups: [{ prepared_by: null, guides: entries.filter((e) => e.created_by.sub === sub).map((e) => publicEntry(e, sub)) }] })
})

// ---------- Guides ----------

router.post(`${ BASE }/guides`, auth0, asyncHandler(async(req: Request, res: Response) => {
  const { attachment_ids, intake } = req.body ?? {}
  if(!validIds(attachment_ids)) {
    res.status(400).json({ error: "invalid_request", error_description: `attachment_ids must be an array of at most ${ MAX_ATTACHMENTS_PER_TURN } ids` })
    return
  }
  const parsed = parseIntake(intake)
  if(!parsed.ok) {
    res.status(400).json({ error: "invalid_request", error_description: parsed.message })
    return
  }
  const user = await currentUser(req)
  try {
    res.status(202).json(publicEntry(startDraft(user, attachment_ids, parsed.intake), user.sub))
  } catch(error) {
    if(!refusal(res, error)) throw error
  }
}))

router.patch(`${ BASE }/guides/:id/answers`, auth0, asyncHandler(async(req: Request<{ id: string }>, res: Response) => {
  const answers = Answers.safeParse(req.body?.answers)
  if(!answers.success) {
    res.status(400).json({ error: "invalid_request", error_description: "answers must be an object of question id → text" })
    return
  }
  const user = await currentUser(req)
  if(!getJob(req.params.id)) {
    res.status(404).json(NOT_FOUND)
    return
  }
  try {
    res.status(200).json(publicEntry(saveAnswers(user, req.params.id, answers.data), user.sub))
  } catch(error) {
    if(!refusal(res, error)) throw error
  }
}))

router.post(`${ BASE }/guides/:id/build`, auth0, asyncHandler(async(req: Request<{ id: string }>, res: Response) => {
  const answers = Answers.safeParse(req.body?.answers ?? {})
  if(!answers.success) {
    res.status(400).json({ error: "invalid_request", error_description: "answers must be an object of question id → text" })
    return
  }
  const user = await currentUser(req)
  if(!getJob(req.params.id)) {
    res.status(404).json(NOT_FOUND)
    return
  }
  try {
    res.status(202).json(publicEntry(startBuild(user, req.params.id, answers.data), user.sub))
  } catch(error) {
    if(!refusal(res, error)) throw error
  }
}))

router.delete(`${ BASE }/guides/:id`, auth0, (req: Request<{ id: string }>, res: Response) => {
  const entry = getJob(req.params.id)
  if(!entry) {
    res.status(404).json(NOT_FOUND)
    return
  }
  if(entry.created_by.sub !== viewerSub(req)) {
    res.status(403).json({ error: "forbidden", error_description: "Only the person who made this guide can delete it." })
    return
  }
  deleteJob(entry)
  res.status(200).json({ id: entry.id })
})

// ---------- Files ----------

router.get(`${ BASE }/files/:filename`, auth0, (req: Request<{ filename: string }>, res: Response) => {
  const filePath = reportPath(req.params.filename)
  if(!filePath) {
    res.status(404).json(NOT_FOUND)
    return
  }
  res.setHeader("Content-Type", DOCX_MIME_TYPE)
  res.setHeader("Content-Disposition", `attachment; filename="${ req.params.filename }"`)
  res.send(readFileSync(filePath))
  recordDownload(req, "benefits-guide", req.params.filename)
})

router.get(`${ BASE }/files/:filename/pdf`, auth0, asyncHandler(async(req: Request<{ filename: string }>, res: Response) => {
  const filePath = reportPath(req.params.filename)
  if(!filePath) {
    res.status(404).json(NOT_FOUND)
    return
  }
  try {
    const pdf = await pdfForDocx(filePath)
    res.setHeader("Content-Type", "application/pdf")
    res.setHeader("Content-Disposition", `attachment; filename="${ pdf.filename }"`)
    res.send(pdf.buffer)
    recordDownload(req, "benefits-guide", pdf.filename)
  } catch(err) {
    if(err instanceof PdfConverterUnavailableError) {
      res.status(503).json({ error: "converter_unavailable", error_description: err.message })
      return
    }
    throw err
  }
}))

// ---------- Attachments ----------

async function readProfile(record: GuideAttachment): Promise<void> {
  try {
    // The original goes once the file is made readable; Word/Excel images only exist in it.
    const original = LOGO_ROLES.includes(record.role) ? readFileSync(attachmentFilePath(record)) : null
    const { record: ready, doc } = await makeReadable(record)
    // The form pre-fill read runs beside the profile; if it fails, the file is still usable.
    const [profile, intake_hints] = await Promise.all([
      readDocumentProfile(doc, ready.filename),
      readIntakeHints(doc, ready.filename, record.role).catch((err: unknown): IntakeHints => {
        logger.warn({ err, attachment: record.id }, "benefits_guide intake hints failed")
        return {}
      })
    ])
    const foundLogo = original ? await saveFoundLogo(original, ready, intake_hints.employer_name ?? profile.named_insured ?? undefined) : null
    const latest = getOwnedAttachment(record.id, record.owner_sub) ?? ready
    const done: HintedAttachment = { ...latest, status: "done", profile, intake_hints, ...(foundLogo ? { found_logo_id: foundLogo } : {}) }
    updateAttachment(done)
  } catch(error) {
    logger.error({ err: error, attachment: record.id }, "benefits_guide attachment read failed")
    const message = error instanceof DocToolError ? error.message : "Something went wrong reading this file. Try uploading it again."
    const latest = getOwnedAttachment(record.id, record.owner_sub) ?? record
    updateAttachment({ ...latest, status: "error", error: message, cause: errorCause(error) })
  }
}

// Looks for the employer's logo in last year's guide or the contribution sheet and, if a usable one
// is there, saves it as a logo attachment of its own (benefitsGuideLogo.ts). Never fails the file.
async function saveFoundLogo(original: Buffer, source: GuideAttachment, employerName: string | undefined): Promise<string | null> {
  try {
    const found = await findEmployerLogo(original, source.role, employerName)
    if(!found) return null
    const base = source.filename.replace(/\.[^.]+$/, "")
    const logo = saveAttachment(found.data, `Logo from ${ base }.${ found.ext }`, "logo", source.owner_sub, found.ext)
    const saved: HintedAttachment = { ...logo, status: "done", found_in: { attachment_id: source.id, filename: source.filename } }
    updateAttachment(saved)
    logger.info({ source: source.id, logo: logo.id, reason: found.reason }, "benefits_guide: logo found in upload")
    return logo.id
  } catch(err) {
    logger.warn({ err, attachment: source.id }, "benefits_guide: logo search failed")
    return null
  }
}

// Raw body (any Content-Type); the original filename comes in ?name=, the drop zone in ?role=.
// A logo stays the image it is (no first read); everything else is read like the other tools' uploads.
router.post(
  `${ BASE }/attachments`,
  auth0,
  express.raw({ type: () => true, limit: MAX_ATTACHMENT_BYTES }),
  asyncHandler(async(req: Request<unknown, unknown, Buffer, { name?: string; role?: string }>, res: Response) => {
    const role = req.query.role as GuideRole
    if(!GUIDE_ROLES.includes(role)) {
      res.status(400).json({ error: "invalid_request", error_description: `role must be one of ${ GUIDE_ROLES.join(", ") }` })
      return
    }
    const sub = viewerSub(req)
    const file = req.body
    const kind = Buffer.isBuffer(file) ? sniffUpload(file) : null
    if(role === "logo" && kind !== "png" && kind !== "jpeg") {
      res.status(415).json({ error: "invalid_file", error_description: "Upload the logo as a PNG or JPEG image." })
      return
    }
    if(!kind) {
      res.status(400).json({ error: "invalid_file", error_description: ACCEPTED_FILES_MESSAGE })
      return
    }

    const name = typeof req.query.name === "string" && req.query.name.trim() ? path.basename(req.query.name.trim()) : `upload.${ uploadExt(kind) }`
    const record = saveAttachment(file, name, role, sub, uploadExt(kind))
    if(role === "logo") {
      res.status(202).json(attachmentSummary(updateAttachment({ ...record, status: "done" })))
      return
    }
    void readProfile(record)
    res.status(202).json(attachmentSummary(record))
  })
)

// A logo found inside last year's guide (preferred) or the contribution sheet, if it still exists.
function logoSuggestion(attachments: HintedAttachment[], sub: string) {
  const sources = [...attachments].filter((a) => a.found_logo_id).sort((a, b) => (a.role === "prior_guide" ? 0 : 1) - (b.role === "prior_guide" ? 0 : 1))
  for(const source of sources) {
    const logo = getOwnedAttachment(source.found_logo_id!, sub)
    if(logo) return { logo: { attachment_id: logo.id, filename: logo.filename, source: { attachment_id: source.id, filename: source.filename, role: source.role } } }
  }
  return {}
}

// Suggested intake values from the uploads' quick reads (benefitsGuideIntake.ts), one per field with
// the file it came from. `reading` counts files still being read, so the page knows to ask again.
router.get(`${ BASE }/intake-suggestions`, auth0, (req: Request<unknown, unknown, unknown, { ids?: string }>, res: Response) => {
  const sub = viewerSub(req)
  const ids = typeof req.query.ids === "string" ? req.query.ids.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 50) : []
  const attachments = ids.map((id) => getOwnedAttachment(id, sub)).filter((a): a is GuideAttachment => a !== null)
  const done = attachments.filter((a) => a.status === "done")
  res.json({
    suggestions: suggestionsFor(done),
    ...logoSuggestion(done, sub),
    reading: attachments.filter((a) => a.status === "processing").length
  })
})

// Active Boxwood staff for the page's Boxwood contact picker (Andrew, 2026-11-30), from AMS360's
// afw_employee: status 'A' only (I/D are former staff, S third-party services), minus AMS360's own
// built-in accounts, and only people with an email, since a guide contact without one is no use.
// `me` is the signed-in user's empcode, matched on email, so the page can preselect them.
router.get(`${ BASE }/boxwood-staff`, auth0, asyncHandler(async(req: Request, res: Response) => {
  const [rows, user] = await Promise.all([
    runReadOnlyQuery(`
      SELECT e.empcode, e.firstname, e.lastname, e.title, e.email, COALESCE(e.busfullphone, e.mobilefullphone) AS phone
      FROM afw_employee e
      WHERE e.status = 'A' AND NOT ${ systemEmployeeCondition("e") } AND NULLIF(trim(e.email), '') IS NOT NULL
      ORDER BY lower(e.lastname), lower(e.firstname)`),
    currentUser(req)
  ])
  const clean = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null
  const staff = rows.map((r) => ({
    empcode: String(r.empcode),
    name: [clean(r.firstname), clean(r.lastname)].filter(Boolean).join(" "),
    title: clean(r.title),
    phone: clean(r.phone),
    email: String(r.email).trim()
  }))
  const email = user.email.trim().toLowerCase()
  res.json({ staff, me: email ? staff.find((s) => s.email.toLowerCase() === email)?.empcode ?? null : null })
}))

router.get(`${ BASE }/attachments/:id`, auth0, (req: Request<{ id: string }>, res: Response) => {
  const record = getOwnedAttachment(req.params.id, viewerSub(req))
  if(!record) {
    res.status(404).json(ATTACHMENT_NOT_FOUND)
    return
  }
  res.json(attachmentSummary(record))
})

router.delete(`${ BASE }/attachments/:id`, auth0, (req: Request<{ id: string }>, res: Response) => {
  const record = getOwnedAttachment(req.params.id, viewerSub(req))
  if(!record) {
    res.status(404).json(ATTACHMENT_NOT_FOUND)
    return
  }
  if(record.job_id) {
    res.status(409).json({ error: "in_use", error_description: "This file is part of a guide; delete the guide to remove it." })
    return
  }
  deleteAttachment(record.id)
  res.status(204).end()
})

// ---------- Chat ----------

router.post(`${ BASE }/chat`, auth0, asyncHandler(async(req: Request, res: Response, next: NextFunction) => {
  const { message, session_id, attachment_ids = [], intake } = req.body ?? {}
  if(typeof message !== "string" || !message.trim() || message.length > MAX_CHAT_MESSAGE_LENGTH) {
    return next(new ErrorResponse(`message is required and must be ${ MAX_CHAT_MESSAGE_LENGTH } characters or fewer`, 400))
  }
  if(session_id !== undefined && typeof session_id !== "string") return next(new ErrorResponse("session_id must be a string", 400))
  if(!validIds(attachment_ids)) return next(new ErrorResponse(`attachment_ids must be an array of at most ${ MAX_ATTACHMENTS_PER_TURN } ids`, 400))
  const parsed = parseIntake(intake)
  if(!parsed.ok) return next(new ErrorResponse(parsed.message, 400))

  const user = await currentUser(req)
  const attachments = attachment_ids.map((id) => getOwnedAttachment(id, user.sub)).filter((a): a is GuideAttachment => a !== null && !a.job_id)
  const started = Date.now()
  const turn = await runBenefitsGuideChatTurn(message.trim(), session_id, user, attachments, parsed.intake)
  logger.info({ sub: user.sub, session_id: turn.sessionId, tool_calls: turn.toolCalls.map((c) => c.name), ms: Date.now() - started }, "[benefits_guide_chat] turn finished")
  res.status(200).json({ reply: turn.reply, session_id: turn.sessionId, tool_calls: turn.toolCalls, guide_id: turn.guideId })
}))
