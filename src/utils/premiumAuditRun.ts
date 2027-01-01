import { sanitizeForFilename } from "./docArchive.js"
import { DocToolError, MAX_TOTAL_PAGES } from "./docToolClaude.js"
import { logger } from "./logger.js"
import { buildPremiumAuditDoc } from "./premiumAuditDoc.js"
import { auditIssues, type AuditCheck } from "./premiumAuditFigures.js"
import { readAuditDetails } from "./premiumAuditRead.js"
import {
  createJob, finishRunning, getJob, getOwnedAttachment, readAttachmentDoc, removeReport, writeJob, writeReport,
  type AuditAttachment, type AuditDetails, type AuditEntry, type AuditUser
} from "./premiumAuditStore.js"
import { UserFacingError, errorCause } from "./errorResponse.js"

// Premium audits: the draft reads the uploads in the background (a minute or more); the build writes
// the Word document from the reviewed details and takes under a second, so it runs in the request.

export class AuditRefused extends UserFacingError {}
// The draft is still reading; the route answers 409.
export class AuditBusy extends AuditRefused {}
// The details changed since the caller read them (the page's chat, or a second tab); also a 409.
export class AuditStale extends AuditRefused {}

// ---------- Draft ----------

// Premiums are whole dollars from here on, so what's checked is what's printed. Billed amounts keep
// their cents: the client matches them against an invoice.
function wholeDollars(d: AuditDetails): AuditDetails {
  const round = (n: number | null) => (n === null ? null : Math.round(n))
  return {
    ...d,
    billed: d.billed.map((b) => ({ ...b, amount: Math.round(b.amount * 100) / 100 })),
    lines: d.lines.map((l) => ({
      ...l,
      estimated_premium: round(l.estimated_premium),
      audited_premium: round(l.audited_premium),
      printed_change: round(l.printed_change),
      fees: l.fees.map((f) => ({ ...f, amount: Math.round(f.amount) })),
      classes: l.classes.map((c) => ({
        ...c,
        audited_premium: round(c.audited_premium),
        // The source says why there's no figure, and a class can't have both.
        estimate_source: c.estimated === null
          ? (c.estimate_source === "not_on_policy" ? "not_on_policy" as const : "not_shown" as const)
          : (c.estimate_source === "calculated" ? "calculated" as const : "printed" as const)
      }))
    }))
  }
}

async function executeDraft(entry: AuditEntry, attachments: AuditAttachment[]): Promise<void> {
  const started = Date.now()
  try {
    const read = await readAuditDetails(attachments.map((a) => ({ filename: a.filename, doc: readAttachmentDoc(a), pages: a.profile?.pages ?? 0 })))
    if(read.details.lines.length === 0) throw new DocToolError("No premium audit was found in these files. Upload the carrier's audit statement or worksheet.")
    // Deleted while it ran: discard the result.
    if(!getJob(entry.id)) return

    const details = wholeDollars(read.details)
    writeJob({
      ...entry, status: "done", client_name: details.client_name || entry.client_name, details, details_version: 1, drafted: details,
      review_notes: read.notes, finished_at: new Date().toISOString()
    })
    logger.info({ audit: entry.id, ms: Date.now() - started, lines: details.lines.length }, "premium_audit: draft finished")
  } catch(error) {
    logger.error({ err: error, audit: entry.id }, "premium_audit: draft failed")
    if(getJob(entry.id)) {
      const message = error instanceof DocToolError ? error.message : "Something went wrong reading these files. Try again; if it keeps failing, let Andrew know."
      writeJob({ ...entry, status: "failed", error: message, cause: errorCause(error), finished_at: new Date().toISOString() })
    }
  } finally {
    finishRunning(entry.id)
  }
}

