import express, { Router } from "express"
import type { NextFunction, Request, Response } from "express"
import { readFileSync } from "node:fs"
import path from "node:path"
import auth0 from "../middleware/auth/auth0/index.js"
import asyncHandler from "../middleware/async/index.js"
import { runPremiumAuditChatTurn } from "../utils/premiumAuditChat.js"
import { AuditBusy, AuditRefused, AuditStale, buildAudit, needsRebuild, saveDetails, startDraft } from "../utils/premiumAuditRun.js"
import {
  DetailsSchema, attachmentSummary, deleteAttachment, deleteJob, getJob, getOwnedAttachment, listJobs, makeReadable,
  reportPath, reportSize, saveAttachment, updateAttachment, type AuditAttachment, type AuditDetails, type AuditEntry
} from "../utils/premiumAuditStore.js"
import { DocToolError } from "../utils/docToolClaude.js"
import { currentUser, viewerSub } from "../utils/docToolUser.js"
import { PdfConverterUnavailableError, pdfForDocx } from "../utils/docxToPdf.js"
import { recordDownload } from "../utils/downloadLog.js"
import { ErrorResponse, errorCause } from "../utils/errorResponse.js"
import { logger } from "../utils/logger.js"
import { auditIssues, auditWarnings, netChange, premiumChange } from "../utils/premiumAuditFigures.js"
import { readDocumentProfile } from "../utils/policyCheckAnalysis.js"
import { ACCEPTED_FILES_MESSAGE, sniffUpload, uploadExt } from "../utils/uploadNormalize.js"

// Premium Audit page (Andrew, 2026-12-30): Commercial tools, from Patrick's premium-audit-summary skill.
// Staff upload a carrier's finished premium audit, review the figures read from it, and build the Word
// document that explains the result to the client. Same contract shape as routes/aorPacket.ts, with one
// document per audit. Frontend: ui-agent, route commercial/premium-audit.
export const router = Router()

const BASE = "/api/v1/boxwood-mcp/premium-audit" as const
const DOCX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const MAX_CHAT_MESSAGE_LENGTH = 2000
const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024
const MAX_ATTACHMENTS_PER_TURN = 20
const NOT_FOUND = { error: "not_found", error_description: "This premium audit doesn't exist." }
const ATTACHMENT_NOT_FOUND = { error: "not_found", error_description: "This file doesn't exist." }

const validIds = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.length <= MAX_ATTACHMENTS_PER_TURN && ids.every((id) => typeof id === "string")

// The details go back only to the audit's owner; colleagues see the list and the documents.
function publicEntry(entry: AuditEntry, viewer: string) {
  const { details, drafted, built_from, builds: _builds, files: _files, filename, review_notes, cause: _cause, ...rest } = entry
  const own = entry.created_by.sub === viewer
  // What the document says, not unbuilt edits to it.
  const built = built_from ? JSON.parse(built_from) as AuditDetails : null
  return {
    ...rest,
    ...(own && details ? { details } : {}),
    review_notes: own ? review_notes : [],
    // `line` is the position in details.lines, null for the audit as a whole.
    issues: own && details ? auditIssues(details) : [],
    warnings: own && details ? auditWarnings(details, drafted) : [],
    needs_rebuild: needsRebuild(entry),
    document: filename && built ? {
      filename, sizeBytes: reportSize(filename), policy_term: built.policy_term, net_change: netChange(built),
      lines: built.lines.map((l) => ({ lob: l.lob, carrier: l.carrier, change: premiumChange(l) }))
    } : null
  }
}

function refusal(res: Response, error: unknown): boolean {
  if(error instanceof AuditStale) {
    res.status(409).json({ error: "stale", error_description: error.message })
    return true
  }
  if(error instanceof AuditBusy) {
    res.status(409).json({ error: "running", error_description: error.message })
    return true
  }
  if(error instanceof AuditRefused) {
    res.status(400).json({ error: "invalid_request", error_description: error.message })
    return true
  }
  return false
}

