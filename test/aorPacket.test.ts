import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, describe, it } from "node:test"
import { setImmediate } from "node:timers/promises"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import JSZip from "jszip"
import { PDFDocument, PDFTextField } from "pdf-lib"
import { ASSISTANT_PAGES } from "../src/assistant/catalog.js"
import type { Request } from "express"
import type { PacketAttachment, PacketCarrier, PacketDetails, PacketEntry, PacketPolicy } from "../src/utils/aorPacketStore.js"

const root = mkdtempSync(path.join(tmpdir(), "aor-packet-test-"))
const previousOutputRoot = process.env.OUTPUT_ROOT
process.env.OUTPUT_ROOT = root
after(() => {
  if(previousOutputRoot === undefined) delete process.env.OUTPUT_ROOT
  else process.env.OUTPUT_ROOT = previousOutputRoot
  rmSync(root, { recursive: true, force: true })
})

const store = await import("../src/utils/aorPacketStore.js")
const { buildPacket, carrierNotes, needsRebuild, ownedPacket, PacketBusy, PacketRefused, PacketStale, saveDetails, startDraft } =
  await import("../src/utils/aorPacketRun.js")
const { buildAcknowledgment } = await import("../src/utils/aorPacketBuild.js")
const { anthropic, MAX_TOTAL_PAGES } = await import("../src/utils/docToolClaude.js")
const { usDate } = await import("../src/utils/aorPacketRead.js")
const { downloadCounts, recordDownload } = await import("../src/utils/downloadLog.js")
const { registerAorPacketTools } = await import("../src/tools/aorPacket.js")

const owner = { sub: "staff:owner", name: "Jamie Example", email: "jamie@example.test" }
const colleague = { ...owner, sub: "staff:colleague" }

function policy(changes: Partial<PacketPolicy> = {}): PacketPolicy {
  return { insured: "Example & Sons", number: "PL-001", eff: "01/01/2027", exp: "01/01/2028", line: "General Liability", ...changes }
}

function carrier(changes: Partial<PacketCarrier> = {}): PacketCarrier {
  return {
    name: "Example Mutual", address: ["100 Carrier Way", "Nashville, TN 37000"],
    agency_code: "BX-81", current_agency: "Prior Agency", current_producer: "Alex Example",
    wholesaler: "", policies: [policy()], ...changes
  }
}

function details(changes: Partial<PacketDetails> = {}): PacketDetails {
  return {
    scenario: "mid_term", date: "12/29/2026", effective_date: "01/15/2027",
    client: { name: "Example & Sons", street: "12 Client Drive", city: "Franklin", state: "TN", zip: "37000", signer: "Taylor Example", title: "Owner" },
    carriers: [carrier()], ...changes
  }
}

function draft(value = details(), changes: Partial<PacketEntry> = {}): PacketEntry {
  return store.writeJob({
    id: randomUUID(), status: "done", client_name: value.client.name,
    created_by: owner, prepared_by: owner.name, generated_at: "2026-12-29T12:00:00Z",
    stage: "draft", details: value, details_version: 1, review_notes: [], blanks: [], documents: [], sources: [],
    ...changes
  })
}

function report(filename: string): Buffer {
  const file = store.reportPath(filename)
  assert.ok(file, `Expected a registered report: ${ filename }`)
  return readFileSync(file)
}

async function pdfFields(filename: string) {
  const pdf = await PDFDocument.load(report(filename))
  return Object.fromEntries(pdf.getForm().getFields().flatMap((field) => {
    const key = /([^.[\]]+)\[0\]$/.exec(field.getName())?.[1]
    return field instanceof PDFTextField && key ? [[key, field.getText()]] : []
  }))
}

async function wordText(data: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(data)
  const document = zip.file("word/document.xml")
  assert.ok(document, "Expected the DOCX to contain a Word document")
  return (await document.async("string")).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").replace(/&amp;/g, "&")
}

