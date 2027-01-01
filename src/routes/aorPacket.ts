import express, { Router } from "express"
import type { NextFunction, Request, Response } from "express"
import { readFileSync } from "node:fs"
import path from "node:path"
import auth0 from "../middleware/auth/auth0/index.js"
import asyncHandler from "../middleware/async/index.js"
import { runAorPacketChatTurn } from "../utils/aorPacketChat.js"
import { PacketBusy, PacketRefused, PacketStale, buildPacket, carrierNotes, needsRebuild, saveDetails, startDraft } from "../utils/aorPacketRun.js"
import {
  DetailsSchema, SCENARIOS, attachmentSummary, deleteAttachment, deleteJob, documentFor, getJob, getOwnedAttachment, listJobs, makeReadable,
  reportPath, reportSize, saveAttachment, updateAttachment, type PacketAttachment, type PacketDetails, type PacketEntry, type Scenario
} from "../utils/aorPacketStore.js"
import { DocToolError } from "../utils/docToolClaude.js"
import { currentUser, viewerSub } from "../utils/docToolUser.js"
import { PdfConverterUnavailableError, pdfForDocx } from "../utils/docxToPdf.js"
import { recordDownload } from "../utils/downloadLog.js"
import { ErrorResponse, errorCause } from "../utils/errorResponse.js"
import { logger } from "../utils/logger.js"
import { readDocumentProfile } from "../utils/policyCheckAnalysis.js"
import { ACCEPTED_FILES_MESSAGE, sniffUpload, uploadExt } from "../utils/uploadNormalize.js"

// AOR Packet page (Andrew, 2026-12-29) — Commercial tools, from Patrick's boxwood-aor-packet skill.
// Staff upload another agency's policies or quotes, review the details read from them, and build the
// Agent of Record packet the client signs. Same contract shape as routes/benefitsGuide.ts, with an
// editable details form in place of questions. Frontend: ui-agent, route commercial/aor-packet.
export const router = Router()

const BASE = "/api/v1/boxwood-mcp/aor-packet" as const
const DOCX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const MAX_CHAT_MESSAGE_LENGTH = 2000
const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024
const MAX_ATTACHMENTS_PER_TURN = 20
const NOT_FOUND = { error: "not_found", error_description: "This AOR packet doesn't exist." }
const ATTACHMENT_NOT_FOUND = { error: "not_found", error_description: "This file doesn't exist." }

const validIds = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.length <= MAX_ATTACHMENTS_PER_TURN && ids.every((id) => typeof id === "string")

// The details go back only to the packet's owner; colleagues see the list and the documents.
function publicEntry(entry: PacketEntry, viewer: string) {
  const { details, built_from: _built, builds: _builds, files: _files, review_notes, blanks, documents, cause: _cause, ...rest } = entry
  const own = entry.created_by.sub === viewer
  return {
    ...rest,
    ...(own && details ? { details } : {}),
    review_notes: own ? review_notes : [],
    carrier_notes: own ? carrierNotes(details) : [],
    blanks: own ? blanks : [],
    needs_rebuild: needsRebuild(entry),
    documents: documents.map((d) => ({ ...d, sizeBytes: reportSize(d.filename) }))
  }
}

function refusal(res: Response, error: unknown): boolean {
  if(error instanceof PacketStale) {
    res.status(409).json({ error: "stale", error_description: error.message })
    return true
  }
  if(error instanceof PacketBusy) {
    res.status(409).json({ error: "running", error_description: error.message })
    return true
  }
  if(error instanceof PacketRefused) {
    res.status(400).json({ error: "invalid_request", error_description: error.message })
    return true
  }
  return false
}

// Answers the request and returns null when the body isn't valid details.
function parseDetails(res: Response, value: unknown): PacketDetails | null {
  const parsed = DetailsSchema.safeParse(value)
  if(parsed.success) return parsed.data
  res.status(400).json({ error: "invalid_request", error_description: `details: ${ parsed.error.issues.slice(0, 5).map((i) => `${ i.path.join(".") } ${ i.message }`).join("; ") }` })
  return null
}

