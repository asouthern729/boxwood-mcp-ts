import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, describe, it } from "node:test"
import { setImmediate } from "node:timers/promises"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import JSZip from "jszip"
import { ASSISTANT_PAGES } from "../src/assistant/catalog.js"
import type { AuditClass, AuditDetails, AuditEntry, AuditLine } from "../src/utils/premiumAuditStore.js"

const root = mkdtempSync(path.join(tmpdir(), "premium-audit-test-"))
const previousOutputRoot = process.env.OUTPUT_ROOT
process.env.OUTPUT_ROOT = root
after(() => {
  if(previousOutputRoot === undefined) delete process.env.OUTPUT_ROOT
  else process.env.OUTPUT_ROOT = previousOutputRoot
  rmSync(root, { recursive: true, force: true })
})

const store = await import("../src/utils/premiumAuditStore.js")
const { auditIssues, auditWarnings, basisTotals, calculatedExposure, dollars, isLocationNumber } = await import("../src/utils/premiumAuditFigures.js")
const { aboutParagraphs, nextSteps } = await import("../src/utils/premiumAuditText.js")
const { buildAudit, needsRebuild, saveDetails, startDraft } = await import("../src/utils/premiumAuditRun.js")
const { anthropic } = await import("../src/utils/docToolClaude.js")
const { registerPremiumAuditTools } = await import("../src/tools/premiumAudit.js")

const owner = { sub: "staff:owner", name: "Jamie Example", email: "jamie@example.test" }

const cls = (changes: Partial<AuditClass> = {}): AuditClass => ({
  code: "91583", description: "Subcontracted Work — One- or Two-Family Dwellings", location: "", basis: "Subcontracted Cost",
  estimated: 1000000, estimate_source: "printed", audited: 1500000, audited_premium: 3000, ...changes
})
const line = (changes: Partial<AuditLine> = {}): AuditLine => ({
  lob: "Commercial General Liability", carrier: "Example Mutual", policy_number: "GL-1", policy_period: "01/01/2025 – 01/01/2026", term: "01/01/2025 – 01/01/2026",
  workers_comp: false, compared_with: "estimated", estimated_premium: 2500, audited_premium: 3500, printed_change: 1000,
  classes: [cls(), cls({ code: "91580", description: "Executive Supervisor", basis: "Payroll", estimated: 95070, audited: 0, audited_premium: 0 })],
  fees: [{ description: "Terrorism", amount: 500 }], fees_label: "Fees and Charges", fees_itemized: true,
  narrative: "Subcontracted work ran well above the estimate.", ...changes
})
const comp = (changes: Partial<AuditLine> = {}) => line({
  lob: "Workers Compensation", carrier: "Example Indemnity", workers_comp: true, estimated_premium: 5000, audited_premium: 3800, printed_change: -1200,
  classes: [cls({ code: "8810", description: "Clerical Office Employees", basis: "Payroll", estimated: 400000, audited: 300000, audited_premium: 3500 })],
  fees: [{ description: "Expense Constant", amount: 160 }, { description: "Catastrophe", amount: 140 }], narrative: "Office payroll came in below the estimate.", ...changes
})
const details = (changes: Partial<AuditDetails> = {}): AuditDetails => ({ client_name: "Example & Sons", policy_term: "01/01/2025 – 01/01/2026", financed: false, lines: [line()], billed: [], ...changes })

const draft = (value = details(), changes: Partial<AuditEntry> = {}): AuditEntry => store.writeJob({
  id: randomUUID(), status: "done", client_name: value.client_name, created_by: owner, prepared_by: owner.name, generated_at: "2026-12-30T12:00:00Z",
  stage: "draft", details: value, details_version: 1, drafted: value, review_notes: [], sources: [], ...changes
})

async function wordText(filename: string): Promise<string> {
  const file = store.reportPath(filename)
  assert.ok(file)
  const xml = await (await JSZip.loadAsync(readFileSync(file))).file("word/document.xml")!.async("string")
  return xml.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").replace(/&amp;/g, "&").replace(/&apos;/g, "'")
}

