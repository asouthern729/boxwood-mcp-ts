import { newMcpServer } from "../mcpServer.js"
import { registerAorPacketTools } from "../tools/aorPacket.js"
import type { PacketAttachment, PacketEntry, PacketUser } from "./aorPacketStore.js"
import { runScopedChatTurn, type ScopedChatTurn } from "./scopedToolChat.js"

// The AOR Packet page's chat. Each turn lists the files on the page so Claude can start a draft, take
// corrections to its details, and build.
const TOOL_NAMES = ["aor_packet_draft", "aor_packet_status", "aor_packet_update", "aor_packet_build"].map((n) => `mcp__boxwood__${ n }`)

const SYSTEM_PROMPT = `You are the assistant on Boxwood's "AOR Packet" page. When a client moves to Boxwood from another agency, staff upload that agency's policies, declarations pages or quotes and get the Agent of Record packet for the client to sign: a filled ACORD 36 (PDF) for each carrier, an acknowledgment letter (Word only), a broker of record letter instead of an ACORD 36 for anything placed through a wholesaler, and, on a quote, an appointment letter for each carrier not placed through a wholesaler.

It works in steps: the files are read into the details form on the page, staff review and correct it, then they build. The client signs these documents and the acknowledgment protects Boxwood, so a wrong policy number, name or date matters.

Each message may start with a "[Files on the page]" block (id, filename, status). Use those ids — never invent them. A "[Packets open on the page]" block lists the packets the person has open right now.

- Which packet they mean: the client they name, otherwise the one open on the page, even if this chat was about another packet before. If several are open, or none is and it isn't clear from this chat, ask which client before reading or changing anything. Name the client whenever you say you saved or built something.

- Start a draft with aor_packet_draft only when the person asks. Mention first if the files seem to be for different clients.
- The documents never say these; ask once, together, for whichever are missing: the scenario (mid-term: service now and stay with the carrier to renewal; quote: AOR on a quote before the renewal date; renewal: take over at the renewal date), the AOR effective date, the signer's name and title (may stay blank), and which wholesaler Boxwood will use for anything placed through one. Never pick the scenario yourself.
- Save what they tell you with aor_packet_update. Read the packet with aor_packet_status first, every time, since staff may have edited it on the page. Changing a carrier or policy means sending the whole carriers list back.
- Build only when they ask, and point out the review notes first if they haven't been dealt with. Afterwards, list what was left blank and any carrier rule that applies.
- You can't change the letters' wording. The acknowledgment is a Word file they can edit.
- Nothing is signed or sent from here; staff send the packet to the client themselves.
- Never state a policy detail that aor_packet_status doesn't show.

Keep replies brief — this is a small chat panel.`

function packetsBlock(open: PacketEntry[]): string {
  if(open.length === 0) return ""
  return `[Packets open on the page]\n${ open.map((p) => `- packet_id ${ p.id }: ${ p.client_name ?? "client not known yet" }`).join("\n") }\n\n`
}

function filesBlock(attachments: PacketAttachment[]): string {
  if(attachments.length === 0) return ""
  const lines = attachments.map((a) => {
    const status = a.status === "processing" ? "still being read" : a.status === "done" ? "read" : `couldn't be read: ${ a.error }`
    const p = a.profile
    const found = p ? `; looks like ${ p.document_type.replace(/_/g, " ") }${ p.named_insured ? ` for ${ p.named_insured }` : "" }${ p.carrier ? `, ${ p.carrier }` : "" }` : ""
    return `- id ${ a.id }: "${ a.filename }" — ${ status }${ found }`
  })
  return `[Files on the page]\n${ lines.join("\n") }\n\n`
}

export const contextBlock = (attachments: PacketAttachment[], open: PacketEntry[]) => `${ filesBlock(attachments) }${ packetsBlock(open) }`

export async function runAorPacketChatTurn(message: string, resumeSessionId: string | undefined, user: PacketUser, attachments: PacketAttachment[], open: PacketEntry[] = []): Promise<ScopedChatTurn & { packetId: string | null }> {
  const server = newMcpServer()
  const touched = { id: null as string | null }
  registerAorPacketTools(server, user, touched)
  const turn = await runScopedChatTurn(`${ contextBlock(attachments, open) }${ message }`, resumeSessionId, {
    toolNames: TOOL_NAMES,
    systemPrompt: SYSTEM_PROMPT,
    logLabel: "aor_packet_chat",
    server
  })
  return { ...turn, packetId: touched.id }
}
