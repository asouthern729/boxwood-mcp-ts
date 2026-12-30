import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import * as z from "zod"
import { errorResult, textResult } from "../utils/mcpHelpers.js"
import { logger } from "../utils/logger.js"
import { auditIssues, auditWarnings, netChange } from "../utils/premiumAuditFigures.js"
import { AuditRefused, buildAudit, describeCheck, needsRebuild, ownedAudit, saveDetails, startDraft } from "../utils/premiumAuditRun.js"
import { ClassSchema, DetailsSchema, FeeSchema, LineSchema, getJob, listJobs, type AuditDetails, type AuditEntry, type AuditUser } from "../utils/premiumAuditStore.js"
import { noteScope } from "../utils/usageLog.js"

// Premium Audit (Andrew, 2026-12-30): the page's chat tools. Only registered on that chat's own server
// (utils/premiumAuditChat.ts), bound to the signed-in staff member, since the general MCP endpoint has
// no way to upload files. Changes name one line, class or charge at a time, so correcting one figure
// never means copying the others back.

const position = z.number().int().min(1)
const ChangesSchema = {
  client_name: DetailsSchema.shape.client_name.optional(),
  policy_term: DetailsSchema.shape.policy_term.optional(),
  financed: z.boolean().optional().describe("The policy was premium-financed"),
  lines: z.array(LineSchema.omit({ classes: true, fees: true }).partial().extend({
    line: position.describe("Its number, from premium_audit_status")
  })).optional().describe("Only the lines and fields that change"),
  classes: z.array(ClassSchema.partial().extend({ line: position, class: position })).optional().describe("Only the classes and fields that change. Set estimate_source to printed when giving an estimated exposure from a document"),
  charges: z.array(FeeSchema.partial().extend({ line: position, charge: position })).optional().describe("Only the charges and fields that change")
}

type Changes = z.infer<z.ZodObject<typeof ChangesSchema>>

function applyChanges(details: AuditDetails, { lines = [], classes = [], charges = [], ...top }: Changes): AuditDetails {
  const next = structuredClone(details)
  const given = <T extends object>(fields: T) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Partial<T>
  const lineAt = (n: number) => {
    const line = next.lines[n - 1]
    if(!line) throw new AuditRefused(`There is no line ${ n }.`)
    return line
  }
  Object.assign(next, given(top))
  for(const { line, ...fields } of lines) Object.assign(lineAt(line), given(fields))
  for(const { line, class: n, ...fields } of classes) {
    const row = lineAt(line).classes[n - 1]
    if(!row) throw new AuditRefused(`Line ${ line } has no class ${ n }.`)
    // A figure someone gives replaces a calculated one, and is no longer called approximate.
    Object.assign(row, typeof fields.estimated === "number" ? { estimate_source: "printed" } : {}, given(fields))
  }
  for(const { line, charge, ...fields } of charges) {
    const row = lineAt(line).fees[charge - 1]
    if(!row) throw new AuditRefused(`Line ${ line } has no charge ${ charge }.`)
    Object.assign(row, given(fields))
  }
  return next
}

// Newest first; an older audit can still be opened on the page.
const MAX_CHOICES = 25

function summary(entry: AuditEntry) {
  const { details } = entry
  return {
    audit_id: entry.id,
    status: entry.status,
    stage: entry.stage,
    ...(entry.error ? { error: entry.error } : {}),
    details: details && {
      ...details,
      lines: details.lines.map((l, i) => ({
        line: i + 1, ...l, classes: l.classes.map((c, n) => ({ class: n + 1, ...c })), fees: l.fees.map((f, n) => ({ charge: n + 1, ...f }))
      }))
    },
    details_version: entry.details_version,
    ...(details ? {
      net_change: netChange(details),
      must_fix_before_building: auditIssues(details).map((c) => describeCheck(details, c)),
      worth_checking: auditWarnings(details, entry.drafted).map((c) => describeCheck(details, c))
    } : {}),
    review_notes: entry.review_notes,
    has_document: entry.stage === "built",
    needs_rebuild: needsRebuild(entry)
  }
}