describe("AOR packet details", () => {
  it("normalizes supported date formats and rejects dates that would roll over", () => {
    for(const input of [" 2/29/28 ", "2028-02-29", "2-29-2028"]) assert.equal(usDate(input), "02/29/2028", input)
    for(const input of ["02/29/2027", "1900-02-29", "2027-04-31", "00/01/2027", "13/01/2027", "", "January 1, 2027"]) {
      assert.equal(usDate(input), null, input)
    }
    assert.equal(usDate("2000-02-29"), "02/29/2000")
  })

  it("trims form text, accepts a draft without a scenario, and enforces field and collection limits", () => {
    const schema = store.DetailsSchema
    const value = details({ scenario: null, carriers: [carrier({ name: " X ".padEnd(400), policies: [] })] })
    assert.equal(schema.parse(value).carriers[0].name, "X")
    assert.equal(schema.parse(value).scenario, null)
    const atLimits = carrier({ name: "x".repeat(300), address: ["A", "B", "C"], policies: Array.from({ length: 60 }, () => policy()) })
    assert.ok(schema.safeParse(details({ carriers: Array(30).fill(atLimits) })).success)
    for(const invalid of [
      details({ carriers: Array(31).fill(carrier()) }),
      details({ carriers: [carrier({ address: ["A", "B", "C", "D"] })] }),
      details({ carriers: [carrier({ policies: Array(61).fill(policy()) })] }),
      details({ carriers: [carrier({ name: "x".repeat(301) })] }),
      { ...details(), scenario: "transfer" }
    ]) assert.equal(schema.safeParse(invalid).success, false)
  })

  it("returns carrier guidance only for applicable carriers", () => {
    assert.deepEqual(carrierNotes(null), [])
    assert.deepEqual(carrierNotes(details()), [])
    const notes = carrierNotes(details({ carriers: [carrier({ name: "aNsUr America", wholesaler: "Example Wholesale" })] }))
    assert.equal(notes.length, 2)
    assert.ok(notes.some(({ title }) => title.startsWith("Frankenmuth")))
    assert.ok(notes.some(({ title }) => title.startsWith("Wholesalers")))
    for(const { items } of notes) assert.match(items.at(-1) ?? "", /confirm with the underwriter/i)
  })

  it("normalizes saved dates, increments once for a change, and rejects stale saves without writing", () => {
    const entry = draft()
    const edited = details({
      date: "2026-12-30", effective_date: "1/15/27",
      carriers: [carrier({ address: ["", "100 Carrier Way"], policies: [policy({ eff: "2027-01-01", exp: "" })] })]
    })
    const saved = saveDetails(owner, entry.id, edited, 1)
    assert.equal(saved.details_version, 2)
    assert.equal(saved.details?.date, "12/30/2026")
    assert.equal(saved.details?.effective_date, "01/15/2027")
    assert.deepEqual(saved.details?.carriers[0].address, ["100 Carrier Way"])
    assert.deepEqual(saved.details?.carriers[0].policies[0], policy({ exp: "" }))
    assert.equal(saveDetails(owner, entry.id, edited, 2).details_version, 2)
    assert.throws(() => saveDetails(owner, entry.id, details(), 1), PacketStale)
    assert.throws(
      () => saveDetails(owner, entry.id, details({ carriers: [carrier({ policies: [policy({ exp: "2/30/28" })] })] }), 2),
      /expiration date of PL-001/
    )
    assert.deepEqual(store.getJob(entry.id), saved)
  })

  it("only exposes editable details to the owner after the draft has finished reading", () => {
    const entry = draft()
    assert.throws(() => ownedPacket(colleague, entry.id), PacketRefused)
    assert.throws(() => ownedPacket(owner, randomUUID()), PacketRefused)
    const { id, status: _status, generated_at: _generated, ...fields } = entry
    const reading = store.createJob({ ...fields, details: null }, [])
    try {
      assert.throws(() => ownedPacket(owner, reading.id), PacketBusy)
    } finally {
      store.deleteJob(reading)
    }
    store.writeJob({ ...entry, status: "failed", details: null })
    assert.throws(() => ownedPacket(owner, id), /nothing to edit/)
  })
})