// Answers the request and returns null when the body isn't valid details.
function parseDetails(res: Response, value: unknown): AuditDetails | null {
  const parsed = DetailsSchema.safeParse(value)
  if(parsed.success) return parsed.data
  res.status(400).json({ error: "invalid_request", error_description: `details: ${ parsed.error.issues.slice(0, 5).map((i) => `${ i.path.join(".") } ${ i.message }`).join("; ") }` })
  return null
}

// The details_version the page's edits started from; left out, the save isn't checked.
const baseVersion = (req: Request<{ id: string }>): number | undefined => (Number.isInteger(req.body?.base_version) ? req.body.base_version : undefined)

// Answers the request and returns false unless the audit exists and is the viewer's.
function ownsAudit(req: Request<{ id: string }>, res: Response): boolean {
  const entry = getJob(req.params.id)
  if(!entry) {
    res.status(404).json(NOT_FOUND)
    return false
  }
  if(entry.created_by.sub !== viewerSub(req)) {
    res.status(403).json({ error: "forbidden", error_description: "Only the person who made this premium audit can change it." })
    return false
  }
  return true
}

// ---------- Manifest ----------

router.get(`${ BASE }/manifest`, auth0, (req: Request, res: Response) => {
  const sub = viewerSub(req)
  const entries = listJobs()

  if(req.query.scope === "all") {
    const groups = new Map<string, { prepared_by: string | null; audits: ReturnType<typeof publicEntry>[] }>()
    for(const entry of entries) {
      const key = entry.prepared_by.toLowerCase()
      const group = groups.get(key) ?? { prepared_by: entry.prepared_by, audits: [] }
      group.audits.push(publicEntry(entry, sub))
      groups.set(key, group)
    }
    res.json({ viewer_sub: sub, groups: [...groups.values()].sort((a, b) => (a.prepared_by ?? "").localeCompare(b.prepared_by ?? "")) })
    return
  }

  res.json({ viewer_sub: sub, groups: [{ prepared_by: null, audits: entries.filter((e) => e.created_by.sub === sub).map((e) => publicEntry(e, sub)) }] })
})

// ---------- Audits ----------

router.post(`${ BASE }/audits`, auth0, asyncHandler(async(req: Request, res: Response) => {
  const { attachment_ids } = req.body ?? {}
  if(!validIds(attachment_ids)) {
    res.status(400).json({ error: "invalid_request", error_description: `attachment_ids must be an array of at most ${ MAX_ATTACHMENTS_PER_TURN } ids` })
    return
  }
  const user = await currentUser(req)
  try {
    const entry = startDraft(user, attachment_ids)
    res.status(202).json(publicEntry(entry, user.sub))
  } catch(error) {
    if(!refusal(res, error)) throw error
  }
}))

router.get(`${ BASE }/audits/:id`, auth0, (req: Request<{ id: string }>, res: Response) => {
  const entry = getJob(req.params.id)
  if(!entry) {
    res.status(404).json(NOT_FOUND)
    return
  }
  res.json(publicEntry(entry, viewerSub(req)))
})

router.put(`${ BASE }/audits/:id/details`, auth0, asyncHandler(async(req: Request<{ id: string }>, res: Response) => {
  if(!ownsAudit(req, res)) return
  const details = parseDetails(res, req.body?.details)
  if(!details) return
  const user = await currentUser(req)
  try {
    res.json(publicEntry(saveDetails(user, req.params.id, details, baseVersion(req)), user.sub))
  } catch(error) {
    if(!refusal(res, error)) throw error
  }
}))

router.post(`${ BASE }/audits/:id/build`, auth0, asyncHandler(async(req: Request<{ id: string }>, res: Response) => {
  if(!ownsAudit(req, res)) return
  const given = req.body?.details === undefined ? undefined : parseDetails(res, req.body.details)
  if(given === null) return
  const user = await currentUser(req)
  try {
    res.json(publicEntry(await buildAudit(user, req.params.id, given, baseVersion(req)), user.sub))
  } catch(error) {
    if(!refusal(res, error)) throw error
  }
}))