export function registerPremiumAuditTools(server: McpServer, user: AuditUser, touched: { id: string | null }) {
  const fail = (error: unknown, label: string, extra: object) => {
    if(!(error instanceof AuditRefused)) logger.error({ err: error, ...extra }, `${ label } failed`)
    return errorResult(error)
  }

  server.registerTool(
    "premium_audit_draft",
    {
      description: "Reads the uploaded premium audit documents into a new audit's details for the person to review on the page. Runs in the background for a minute or more; this returns as soon as it starts. It doesn't build the document.",
      inputSchema: { attachment_ids: z.array(z.string()).describe("Ids of the uploaded files, as listed in the message") }
    },
    async ({ attachment_ids }) => {
      noteScope("uploaded")
      try {
        const entry = startDraft(user, attachment_ids)
        touched.id = entry.id
        return textResult({ started: true, audit_id: entry.id, message: "The files are being read. The details will appear on the page to review." })
      } catch(error) {
        return fail(error, "premium_audit_draft", { attachment_ids })
      }
    }
  )

  server.registerTool(
    "premium_audit_status",
    {
      description: "Reads one of the person's premium audits: its details, what must be fixed before building, and things to check. Without audit_id, returns their only audit, or a list to choose from when they have several.",
      inputSchema: { audit_id: z.string().optional() }
    },
    async ({ audit_id }) => {
      noteScope("uploaded")
      const own = audit_id ? [] : listJobs().filter((j) => j.created_by.sub === user.sub)
      // Never guess between audits: a correction could land on the wrong client's.
      if(own.length > 1) {
        return textResult({
          choose_one: own.slice(0, MAX_CHOICES).map((j) => ({ audit_id: j.id, client: j.client_name, term: j.details?.policy_term, status: j.status, stage: j.stage, created: j.generated_at })),
          ...(own.length > MAX_CHOICES ? { older_audits_not_listed: own.length - MAX_CHOICES } : {}),
          message: "They have several audits. Use the one for the client they named; if they didn't name one, ask which."
        })
      }
      const entry = audit_id ? getJob(audit_id) : own[0]
      if(!entry || entry.created_by.sub !== user.sub) return errorResult(new Error("No premium audit of yours was found."))
      touched.id = entry.id
      return textResult(summary(entry))
    }
  )

  server.registerTool(
    "premium_audit_update",
    {
      description: "Changes an audit's details with values the person gave. Anything not passed stays as it is. It can't add or remove lines, classes or charges (that's done on the page), and it doesn't build.",
      inputSchema: { audit_id: z.string(), details_version: z.number().int().describe("From the premium_audit_status you read these details from"), ...ChangesSchema }
    },
    async ({ audit_id, details_version, ...changes }) => {
      noteScope("uploaded")
      try {
        const entry = saveDetails(user, audit_id, applyChanges(ownedAudit(user, audit_id).details, changes), details_version)
        touched.id = entry.id
        return textResult({ saved: true, ...summary(entry) })
      } catch(error) {
        return fail(error, "premium_audit_update", { audit_id })
      }
    }
  )

  server.registerTool(
    "premium_audit_build",
    {
      description: "Builds (or rebuilds) the client's Premium Audit Review from the saved details. Only when the person asks, after they've reviewed the details. Refused while anything must be fixed. Nothing is sent.",
      inputSchema: { audit_id: z.string() }
    },
    async ({ audit_id }) => {
      noteScope("uploaded")
      try {
        const entry = await buildAudit(user, audit_id)
        touched.id = entry.id
        return textResult({ built: true, ...summary(entry) })
      } catch(error) {
        return fail(error, "premium_audit_build", { audit_id })
      }
    }
  )
}