describe("AOR packet drafts", () => {
  const profile = {
    document_type: "issued_policy", named_insured: "Example & Sons", carrier: "Ansur America",
    policy_number: "A-100", policy_period: "", document_date: null, pages: 1, suggested_role: "compared"
  } satisfies NonNullable<PacketAttachment["profile"]>

  it("refuses missing, foreign, busy, failed, in-use, or oversized uploads before creating a job", () => {
    const upload = store.saveAttachment(Buffer.from("fixture"), "declarations.txt", "policy", owner.sub, "txt")
    const jobs = store.listJobs().map(({ id }) => id)
    assert.throws(() => startDraft(owner, []), /Add the client's policies/)
    assert.throws(() => startDraft(owner, [upload.id], { effectiveDate: "02/30/2027" }), /effective date/)
    assert.throws(() => startDraft(owner, [randomUUID()]), /weren't found/)
    assert.throws(() => startDraft(colleague, [upload.id]), /weren't found/)
    assert.throws(() => startDraft(owner, [upload.id]), /Still reading declarations.txt/)
    store.updateAttachment({ ...upload, status: "error" })
    assert.throws(() => startDraft(owner, [upload.id]), /couldn't be read/)
    store.updateAttachment({ ...upload, status: "done", job_id: randomUUID() })
    assert.throws(() => startDraft(owner, [upload.id]), /already belong/)
    store.updateAttachment({ ...upload, status: "done", profile: { ...profile, pages: MAX_TOTAL_PAGES + 1 } })
    assert.throws(() => startDraft(owner, [upload.id]), /declarations pages rather than full policies/)
    assert.deepEqual(store.listJobs().map(({ id }) => id), jobs)
  })

  it("deduplicates uploads at the page limit and prepares a reviewable draft from extracted details", async (t) => {
    // A text upload lets the real document reader run without calling the separate Files API.
    const previousKey = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = "fixture-key"
    const messages = (() => {
      try {
        return anthropic().beta.messages
      } finally {
        if(previousKey === undefined) delete process.env.ANTHROPIC_API_KEY
        else process.env.ANTHROPIC_API_KEY = previousKey
      }
    })()
    const analysis = {
      client: { ...details().client, name: "  Example  & Sons  " },
      carriers: [{
        name: "  ANSUR America  ", address: ["100 Carrier Way", "", "Suite 200", "Nashville, TN 37000", "Extra line"],
        current_agency: " Prior Agency ", current_producer: "", current_wholesaler: "Prior Wholesaler",
        policies: [{ ...policy({ number: " A-100 ", eff: "2027-01-01", exp: " February 30 " }), writing_company: "Ansur America" }]
      }, {
        name: "No policies", address: [], current_agency: "", current_producer: "", current_wholesaler: "", policies: []
      }],
      review_notes: [" Check the original document. ", " "]
    }

    const stream = t.mock.method(messages, "stream", () => ({
      finalMessage: async () => ({ stop_reason: "end_turn", parsed_output: analysis })
    }) as unknown as ReturnType<typeof messages.stream>)
    const upload = store.saveAttachment(Buffer.from("## Sheet 1\nR1: synthetic policy"), "declarations.txt", "policy", owner.sub, "txt")
    store.updateAttachment({ ...upload, status: "done", profile: { ...profile, pages: MAX_TOTAL_PAGES } })
    const earlier = details({ carriers: [carrier({ name: "Frankenmuth Insurance", agency_code: "PRIOR-42" })] })
    draft(earlier, { stage: "built", built_from: JSON.stringify(earlier) })

    const entry = startDraft(owner, [upload.id, upload.id], { scenario: "renewal", effectiveDate: "2027-01-15" })
    assert.equal(entry.status, "running")
    assert.equal(entry.details, null)
    assert.equal(entry.sources.length, 1)
    assert.equal(store.getOwnedAttachment(upload.id, owner.sub)?.job_id, entry.id)

    // The stubbed stream resolves in microtasks; the background draft has no external I/O.
    await setImmediate()
    const saved = store.getJob(entry.id)
    assert.equal(stream.mock.callCount(), 1)
    assert.equal(saved?.status, "done")
    assert.equal(saved.stage, "draft")
    assert.equal(saved.details_version, 1)
    assert.equal(saved.details?.scenario, "renewal")
    assert.equal(saved.details?.effective_date, "01/15/2027")
    assert.equal(saved.details?.client.name, "Example & Sons")
    assert.equal(saved.details?.carriers.length, 1)
    const extracted = saved.details?.carriers[0]
    assert.equal(extracted?.name, "Frankenmuth Insurance")
    assert.equal(extracted.agency_code, "PRIOR-42")
    assert.equal(extracted.wholesaler, "")
    assert.deepEqual(extracted.address, ["100 Carrier Way", "Suite 200", "Nashville, TN 37000"])
    assert.deepEqual(extracted.policies, [policy({ number: "A-100", exp: "" })])
    assert.deepEqual(saved.documents, [])
    assert.ok(saved.review_notes.includes("Check the original document."))
    for(const expected of [/expiration date of A-100.*isn't a date/, /Prior Wholesaler/, /PRIOR-42.*earlier packet/]) {
      assert.ok(saved.review_notes.some((note) => expected.test(note)), String(expected))
    }

    analysis.carriers.length = 0
    const unreadable = store.saveAttachment(Buffer.from("no policy here"), "other.txt", "policy", owner.sub, "txt")
    store.updateAttachment({ ...unreadable, status: "done", profile })
    const failed = startDraft(owner, [unreadable.id])
    await setImmediate()
    const failure = store.getJob(failed.id)
    assert.equal(failure?.status, "failed")
    assert.equal(failure.details, null)
    assert.match(failure.error ?? "", /No policy or quote was found/)
  })
})

describe("AOR packet builds", () => {
  it("splits the eighth policy into a second fillable PDF and keeps the acknowledgment Word only", async () => {
    const rows = Array.from({ length: 8 }, (_, i) => policy({ number: `PL-00${ i + 1 }` }))
    const entry = draft(details({ carriers: [carrier({ policies: rows })] }))
    const built = await buildPacket(owner, entry.id, undefined, 1)
    assert.equal(built.stage, "built")
    assert.equal(built.details_version, 1)
    assert.equal(needsRebuild(built), false)
    assert.deepEqual(built.documents.map(({ kind, formats }) => [kind, formats]), [
      ["acord36", ["pdf"]], ["acord36", ["pdf"]], ["acknowledgment", ["docx"]]
    ])

    const [first, second, acknowledgment] = built.documents
    const firstFields = await pdfFields(first.filename)
    const secondFields = await pdfFields(second.filename)
    assert.deepEqual(Array.from({ length: 7 }, (_, i) => firstFields[`Policy${ i + 1 }`]), rows.slice(0, 7).map((row) => row.number))
    assert.equal(firstFields.Date2, "01/15/2027")
    assert.equal(firstFields.CompanyName, "Example & Sons")
    assert.match(firstFields.InsCo, /Example Mutual[\s\S]*100 Carrier Way/)
    assert.equal(firstFields.Code, "BX-81")
    assert.equal(secondFields.Policy1, "PL-008")
    assert.equal(secondFields.Policy2, undefined)
    assert.equal(secondFields.Name1, "Example & Sons")
    assert.equal(secondFields.LOB1, "General Liability")
    assert.equal(secondFields.Eff1, "01/01/2027")
    assert.equal(secondFields.Exp1, "01/01/2028")

    const letter = await wordText(report(acknowledgment.filename))
    assert.match(letter, /remain with Example Mutual until your coverage renews/)
    assert.match(letter, /PL-008/)
    assert.match(letter, /Name: Taylor Example/)
  })

  it("builds different letters for direct and wholesale quotes, without saving the printed Quote placeholder", async () => {
    const value = details({ scenario: "quote", carriers: [
      carrier({ policies: [policy({ number: "" })] }),
      carrier({ name: "Example Specialty", wholesaler: "Example Wholesale", address: [], agency_code: "", policies: [policy({ number: "Q-99", exp: "" })] })
    ] })
    value.client.signer = ""
    const entry = draft(value)
    const built = await buildPacket(owner, entry.id)
    assert.deepEqual(built.documents.map(({ kind, carrier: name, formats }) => [kind, name, formats]), [
      ["acord36", "Example Mutual", ["pdf"]], ["appointment_letter", "Example Mutual", ["docx", "pdf"]],
      ["wholesaler_letter", "Example Specialty", ["docx", "pdf"]], ["acknowledgment", null, ["docx"]]
    ])
    const [pdf, appointment, wholesale, acknowledgment] = built.documents
    assert.equal((await pdfFields(pdf.filename)).Policy1, "Quote")
    assert.equal(store.getJob(entry.id)?.details?.carriers[0].policies[0].number, "")
    assert.deepEqual(built.blanks, ["Signer's name", "Example Specialty, Q-99: expiration date"])
    assert.match(await wordText(report(appointment.filename)), /appoint Boxwood Insurance Group as our exclusive insurance agency/)
    const wholesaleText = await wordText(report(wholesale.filename))
    assert.match(wholesaleText, /Example & Sons - Q-99/)
    assert.match(wholesaleText, /appoint Boxwood Insurance Group and Example Wholesale as our exclusive insurance brokers/)
    assert.match(wholesaleText, /Printed name/)
    assert.match(await wordText(report(acknowledgment.filename)), /quote\(s\) from Example Mutual and Example Specialty/)
  })

  it("writes renewal language and lists a carrier only once in the acknowledgment introduction", async () => {
    const value = details({ scenario: "renewal", carriers: [carrier(), carrier({ policies: [policy({ number: "PL-002", eff: "" })] })] })
    const text = await wordText(await buildAcknowledgment(value, "renewal"))
    assert.match(text, /taking over your account with Example Mutual for the renewal/)
    assert.match(text, /PL-002 General Liability 01\/01\/2028/)
  })

  it("refuses incomplete fields, invalid policy terms, and unprintable text without saving the supplied changes", async () => {
    const entry = draft()
    await assert.rejects(buildPacket(owner, entry.id, details({ scenario: null, effective_date: "", carriers: [] }), 1),
      /scenario.*AOR effective date.*at least one carrier/)
    for(const exp of ["01/01/2027", "12/31/2026"]) {
      await assert.rejects(buildPacket(owner, entry.id, details({ carriers: [carrier({ policies: [policy({ exp })] })] }), 1),
        /PL-001 expires on or before its effective date/)
    }
    await assert.rejects(buildPacket(owner, entry.id, details({ carriers: [carrier({ name: "Example 🦊" })] }), 1),
      (error: unknown) => error instanceof PacketRefused && /can't print/.test(error.message))
    assert.deepEqual(store.getJob(entry.id), entry)
  })

  it("keeps the newer edit if details change during a build and writes no files for the refused build", async () => {
    const entry = draft()
    const building = buildPacket(owner, entry.id, undefined, 1)
    const saved = saveDetails(owner, entry.id, details({ effective_date: "01/16/2027" }), 1)
    await assert.rejects(building, PacketStale)
    assert.deepEqual(store.getJob(entry.id), saved)
    assert.ok(!readdirSync(path.join(root, "aor-packet")).some((name) => name.includes(entry.id.slice(0, 8))))
  })

  it("preserves existing files on a stale rebuild, then replaces them and removes cached PDFs on a successful rebuild", async () => {
    const entry = draft(details({ scenario: "quote" }))
    const first = await buildPacket(owner, entry.id)
    const oldFiles = first.documents.map(({ filename }) => {
      const file = store.reportPath(filename)
      assert.ok(file)
      return file
    })
    const appointment = first.documents.find(({ kind }) => kind === "appointment_letter")
    assert.ok(appointment)
    const cacheName = appointment.filename.replace(/\.docx$/, ".pdf")
    store.writeReport(cacheName, Buffer.from("cached conversion"))
    const cachePath = path.join(root, "aor-packet", cacheName)
    const renamed = details({ scenario: "renewal", carriers: [carrier({ name: "Replacement Mutual" })] })
    const saved = saveDetails(owner, entry.id, { ...renamed, client: { ...renamed.client, name: "Renamed Client" } }, 1)
    assert.equal(needsRebuild(saved), true)
    await assert.rejects(buildPacket(owner, entry.id, undefined, 1), PacketStale)
    assert.ok([...oldFiles, cachePath].every((file) => existsSync(file)))

    const rebuilt = await buildPacket(owner, entry.id, undefined, 2)
    assert.deepEqual(rebuilt.documents.map(({ kind }) => kind), ["acord36", "acknowledgment"])
    assert.equal(needsRebuild(rebuilt), false)
    assert.ok([...oldFiles, cachePath].every((file) => !existsSync(file)))
    for(const document of rebuilt.documents) assert.deepEqual(store.documentFor(document.filename), document)
  })
})

it("advertises the packet chat tools and applies only the supplied client edits at the current version", async (t) => {
  const entry = draft()
  const foreign = draft(details(), { created_by: colleague })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = new McpServer({ name: "packet-test-server", version: "1.0.0" })
  const client = new Client({ name: "packet-test-client", version: "1.0.0" })
  const touched = { id: null as string | null }
  t.after(async () => {
    await client.close()
    await server.close()
  })
  registerAorPacketTools(server, owner, touched)
  await server.connect(serverTransport)
  await client.connect(clientTransport)

  const page = ASSISTANT_PAGES.find(({ path }) => path === "commercial/aor-packet")
  assert.ok(page)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(({ name }) => name).sort(), [...page.mcpCapabilities].sort())

  const denied = await client.callTool({ name: "aor_packet_status", arguments: { packet_id: foreign.id } })
  assert.equal(denied.isError, true)
  assert.equal(touched.id, null)

  const invokeUpdate = (version: number, title: string) => client.callTool({
    name: "aor_packet_update", arguments: { packet_id: entry.id, details_version: version, client: { title } }
  })
  const update = await invokeUpdate(1, "President")
  assert.notEqual(update.isError, true)
  assert.equal(touched.id, entry.id)
  const saved = store.getJob(entry.id)
  assert.equal(saved?.details_version, 2)
  assert.deepEqual(saved?.details?.client, { ...details().client, title: "President" })

  const stale = await invokeUpdate(1, "Old title")
  assert.equal(stale.isError, true)
  assert.deepEqual(store.getJob(entry.id), saved)
})

it("asks which packet instead of guessing when the person has several", async (t) => {
  const someone = { ...owner, sub: "staff:several" }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = new McpServer({ name: "packet-test-server", version: "1.0.0" })
  const client = new Client({ name: "packet-test-client", version: "1.0.0" })
  const touched = { id: null as string | null }
  t.after(async () => {
    await client.close()
    await server.close()
  })
  registerAorPacketTools(server, someone, touched)
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  const status = async (args = {}) => {
    const result = await client.callTool({ name: "aor_packet_status", arguments: args })
    return JSON.parse((result.content as { text: string }[])[0].text)
  }

  const older = draft(details(), { created_by: someone, client_name: "Older Client" })
  assert.equal((await status()).packet_id, older.id)
  touched.id = null

  const newer = draft(details(), { created_by: someone, client_name: "Newer Client", generated_at: "2026-12-30T12:00:00Z" })
  const several = await status()
  assert.deepEqual(several.choose_one.map((c: { packet_id: string }) => c.packet_id), [newer.id, older.id])
  assert.equal(several.details, undefined)
  assert.equal(touched.id, null)

  assert.equal((await status({ packet_id: older.id })).packet_id, older.id)
  assert.equal(touched.id, older.id)
})

it("includes AOR packet downloads in the counter from zero and excludes previews", () => {
  const previousStateRoot = process.env.STATE_ROOT
  process.env.STATE_ROOT = path.join(root, "state")
  try {
    assert.equal(downloadCounts()["aor-packet"], 0)
    recordDownload({ query: { preview: "1" } } as Request, "aor-packet", "packet.pdf")
    assert.equal(downloadCounts()["aor-packet"], 0)
    recordDownload({ query: {} } as Request, "aor-packet", "packet.pdf")
    assert.equal(downloadCounts()["aor-packet"], 1)
  } finally {
    if(previousStateRoot === undefined) delete process.env.STATE_ROOT
    else process.env.STATE_ROOT = previousStateRoot
  }
})