const messages = (d: AuditDetails) => auditIssues(d).map((i) => i.message).join("\n")

describe("premium audit figures", () => {
  it("recovers the exposure behind a rounded deposit premium", () => {
    // $9,000,000 at 1.234 per $1,000 prints as $11,106.
    assert.equal(calculatedExposure(11106, 1.234, 1000), 9000000)
    assert.equal(calculatedExposure(Math.round(428000 / 1000 * 3.117), 3.117, 1000), 428000)
    const small = calculatedExposure(40, 0.509, 1000)!
    assert.ok(small >= 77600 && small <= 79600)
    assert.equal(calculatedExposure(100, 0, 1000), null)
  })

  it("totals by basis, keeping zero-audited classes and leaving out per-unit rows", () => {
    const rows = [cls(), cls({ estimated: null, estimate_source: "not_on_policy", audited: 250 }), cls({ basis: "Per Unit", estimated: 1, audited: 1 }), cls({ basis: "Payroll", audited: 0 })]
    assert.deepEqual(basisTotals(line({ classes: rows })), [
      { basis: "Subcontracted Cost", estimated: 1000000, audited: 1500250 }, { basis: "Payroll", estimated: 1000000, audited: 0 }
    ])
    assert.equal(dollars(-11362), "($11,362)")
  })

  it("passes a clean audit and names each thing that doesn't add up or is missing", () => {
    assert.deepEqual(auditIssues(details({ lines: [line(), comp()] })), [])
    // One dollar of carrier rounding is fine; half of a split premium column isn't.
    assert.deepEqual(auditIssues(details({ lines: [line({ audited_premium: 3501, printed_change: 1001 })] })), [])
    assert.match(messages(details({ lines: [line({ classes: [cls({ audited_premium: 2054 })] })] })), /add up to \$2,554, but the audited premium is \$3,500 \(\$946 apart\)/)
    assert.match(messages(details({ lines: [line({ printed_change: -1000 })] })), /is \$1,000, but the carrier shows \(\$1,000\)/)
    assert.match(messages(details({ lines: [line({ classes: [cls({ location: "Loc. 001" })], audited_premium: 3500 })] })), /street address and town for Loc\. 001/)
    assert.match(messages(details({ lines: [line({ classes: [cls(), cls({ estimated: null, estimate_source: "not_shown", audited_premium: 0 })] })] })), /mark it as not on the policy/)
    assert.match(messages(details({ client_name: "", lines: [line({ audited_premium: null, narrative: "" })] })), /client's name[\s\S]*audited premium[\s\S]*What Changed and Why/)
    // A carrier that prints no estimates, or no premium by class, just loses the column.
    const bare = line({ classes: [cls({ estimated: null, estimate_source: "not_shown", audited_premium: null })], fees: [] })
    assert.deepEqual(auditIssues(details({ lines: [bare] })), [])
    assert.match(auditWarnings(details({ lines: [bare] }), null)[0].message, /couldn't be checked/)
    for(const n of ["Loc. 001", "Location 2", "#3", "4"]) assert.ok(isLocationNumber(n), n)
    for(const a of ["", "125 3rd Ave N, Franklin", "1 Main"]) assert.ok(!isLocationNumber(a), a)
  })

  it("warns when a line's figures change but its explanation doesn't", () => {
    const first = details()
    const addressed = details({ lines: [line({ carrier: "Another Mutual", classes: line().classes.map((c) => ({ ...c, location: "125 3rd Ave N, Franklin" })) })] })
    const edited = details({ lines: [line({ audited_premium: 3400 })] })
    assert.deepEqual(auditWarnings(addressed, first), [])
    assert.deepEqual(auditWarnings(first, first), [])
    assert.match(auditWarnings(edited, first)[0].message, /Read the text again/)
  })
})

describe("premium audit wording", () => {
  const leads = (d: AuditDetails) => nextSteps(d).map((s) => s.lead)
  const DISPUTE = "If the audited figures don't match your records, let us know quickly. Carriers allow a limited window to request a re-audit, and it's far easier to correct before the balance ages."

  it("always carries the approved dispute text, and only the other steps that apply", () => {
    assert.deepEqual(leads(details({ financed: true })), ["The invoice.", "If the policy was financed.", "Disputing the result.", "Reducing next year's surprise.", "Updating the estimate."])
    assert.deepEqual(leads(details({ financed: true, lines: [comp()] })), ["Disputing the result."])
    assert.deepEqual(leads(details({ lines: [comp({ carrier: "The Travelers Indemnity Company" })] })), ["The credit.", "Disputing the result."])
    for(const d of [details(), details({ lines: [comp()] })]) assert.equal(nextSteps(d).find((s) => s.lead === "Disputing the result.")?.text, DISPUTE)
    const mixed = nextSteps(details({ lines: [line(), comp()] }))
    assert.match(mixed[0].text, /directly from Example Mutual\./)
    assert.doesNotMatch(mixed.map((s) => s.text).join(" "), /Example Indemnity/)
  })

  it("uses examples that fit the account and states a single line's result up front", () => {
    const retail = details({ lines: [line({ classes: [cls({ basis: "Gross Sales" })] })] })
    assert.match(aboutParagraphs(retail)[0], /exposures — projected sales\. Because/)
    assert.match(aboutParagraphs(details()).at(-1)!, /an additional premium of \$1,000/)
    assert.equal(aboutParagraphs(details({ lines: [line(), comp()] })).length, 3)
  })
})

describe("premium audit builds", () => {
  it("builds one review, keeps staff-only matters out, and replaces the last document on a rebuild", async () => {
    const surplus = line({ classes: [cls({ estimate_source: "calculated" }), cls({ code: "91580", basis: "Per Unit", estimated: 1, audited: 2, audited_premium: 0 })] })
    const entry = draft(details({ lines: [surplus, comp()], billed: [{ description: "Additional Premium", amount: 1000 }, { description: "Surplus Lines Tax", amount: 50.25 }] }), { review_notes: ["Hard to read page 2"] })
    const built = await buildAudit(owner, entry.id, undefined, 1)
    assert.equal(needsRebuild(built), false)
    const text = await wordText(built.filename!)
    assert.match(text, /AUDIT RESULT SUMMARY|Audit Result Summary/)
    assert.match(text, /Net Return Premium[\s\S]*\(\$200\)/)
    assert.match(text, /Workers Comp Fees \$300/)
    assert.doesNotMatch(text, /Expense Constant|Hard to read|NOT PROVIDED|\$NaN|undefined/)
    assert.match(text, /Total Fees and Charges \$500/)
    assert.match(text, /Total Amount Due \$1,050\.25/)
    assert.match(text, /exposures above are approximate/)
    // Units aren't money.
    assert.match(text, /Per Unit 1 2 \$0/)

    const first = store.reportPath(built.filename!)!
    const edited = saveDetails(owner, entry.id, { ...built.details!, financed: true }, 1)
    assert.equal(needsRebuild(edited), true)
    const again = await buildAudit(owner, entry.id)
    assert.notEqual(again.filename, built.filename)
    assert.equal(existsSync(first), false)
    assert.match(await wordText(again.filename!), /If the policy was financed/)
  })

  it("refuses and saves nothing when figures don't add up or the details moved on", async () => {
    const entry = draft()
    await assert.rejects(buildAudit(owner, entry.id, details({ lines: [line({ audited_premium: 9999 })] })), /Before building: Commercial General Liability: The classes and charges add up/)
    await assert.rejects(buildAudit(owner, entry.id, undefined, 7), /changed since you opened/)
    await assert.rejects(buildAudit({ ...owner, sub: "staff:other" }, entry.id), /No premium audit of yours/)
    assert.deepEqual(store.getJob(entry.id), entry)
  })
})

it("turns a read into details: adds rate lines, calculates missing estimates, and reports totals that don't match", async (t) => {
  const previousKey = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = "fixture-key"
  const beta = anthropic().beta.messages
  if(previousKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = previousKey
  const row = {
    code: "91583", description: "Subcontracted Work", location: "", basis: "Subcontracted Cost", estimated_exposure: null, added_by_audit: false,
    rate_lines: [{ premium: 40, rate: 0.0045, per: 1000 }, { premium: 11106, rate: 1.234, per: 1000 }], audited_exposure: 8000000, audited_premiums: [9872.4, -946]
  }
  const analysis = {
    // Too short for the AMS360 name lookup, so the test needs no database.
    client_name: " ABC ", policy_term: "2025", lines: [{
      lob: "General Liability", carrier: "Example", policy_number: "", policy_period: "", term: "2025", workers_comp: false, compared_with: "deposit",
      before_premium: [40, 11066], audited_premium: [9872, -946], printed_change: -2180, classes: [row], charges: [], charges_label: "", itemize_charges: true,
      printed_exposure_totals: [{ basis: "Subcontracted Cost", estimated: null, audited: 9000000 }], what_changed: "Less work was subcontracted."
    }], billed: [], billed_total: null, review_notes: [" "]
  }
  t.mock.method(beta, "stream", () => ({ finalMessage: async () => ({ stop_reason: "end_turn", parsed_output: analysis }) }) as unknown as ReturnType<typeof beta.stream>)
  const upload = store.saveAttachment(Buffer.from("## Sheet 1\nR1: audit"), "audit.txt", "audit", owner.sub, "txt")
  assert.throws(() => startDraft(owner, [upload.id]), /Still reading/)
  store.updateAttachment({ ...upload, status: "done" })
  const { id } = startDraft(owner, [upload.id])
  await setImmediate()

  const saved = store.getJob(id)!
  assert.equal(saved.status, "done", saved.error)
  const [read] = saved.details!.lines
  assert.equal(read.classes[0].audited_premium, 8926)
  assert.deepEqual([read.estimated_premium, read.audited_premium], [11106, 8926])
  assert.deepEqual([read.classes[0].estimated, read.classes[0].estimate_source], [9000000, "calculated"])
  assert.equal(saved.review_notes.length, 1)
  assert.match(saved.review_notes[0], /total audited subcontracted cost of \$9,000,000, but the classes add up to \$8,000,000/)
  assert.deepEqual(auditIssues(saved.details!), [])
})

it("lets the chat change one figure without touching the rest, and asks which audit when there are several", async (t) => {
  const someone = { ...owner, sub: "staff:chat" }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = new McpServer({ name: "audit-test-server", version: "1.0.0" })
  const client = new Client({ name: "audit-test-client", version: "1.0.0" })
  const touched = { id: null as string | null }
  t.after(async () => {
    await client.close()
    await server.close()
  })
  registerPremiumAuditTools(server, someone, touched)
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  const page = ASSISTANT_PAGES.find((p) => p.path === "commercial/premium-audit")!
  assert.deepEqual((await client.listTools()).tools.map((x) => x.name).sort(), [...page.mcpCapabilities].sort())

  const entry = draft(details({ lines: [line({ classes: [cls({ estimate_source: "calculated" }), cls({ code: "2", audited_premium: 0 })] })] }), { created_by: someone })
  const call = async (name: string, args: object) => client.callTool({ name, arguments: args as Record<string, unknown> })
  const update = await call("premium_audit_update", { audit_id: entry.id, details_version: 1, classes: [{ line: 1, class: 1, estimated: 950000 }] })
  assert.notEqual(update.isError, true)
  const expected = structuredClone(entry.details!)
  Object.assign(expected.lines[0].classes[0], { estimated: 950000, estimate_source: "printed" })
  assert.deepEqual(store.getJob(entry.id)!.details, expected)
  assert.equal((await call("premium_audit_update", { audit_id: entry.id, details_version: 1, financed: true })).isError, true)
  assert.equal((await call("premium_audit_update", { audit_id: entry.id, details_version: 2, classes: [{ line: 1, class: 9, estimated: 1 }] })).isError, true)

  draft(details({ client_name: "Second Client" }), { created_by: someone })
  touched.id = null
  const status = await call("premium_audit_status", {})
  assert.equal(JSON.parse((status.content as { text: string }[])[0].text).choose_one.length, 2)
  assert.equal(touched.id, null)
})