router.delete(`${ BASE }/audits/:id`, auth0, (req: Request<{ id: string }>, res: Response) => {
  if(!ownsAudit(req, res)) return
  deleteJob(getJob(req.params.id)!)
  res.status(200).json({ id: req.params.id })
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
  recordDownload(req, "premium-audit", req.params.filename)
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
    recordDownload(req, "premium-audit", pdf.filename)
  } catch(err) {
    if(err instanceof PdfConverterUnavailableError) {
      res.status(503).json({ error: "converter_unavailable", error_description: err.message })
      return
    }
    throw err
  }
}))

// ---------- Attachments ----------

async function readProfile(record: AuditAttachment): Promise<void> {
  // Null once the file is removed from the page; writing it back would bring it back without its file.
  const current = () => getOwnedAttachment(record.id, record.owner_sub)
  try {
    const { record: ready, doc } = await makeReadable(record)
    const profile = await readDocumentProfile(doc, ready.filename)
    if(current()) updateAttachment({ ...ready, status: "done", profile })
  } catch(error) {
    logger.error({ err: error, attachment: record.id }, "premium_audit attachment read failed")
    const message = error instanceof DocToolError ? error.message : "Something went wrong reading this file. Try uploading it again."
    const latest = current()
    if(latest) updateAttachment({ ...latest, status: "error", error: message, cause: errorCause(error) })
  }
}

// Raw body (any Content-Type); the original filename comes in ?name=. One drop zone, so no ?role=.
router.post(
  `${ BASE }/attachments`,
  auth0,
  express.raw({ type: () => true, limit: MAX_ATTACHMENT_BYTES }),
  asyncHandler(async(req: Request<unknown, unknown, Buffer, { name?: string }>, res: Response) => {
    const sub = viewerSub(req)
    const file = req.body
    const kind = Buffer.isBuffer(file) ? sniffUpload(file) : null
    if(!kind) {
      res.status(400).json({ error: "invalid_file", error_description: ACCEPTED_FILES_MESSAGE })
      return
    }

    const name = typeof req.query.name === "string" && req.query.name.trim() ? path.basename(req.query.name.trim()) : `upload.${ uploadExt(kind) }`
    const record = saveAttachment(file, name, "audit", sub, uploadExt(kind))
    void readProfile(record)
    res.status(202).json(attachmentSummary(record))
  })
)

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
    res.status(409).json({ error: "in_use", error_description: "This file is part of a premium audit; delete the audit to remove it." })
    return
  }
  deleteAttachment(record.id)
  res.status(204).end()
})

// ---------- Chat ----------

router.post(`${ BASE }/chat`, auth0, asyncHandler(async(req: Request, res: Response, next: NextFunction) => {
  const { message, session_id, attachment_ids = [], open_audit_ids = [] } = req.body ?? {}
  if(typeof message !== "string" || !message.trim() || message.length > MAX_CHAT_MESSAGE_LENGTH) {
    return next(new ErrorResponse(`message is required and must be ${ MAX_CHAT_MESSAGE_LENGTH } characters or fewer`, 400))
  }
  if(session_id !== undefined && typeof session_id !== "string") return next(new ErrorResponse("session_id must be a string", 400))
  if(!validIds(attachment_ids)) return next(new ErrorResponse(`attachment_ids must be an array of at most ${ MAX_ATTACHMENTS_PER_TURN } ids`, 400))
  if(!validIds(open_audit_ids)) return next(new ErrorResponse(`open_audit_ids must be an array of at most ${ MAX_ATTACHMENTS_PER_TURN } ids`, 400))

  const user = await currentUser(req)
  const open = [...new Set(open_audit_ids)].map((id) => getJob(id)).filter((p): p is AuditEntry => p !== null && p.created_by.sub === user.sub)
  const attachments = attachment_ids.map((id) => getOwnedAttachment(id, user.sub)).filter((a): a is AuditAttachment => a !== null && !a.job_id)
  const started = Date.now()
  const turn = await runPremiumAuditChatTurn(message.trim(), session_id, user, attachments, open)
  logger.info({ sub: user.sub, session_id: turn.sessionId, tool_calls: turn.toolCalls.map((c) => c.name), ms: Date.now() - started }, "[premium_audit_chat] turn finished")
  res.status(200).json({ reply: turn.reply, session_id: turn.sessionId, tool_calls: turn.toolCalls, audit_id: turn.auditId })
}))
