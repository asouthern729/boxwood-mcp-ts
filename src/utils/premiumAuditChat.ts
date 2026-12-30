import { newMcpServer } from "../mcpServer.js"
import { registerPremiumAuditTools } from "../tools/premiumAudit.js"
import type { AuditAttachment, AuditEntry, AuditUser } from "./premiumAuditStore.js"
import { runScopedChatTurn, type ScopedChatTurn } from "./scopedToolChat.js"

// The Premium Audit page's chat. Each turn lists the files on the page so Claude can start a draft, take
// corrections to its details, and build.
const TOOL_NAMES = ["premium_audit_draft", "premium_audit_status", "premium_audit_update", "premium_audit_build"].map((n) => `mcp__boxwood__${ n }`)

const SYSTEM_PROMPT = `You are the assistant on Boxwood's "Premium Audit" page. When a carrier finishes a premium audit, staff upload its statement (and any worksheet, declarations page or Boxwood comparison sheet) and get a Word document that explains the result to the client: what was estimated, what the audit found, what drove the change, and what they owe or get back.

It works in steps: the files are read into the details form on the page, staff review and correct it, then they build. The client will check the figures, so a wrong one matters.

Each message may start with a "[Files on the page]" block (id, filename, status). Use those ids; never invent them. An "[Audits open on the page]" block lists the audits the person has open right now.

- Which audit they mean: the client they name, otherwise the one open on the page, even if this chat was about another audit before. If several are open, or none is and it isn't clear from this chat, ask which client before reading or changing anything. Name the client whenever you say you saved or built something.
- Start a draft with premium_audit_draft only when the person asks. Mention first if the files seem to be for different clients.
- Read the audit with premium_audit_status first, every time, since staff may have edited it on the page. Save what they tell you with premium_audit_update, only the fields they gave. Adding or removing a line, class or charge is done in the form.
- Never work out a figure, or change one to make the totals agree. If something doesn't add up, say what and by how much, and ask them to check the statement.
- You may reword What Changed and Why when asked: three to five sentences in plain business terms, using only what the details show, with no rates, no opinion on whether the result is fair and no guess about a re-audit.
- Build only when they ask. If anything must be fixed first, list it. Point out what's worth checking.
- The rest of the document's wording is fixed. The finished Word file can be edited.
- Nothing is sent from here; staff send the document to the client themselves.
- Never state a figure that premium_audit_status doesn't show.

Keep replies brief: this is a small chat panel.`

function auditsBlock(open: AuditEntry[]): string {
  if(open.length === 0) return ""
  return `[Audits open on the page]\n${ open.map((p) => `- audit_id ${ p.id }: ${ p.client_name ?? "client not known yet" }`).join("\n") }\n\n`
}

function filesBlock(attachments: AuditAttachment[]): string {
  if(attachments.length === 0) return ""
  const lines = attachments.map((a) => {
    const status = a.status === "processing" ? "still being read" : a.status === "done" ? "read" : `couldn't be read: ${ a.error }`
    const p = a.profile
    const found = p ? `; looks like ${ p.document_type.replace(/_/g, " ") }${ p.named_insured ? ` for ${ p.named_insured }` : "" }${ p.carrier ? `, ${ p.carrier }` : "" }` : ""
    return `- id ${ a.id }: "${ a.filename }" — ${ status }${ found }`
  })
  return `[Files on the page]\n${ lines.join("\n") }\n\n`
}

export const contextBlock = (attachments: AuditAttachment[], open: AuditEntry[]) => `${ filesBlock(attachments) }${ auditsBlock(open) }`

export async function runPremiumAuditChatTurn(message: string, resumeSessionId: string | undefined, user: AuditUser, attachments: AuditAttachment[], open: AuditEntry[] = []): Promise<ScopedChatTurn & { auditId: string | null }> {
  const server = newMcpServer()
  const touched = { id: null as string | null }
  registerPremiumAuditTools(server, user, touched)
  const turn = await runScopedChatTurn(`${ contextBlock(attachments, open) }${ message }`, resumeSessionId, {
    toolNames: TOOL_NAMES,
    systemPrompt: SYSTEM_PROMPT,
    logLabel: "premium_audit_chat",
    server
  })
  return { ...turn, auditId: touched.id }
}
