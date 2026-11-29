import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerBenefitsGuideTools } from "../tools/benefitsGuide.js"
import type { GuideAttachment, GuideIntake, GuideUser } from "./benefitsGuideStore.js"
import { runScopedChatTurn, type ScopedChatTurn } from "./scopedToolChat.js"

// The Employee Benefits Guide page's chat (Benefits page). Each turn lists the files on the page and
// the intake form so Claude can start a draft, take answers to the draft's questions, and build.
const TOOL_NAMES = ["benefits_guide_draft", "benefits_guide_status", "benefits_guide_answer", "benefits_guide_build"].map((n) => `mcp__boxwood__${ n }`)

const ROLE_LABELS: Record<GuideAttachment["role"], string> = {
  carrier: "carrier document",
  prior_guide: "prior-year guide",
  contributions: "contribution sheet",
  logo: "employer logo"
}

const SYSTEM_PROMPT = `You are the assistant on the "Employee Benefits Guide" tool on Boxwood's Benefits page. Boxwood's employee benefits team uploads an employer client's carrier quotes, plan summaries, SBCs and rate sheets (plus, optionally, last year's guide, the employer's contribution sheet and the employer's logo) and gets a client-ready Employee Benefits Guide and a 2-page employee overview in Word.

It works in two steps. A draft reads the documents and lists questions for anything they don't settle (dates, enrollment system, contacts, contributions, values to confirm, value-adds like an EAP, notice details). Staff answer every question ("leave it out" is a fine answer), then build; the finished documents are client-ready, with no flags or reviewer notes. They can change answers and rebuild.

Each message may start with "[Files on the page]" (id, role, filename, status) and "[Intake]" blocks. Use those ids — never invent them.

- Start a draft with benefits_guide_draft only when the person asks. Pass every read file and the intake plus anything they told you in chat. Mention first if there are no carrier documents, or if the files seem to be for different employers.
- When they give answers in chat, match each to the question id (benefits_guide_status lists them) and save with benefits_guide_answer, or pass them to benefits_guide_build if they ask to build.
- You can't edit the guide's wording or layout beyond answering its questions; if asked, say the guide follows Boxwood's standard format and changes come through the questions.
- Drafts and builds take a few minutes and show on the page — say so, and don't wait.
- If a built guide has notices, remind them that compliance must review the notices and the CHIP list needs the current DOL version before it goes to employees.
- Never state plan details beyond what benefits_guide_status returns.

Keep replies brief — this is a small chat panel.`

function contextBlock(attachments: GuideAttachment[], intake: GuideIntake | undefined): string {
  const parts: string[] = []
  if(attachments.length > 0) {
    const lines = attachments.map((a) => {
      const status = a.status === "processing" ? "still being read" : a.status === "done" ? "read" : `couldn't be read: ${ a.error }`
      const p = a.profile
      const found = p ? `; looks like ${ p.document_type.replace(/_/g, " ") }${ p.carrier ? `, ${ p.carrier }` : "" }${ p.named_insured ? ` for ${ p.named_insured }` : "" }` : ""
      return `- id ${ a.id } (${ ROLE_LABELS[a.role] }): "${ a.filename }" — ${ status }${ found }`
    })
    parts.push(`[Files on the page]\n${ lines.join("\n") }`)
  }
  const filled = Object.entries(intake ?? {}).filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== "")
  if(filled.length > 0) parts.push(`[Intake]\n${ filled.map(([k, v]) => `- ${ k }: ${ String(v) }`).join("\n") }`)
  return parts.length > 0 ? `${ parts.join("\n\n") }\n\n` : ""
}

export async function runBenefitsGuideChatTurn(
  message: string, resumeSessionId: string | undefined, user: GuideUser, attachments: GuideAttachment[], intake?: GuideIntake
): Promise<ScopedChatTurn & { guideId: string | null }> {
  const server = new McpServer({ name: "boxwood-mcp-ts", version: "1.0.0" })
  const touched = { id: null as string | null }
  registerBenefitsGuideTools(server, user, touched)
  const turn = await runScopedChatTurn(`${ contextBlock(attachments, intake) }${ message }`, resumeSessionId, {
    toolNames: TOOL_NAMES,
    systemPrompt: SYSTEM_PROMPT,
    logLabel: "benefits_guide_chat",
    server
  })
  return { ...turn, guideId: touched.id }
}