// The details_version the page's edits started from; left out, the save isn't checked.
const baseVersion = (req: Request<{ id: string }>): number | undefined => (Number.isInteger(req.body?.base_version) ? req.body.base_version : undefined)

// Answers the request and returns false unless the packet exists and is the viewer's.
function ownsPacket(req: Request<{ id: string }>, res: Response): boolean {
  const entry = getJob(req.params.id)
  if(!entry) {
    res.status(404).json(NOT_FOUND)
    return false
  }
  if(entry.created_by.sub !== viewerSub(req)) {
    res.status(403).json({ error: "forbidden", error_description: "Only the person who made this AOR packet can change it." })
    return false
  }
  return true
}

// ---------- Manifest ----------

router.get(`${ BASE }/manifest`, auth0, (req: Request, res: Response) => {
  const sub = viewerSub(req)
  const entries = listJobs()

  if(req.query.scope === "all") {
    const groups = new Map<string, { prepared_by: string | null; packets: ReturnType<typeof publicEntry>[] }>()
    for(const entry of entries) {
      const key = entry.prepared_by.toLowerCase()
      const group = groups.get(key) ?? { prepared_by: entry.prepared_by, packets: [] }
      group.packets.push(publicEntry(entry, sub))
      groups.set(key, group)
    }
    res.json({ viewer_sub: sub, groups: [...groups.values()].sort((a, b) => (a.prepared_by ?? "").localeCompare(b.prepared_by ?? "")) })
    return
  }

  res.json({ viewer_sub: sub, groups: [{ prepared_by: null, packets: entries.filter((e) => e.created_by.sub === sub).map((e) => publicEntry(e, sub)) }] })
})

// ---------- Packets ----------

router.post(`${ BASE }/packets`, auth0, asyncHandler(async(req: Request, res: Response) => {
  const { attachment_ids, scenario, effective_date } = req.body ?? {}
  if(!validIds(attachment_ids)) {
    res.status(400).json({ error: "invalid_request", error_description: `attachment_ids must be an array of at most ${ MAX_ATTACHMENTS_PER_TURN } ids` })
    return
  }
  if(scenario && !SCENARIOS.includes(scenario as Scenario)) {
    res.status(400).json({ error: "invalid_request", error_description: `scenario must be one of ${ SCENARIOS.join(", ") }` })
    return
  }
  const user = await currentUser(req)
  try {
    const entry = startDraft(user, attachment_ids, { scenario: scenario || null, effectiveDate: typeof effective_date === "string" ? effective_date : undefined })
    res.status(202).json(publicEntry(entry, user.sub))
  } catch(error) {
    if(!refusal(res, error)) throw error
  }
}))

router.get(`${ BASE }/packets/:id`, auth0, (req: Request<{ id: string }>, res: Response) => {
  const entry = getJob(req.params.id)
  if(!entry) {
    res.status(404).json(NOT_FOUND)
    return
  }
  res.json(publicEntry(entry, viewerSub(req)))
})

router.put(`${ BASE }/packets/:id/details`, auth0, asyncHandler(async(req: Request<{ id: string }>, res: Response) => {
  if(!ownsPacket(req, res)) return
  const details = parseDetails(res, req.body?.details)
  if(!details) return
  const user = await currentUser(req)
  try {
    res.json(publicEntry(saveDetails(user, req.params.id, details, baseVersion(req)), user.sub))
  } catch(error) {
    if(!refusal(res, error)) throw error
  }
}))

router.post(`${ BASE }/packets/:id/build`, auth0, asyncHandler(async(req: Request<{ id: string }>, res: Response) => {
  if(!ownsPacket(req, res)) return
  const given = req.body?.details === undefined ? undefined : parseDetails(res, req.body.details)
  if(given === null) return
  const user = await currentUser(req)
  try {
    res.json(publicEntry(await buildPacket(user, req.params.id, given, baseVersion(req)), user.sub))
  } catch(error) {
    if(!refusal(res, error)) throw error
  }
}))

router.delete(`${ BASE }/packets/:id`, auth0, (req: Request<{ id: string }>, res: Response) => {
  if(!ownsPacket(req, res)) return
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
  res.setHeader("Content-Type", filePath.endsWith(".pdf") ? "application/pdf" : DOCX_MIME_TYPE)
  res.setHeader("Content-Disposition", `attachment; filename="${ req.params.filename }"`)
  res.send(readFileSync(filePath))
  recordDownload(req, "aor-packet", req.params.filename)
})