export function startDraft(user: AuditUser, attachmentIds: string[]): AuditEntry {
  const ids = [...new Set(attachmentIds)]
  if(ids.length === 0) throw new AuditRefused("Add the carrier's audit statement first.")

  const records = ids.map((id) => getOwnedAttachment(id, user.sub))
  const missing = ids.filter((_, i) => !records[i])
  if(missing.length > 0) throw new AuditRefused(`These files weren't found among your uploads: ${ missing.join(", ") }`)
  const attachments = records as AuditAttachment[]

  const names = (list: AuditAttachment[]) => list.map((a) => a.filename).join(", ")
  const used = attachments.filter((a) => a.job_id)
  if(used.length > 0) throw new AuditRefused(`${ names(used) } already belong(s) to another audit. Upload the file again to use it in a new one.`)
  const reading = attachments.filter((a) => a.status === "processing")
  if(reading.length > 0) throw new AuditRefused(`Still reading ${ names(reading) }. Try again in a moment.`)
  const failed = attachments.filter((a) => a.status === "error")
  if(failed.length > 0) throw new AuditRefused(`${ names(failed) } couldn't be read. Remove it or upload it again.`)
  const pages = attachments.reduce((total, a) => total + (a.profile?.pages ?? 0), 0)
  if(pages > MAX_TOTAL_PAGES) throw new AuditRefused(`These documents total ${ pages } pages; one audit can read ${ MAX_TOTAL_PAGES } at most. Upload the audit statement and the declarations pages rather than full policies.`)

  const entry = createJob({
    client_name: attachments.find((a) => a.profile?.named_insured)?.profile?.named_insured ?? null,
    created_by: user,
    prepared_by: user.name,
    stage: "draft",
    details: null,
    details_version: 0,
    drafted: null,
    review_notes: [],
    sources: attachments.map((a) => ({ id: a.id, filename: a.filename, role: a.role }))
  }, attachments)
  void executeDraft(entry, attachments)
  logger.info({ sub: user.sub, audit: entry.id, files: attachments.length, pages }, "premium_audit: draft started")
  return entry
}

// ---------- Details ----------

export function ownedAudit(user: Pick<AuditUser, "sub">, id: string): AuditEntry & { details: AuditDetails } {
  const entry = getJob(id)
  if(!entry || entry.created_by.sub !== user.sub) throw new AuditRefused("No premium audit of yours was found.")
  if(entry.status === "running") throw new AuditBusy("These files are still being read. Try again when that finishes.")
  if(!entry.details) throw new AuditRefused("These files couldn't be read, so there's nothing to edit. Start a new audit.")
  return entry as AuditEntry & { details: AuditDetails }
}

export const needsRebuild = (entry: AuditEntry) => entry.stage === "built" && JSON.stringify(entry.details) !== entry.built_from

function currentAudit(user: AuditUser, id: string, baseVersion: number | undefined) {
  const entry = ownedAudit(user, id)
  if(baseVersion !== undefined && baseVersion !== entry.details_version) {
    throw new AuditStale("This audit's details changed since you opened them. Load the latest version, then make your changes again.")
  }
  return entry
}

function withDetails(entry: AuditEntry, details: AuditDetails): AuditEntry {
  const changed = JSON.stringify(details) !== JSON.stringify(entry.details)
  return { ...entry, details, details_version: entry.details_version + (changed ? 1 : 0), client_name: details.client_name || entry.client_name }
}

export function saveDetails(user: AuditUser, id: string, details: AuditDetails, baseVersion?: number): AuditEntry {
  const entry = currentAudit(user, id, baseVersion)
  return writeJob(withDetails(entry, wholeDollars(details)))
}

// ---------- Build ----------

export function describeCheck(details: AuditDetails, { line, message }: AuditCheck): string {
  return line === null ? message : `${ details.lines[line].lob || `Line ${ line + 1 }` }: ${ message }`
}

// A refused build saves nothing, `given` included, so the page's form and the record never disagree.
export async function buildAudit(user: AuditUser, id: string, given?: AuditDetails, baseVersion?: number): Promise<AuditEntry> {
  const start = currentAudit(user, id, baseVersion)
  const details = wholeDollars(given ?? start.details)
  const issues = auditIssues(details)
  if(issues.length > 0) {
    const shown = issues.slice(0, 6).map((issue) => describeCheck(details, issue))
    throw new AuditRefused(`Before building: ${ shown.join(" ") }${ issues.length > shown.length ? ` And ${ issues.length - shown.length } more.` : "" }`)
  }
  const data = await buildPremiumAuditDoc(details)

  // Refused if it was deleted, or its details changed, while this built.
  const latest = currentAudit(user, id, start.details_version)
  const builds = (latest.builds ?? 0) + 1
  const client = sanitizeForFilename(details.client_name).slice(0, 80).replace(/_+$/, "")
  const filename = `${ client }_Premium_Audit_Review_${ id.slice(0, 8) }_${ builds }.docx`
  // The last document goes only once the new one is written and on the record.
  writeReport(filename, data)
  const entry = writeJob({ ...withDetails(latest, details), stage: "built", filename, builds, built_from: JSON.stringify(details), finished_at: new Date().toISOString() })
  if(latest.filename) {
    try {
      removeReport(latest.filename)
    } catch(error) {
      logger.warn({ err: error, filename: latest.filename }, "premium_audit: couldn't remove the last document")
    }
  }
  logger.info({ sub: user.sub, audit: id, lines: details.lines.length }, "premium_audit: built")
  return entry
}
