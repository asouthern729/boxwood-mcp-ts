import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import * as z from "zod"
import { PacketRefused, buildPacket, carrierNotes, needsRebuild, ownedPacket, saveDetails, startDraft } from "../utils/aorPacketRun.js"
import { DetailsSchema, SCENARIOS, getJob, listJobs, type PacketEntry, type PacketUser } from "../utils/aorPacketStore.js"
import { logger } from "../utils/logger.js"
import { errorResult, textResult } from "../utils/mcpHelpers.js"
import { noteScope } from "../utils/usageLog.js"

// AOR Packet (Andrew, 2026-12-29): the page's chat tools. Only registered on that chat's own server
// (utils/aorPacketChat.ts), bound to the signed-in staff member — not on the general MCP endpoint,
// which has no way to upload files.

const ChangesSchema = {
  scenario: z.enum(SCENARIOS).optional().describe("mid_term: service now, stays with the carrier to renewal. quote: AOR on a quote before the renewal date. renewal: take over at the renewal date"),
  effective_date: z.string().optional().describe("AOR effective date, MM/DD/YYYY"),
  date: z.string().optional().describe("Date printed on the documents, MM/DD/YYYY"),
  client: DetailsSchema.shape.client.partial().optional().describe("Only the client fields that change"),
  carriers: DetailsSchema.shape.carriers.optional().describe("Replaces the whole list, so include every carrier and policy, changed or not, exactly as aor_packet_status returned them")
}

// Newest first; an older packet can still be opened on the page.
const MAX_CHOICES = 25

function summary(entry: PacketEntry) {
  return {
    packet_id: entry.id,
    status: entry.status,
    stage: entry.stage,
    ...(entry.error ? { error: entry.error } : {}),
    details: entry.details,
    details_version: entry.details_version,
    review_notes: entry.review_notes,
    carrier_notes: carrierNotes(entry.details),
    documents: entry.documents.map((d) => d.label),
    left_blank: entry.blanks,
    needs_rebuild: needsRebuild(entry)
  }
}

export function registerAorPacketTools(server: McpServer, user: PacketUser, touched: { id: string | null }) {
  const fail = (error: unknown, label: string, extra: object) => {
    if(!(error instanceof PacketRefused)) logger.error({ err: error, ...extra }, `${ label } failed`)
    return errorResult(error)
  }

  server.registerTool(
    "aor_packet_draft",
    {
      description: "Reads the uploaded policies, declarations pages or quotes into a new AOR packet's details for the person to review on the page. Runs in the background for a minute or more — this returns as soon as it starts. It doesn't build any documents.",
      inputSchema: {
        attachment_ids: z.array(z.string()).describe("Ids of the uploaded files, as listed in the message"),
        scenario: ChangesSchema.scenario,
        effective_date: ChangesSchema.effective_date
      }
    },
    async ({ attachment_ids, scenario, effective_date }) => {
      noteScope("uploaded")
      try {
        const entry = startDraft(user, attachment_ids, { scenario, effectiveDate: effective_date })
        touched.id = entry.id
        return textResult({ started: true, packet_id: entry.id, message: "The files are being read. The details will appear on the page to review." })
      } catch(error) {
        return fail(error, "aor_packet_draft", { attachment_ids })
      }
    }
  )

  server.registerTool(
    "aor_packet_status",
    {
      description: "Reads one of the person's AOR packets: its details, things to check, carrier rules that apply, documents built and what they leave blank. Without packet_id, returns their only packet, or a list to choose from when they have several.",
      inputSchema: { packet_id: z.string().optional() }
    },
    async ({ packet_id }) => {
      noteScope("uploaded")
      const own = packet_id ? [] : listJobs().filter((j) => j.created_by.sub === user.sub)
      // Never guess between packets: a correction could land on the wrong client's.
      if(own.length > 1) {
        return textResult({
          choose_one: own.slice(0, MAX_CHOICES).map((j) => ({ packet_id: j.id, client: j.client_name, status: j.status, stage: j.stage, created: j.generated_at })),
          ...(own.length > MAX_CHOICES ? { older_packets_not_listed: own.length - MAX_CHOICES } : {}),
          message: "They have several packets. Use the one for the client they named; if they didn't name one, ask which."
        })
      }
      const entry = packet_id ? getJob(packet_id) : own[0]
      if(!entry || entry.created_by.sub !== user.sub) return errorResult(new Error("No AOR packet of yours was found."))
      touched.id = entry.id
      return textResult(summary(entry))
    }
  )

  server.registerTool(
    "aor_packet_update",
    {
      description: "Changes a packet's details with values the person gave. Anything not passed stays as it is. It doesn't build.",
      inputSchema: { packet_id: z.string(), details_version: z.number().int().describe("From the aor_packet_status you read these details from"), ...ChangesSchema }
    },
    async ({ packet_id, details_version, client, ...changes }) => {
      noteScope("uploaded")
      try {
        const { details } = ownedPacket(user, packet_id)
        const given = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined))
        const entry = saveDetails(user, packet_id, { ...details, ...given, client: { ...details.client, ...client } }, details_version)
        touched.id = entry.id
        return textResult({ saved: true, ...summary(entry) })
      } catch(error) {
        return fail(error, "aor_packet_update", { packet_id })
      }
    }
  )

  server.registerTool(
    "aor_packet_build",
    {
      description: "Builds (or rebuilds) the packet's documents from its saved details: an ACORD 36 per carrier, the client acknowledgment letter, and wholesaler or appointment letters when they apply. Only when the person asks, after they've reviewed the details. Nothing is signed or sent.",
      inputSchema: { packet_id: z.string() }
    },
    async ({ packet_id }) => {
      noteScope("uploaded")
      try {
        const entry = await buildPacket(user, packet_id)
        touched.id = entry.id
        return textResult({ built: true, ...summary(entry) })
      } catch(error) {
        return fail(error, "aor_packet_build", { packet_id })
      }
    }
  )
}