// A Word letter as a PDF. The acknowledgment is Word only, by Patrick's rule.
router.get(`${ BASE }/files/:filename/pdf`, auth0, asyncHandler(async(req: Request<{ filename: string }>, res: Response) => {
  const filePath = reportPath(req.params.filename)
  if(!filePath || !filePath.endsWith(".docx")) {
    res.status(404).json(NOT_FOUND)
    return
  }
  if(!documentFor(req.params.filename)?.formats.includes("pdf")) {
    res.status(400).json({ error: "word_only", error_description: "The acknowledgment letter is a Word document only, so it can be edited before signing." })
    return
  }
  try {
    const pdf = await pdfForDocx(filePath)
    res.setHeader("Content-Type", "application/pdf")
    res.setHeader("Content-Disposition", `attachment; filename="${ pdf.filename }"`)
    res.send(pdf.buffer)
    recordDownload(req, "aor-packet", pdf.filename)
  } catch(err) {
    if(err instanceof PdfConverterUnavailableError) {
      res.status(503).json({ error: "converter_unavailable", error_description: err.message })
      return
    }
    throw err
  }
}))

// ---------- Attachments ----------

async function readProfile(record: PacketAttachment): Promise<void> {
  try {
    const { record: ready, doc } = await makeReadable(record)
    const profile = await readDocumentProfile(doc, ready.filename)
    updateAttachment({ ...ready, status: "done", profile })
  } catch(error) {
    logger.error({ err: error, attachment: record.id }, "aor_packet attachment read failed")
    const message = error instanceof DocToolError ? error.message : "Something went wrong reading this file. Try uploading it again."
    const latest = getOwnedAttachment(record.id, record.owner_sub) ?? record
    updateAttachment({ ...latest, status: "error", error: message, cause: errorCause(error) })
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
    const record = saveAttachment(file, name, "policy", sub, uploadExt(kind))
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
    res.status(409).json({ error: "in_use", error_description: "This file is part of an AOR packet; delete the packet to remove it." })
    return
  }
  deleteAttachment(record.id)
  res.status(204).end()
})

// ---------- Chat ----------

router.post(`${ BASE }/chat`, auth0, asyncHandler(async(req: Request, res: Response, next: NextFunction) => {
  const { message, session_id, attachment_ids = [], open_packet_ids = [] } = req.body ?? {}
  if(typeof message !== "string" || !message.trim() || message.length > MAX_CHAT_MESSAGE_LENGTH) {
    return next(new ErrorResponse(`message is required and must be ${ MAX_CHAT_MESSAGE_LENGTH } characters or fewer`, 400))
  }
  if(session_id !== undefined && typeof session_id !== "string") return next(new ErrorResponse("session_id must be a string", 400))
  if(!validIds(attachment_ids)) return next(new ErrorResponse(`attachment_ids must be an array of at most ${ MAX_ATTACHMENTS_PER_TURN } ids`, 400))
  if(!validIds(open_packet_ids)) return next(new ErrorResponse(`open_packet_ids must be an array of at most ${ MAX_ATTACHMENTS_PER_TURN } ids`, 400))

  const user = await currentUser(req)
  const open = [...new Set(open_packet_ids)].map((id) => getJob(id)).filter((p): p is PacketEntry => p !== null && p.created_by.sub === user.sub)
  const attachments = attachment_ids.map((id) => getOwnedAttachment(id, user.sub)).filter((a): a is PacketAttachment => a !== null && !a.job_id)
  const started = Date.now()
  const turn = await runAorPacketChatTurn(message.trim(), session_id, user, attachments, open)
  logger.info({ sub: user.sub, session_id: turn.sessionId, tool_calls: turn.toolCalls.map((c) => c.name), ms: Date.now() - started }, "[aor_packet_chat] turn finished")
  res.status(200).json({ reply: turn.reply, session_id: turn.sessionId, tool_calls: turn.toolCalls, packet_id: turn.packetId })
}))
