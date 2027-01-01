import { readFileSync } from "node:fs"
import path from "node:path"
import { ACORD_ROWS, UnprintableText, buildAcknowledgment, buildAcord36, buildAppointmentLetter, buildWholesalerLetter } from "./aorPacketBuild.js"
import { carrierName, readPacketDetails, usDate } from "./aorPacketRead.js"
import {
  createJob, finishRunning, getJob, getOwnedAttachment, listJobs, readAttachmentDoc, removeReport, writeJob, writeReport,
  type PacketAttachment, type PacketDetails, type PacketDocument, type PacketEntry, type PacketUser, type Scenario
} from "./aorPacketStore.js"
import { sanitizeForFilename } from "./docArchive.js"
import { DocToolError, MAX_TOTAL_PAGES } from "./docToolClaude.js"
import { logger } from "./logger.js"
import { UserFacingError, errorCause } from "./errorResponse.js"

// AOR packets: the draft reads the uploads in the background (a minute or more); the build fills
// Patrick's templates from the reviewed details and takes under a second, so it runs in the request.

export class PacketRefused extends UserFacingError {}
// The draft is still reading; the route answers 409.
export class PacketBusy extends PacketRefused {}
// The details changed since the caller read them (the page's chat, or a second tab); also a 409.
export class PacketStale extends PacketRefused {}

const today = () => usDate(new Date().toLocaleDateString("en-US", { timeZone: "America/Chicago" }))!

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

// Boxwood's code with a carrier isn't in the documents, so it's carried over from the latest packet
// built for that carrier.
function knownAgencyCode(carrier: string): string {
  return listJobs()
    .filter((j) => j.built_from)
    .flatMap((j) => (JSON.parse(j.built_from!) as PacketDetails).carriers)
    .find((c) => c.agency_code && sameName(c.name, carrier))?.agency_code ?? ""
}

// ---------- Draft ----------

async function executeDraft(entry: PacketEntry, attachments: PacketAttachment[], given: { scenario: Scenario | null; effective_date: string }): Promise<void> {
  const started = Date.now()
  try {
    const read = await readPacketDetails(attachments.map((a) => ({ filename: a.filename, doc: readAttachmentDoc(a), pages: a.profile?.pages ?? 0 })))
    if(read.carriers.length === 0) throw new DocToolError("No policy or quote was found in these files. Upload the declarations pages or quotes.")
    // Deleted while it ran: discard the result.
    if(!getJob(entry.id)) return

    for(const carrier of read.carriers) {
      carrier.agency_code = knownAgencyCode(carrier.name)
      if(carrier.agency_code) read.notes.push(`${ carrier.name }: agency code ${ carrier.agency_code } is from an earlier packet. Check that it's still right.`)
    }
    writeJob({
      ...entry,
      status: "done",
      client_name: read.client.name || entry.client_name,
      details: { scenario: given.scenario, date: today(), effective_date: given.effective_date, client: read.client, carriers: read.carriers },
      details_version: 1,
      review_notes: read.notes,
      finished_at: new Date().toISOString()
    })
    logger.info({ packet: entry.id, ms: Date.now() - started, carriers: read.carriers.length }, "aor_packet: draft finished")
  } catch(error) {
    logger.error({ err: error, packet: entry.id }, "aor_packet: draft failed")
    if(getJob(entry.id)) {
      const message = error instanceof DocToolError ? error.message : "Something went wrong reading these files. Try again; if it keeps failing, let Andrew know."
      writeJob({ ...entry, status: "failed", error: message, cause: errorCause(error), finished_at: new Date().toISOString() })
    }
  } finally {
    finishRunning(entry.id)
  }
}

export function startDraft(user: PacketUser, attachmentIds: string[], o: { scenario?: Scenario | null; effectiveDate?: string } = {}): PacketEntry {
  const ids = [...new Set(attachmentIds)]
  if(ids.length === 0) throw new PacketRefused("Add the client's policies, declarations pages or quotes first.")
  const effective = o.effectiveDate?.trim() ? usDate(o.effectiveDate) : ""
  if(effective === null) throw new PacketRefused("The AOR effective date must be a date like 01/05/2027.")

  const records = ids.map((id) => getOwnedAttachment(id, user.sub))
  const missing = ids.filter((_, i) => !records[i])
  if(missing.length > 0) throw new PacketRefused(`These files weren't found among your uploads: ${ missing.join(", ") }`)
  const attachments = records as PacketAttachment[]

  const names = (list: PacketAttachment[]) => list.map((a) => a.filename).join(", ")
  const used = attachments.filter((a) => a.job_id)
  if(used.length > 0) throw new PacketRefused(`${ names(used) } already belong(s) to another packet. Upload the file again to use it in a new one.`)
  const reading = attachments.filter((a) => a.status === "processing")
  if(reading.length > 0) throw new PacketRefused(`Still reading ${ names(reading) }. Try again in a moment.`)
  const failed = attachments.filter((a) => a.status === "error")
  if(failed.length > 0) throw new PacketRefused(`${ names(failed) } couldn't be read. Remove it or upload it again.`)
  const pages = attachments.reduce((total, a) => total + (a.profile?.pages ?? 0), 0)
  if(pages > MAX_TOTAL_PAGES) throw new PacketRefused(`These documents total ${ pages } pages; a packet can read ${ MAX_TOTAL_PAGES } at most. Upload the declarations pages rather than full policies.`)

  const entry = createJob({
    client_name: attachments.find((a) => a.profile?.named_insured)?.profile?.named_insured ?? null,
    created_by: user,
    prepared_by: user.name,
    stage: "draft",
    details: null,
    details_version: 0,
    review_notes: [],
    blanks: [],
    documents: [],
    sources: attachments.map((a) => ({ id: a.id, filename: a.filename, role: a.role }))
  }, attachments)
  void executeDraft(entry, attachments, { scenario: o.scenario ?? null, effective_date: effective })
  logger.info({ sub: user.sub, packet: entry.id, files: attachments.length, pages }, "aor_packet: draft started")
  return entry
}

// ---------- Details ----------

export function ownedPacket(user: Pick<PacketUser, "sub">, id: string): PacketEntry & { details: PacketDetails } {
  const entry = getJob(id)
  if(!entry || entry.created_by.sub !== user.sub) throw new PacketRefused("No AOR packet of yours was found.")
  if(entry.status === "running") throw new PacketBusy("These files are still being read. Try again when that finishes.")
  if(!entry.details) throw new PacketRefused("These files couldn't be read, so there's nothing to edit. Start a new packet.")
  return entry as PacketEntry & { details: PacketDetails }
}

// Dates come back as MM/DD/YYYY; anything that isn't a date is refused by name, never dropped. Carrier
// names follow the same rule as the read, so one typed on the page can't get around it.
function checkedDetails(details: PacketDetails): PacketDetails {
  const date = (value: string, what: string) => {
    if(!value) return ""
    const parsed = usDate(value)
    if(!parsed) throw new PacketRefused(`${ what } ("${ value }") must be a date like 01/05/2027.`)
    return parsed
  }
  return {
    ...details,
    date: date(details.date, "The letter date"),
    effective_date: date(details.effective_date, "The AOR effective date"),
    carriers: details.carriers.map((c) => ({
      ...c,
      name: carrierName(c.name),
      address: c.address.filter(Boolean),
      policies: c.policies.map((p) => {
        const name = p.number || p.line || "a policy"
        return { ...p, eff: date(p.eff, `The effective date of ${ name }`), exp: date(p.exp, `The expiration date of ${ name }`) }
      })
    }))
  }
}

export const needsRebuild = (entry: PacketEntry) => entry.stage === "built" && JSON.stringify(entry.details) !== entry.built_from

function currentPacket(user: PacketUser, id: string, baseVersion: number | undefined) {
  const entry = ownedPacket(user, id)
  if(baseVersion !== undefined && baseVersion !== entry.details_version) {
    throw new PacketStale("This packet's details changed since you opened them. Load the latest version, then make your changes again.")
  }
  return entry
}

function withDetails(entry: PacketEntry, details: PacketDetails): PacketEntry {
  const changed = JSON.stringify(details) !== JSON.stringify(entry.details)
  return { ...entry, details, details_version: entry.details_version + (changed ? 1 : 0), client_name: details.client.name || entry.client_name }
}

export function saveDetails(user: PacketUser, id: string, details: PacketDetails, baseVersion?: number): PacketEntry {
  const entry = currentPacket(user, id, baseVersion)
  return writeJob(withDetails(entry, checkedDetails(details)))
}

// ---------- Build ----------

function requireComplete(details: PacketDetails): Scenario {
  const missing: string[] = []
  if(!details.scenario) missing.push("the scenario (mid-term, quote or renewal)")
  if(!details.date) missing.push("the letter date")
  if(!details.effective_date) missing.push("the AOR effective date")
  if(!details.client.name) missing.push("the client's name")
  if(details.carriers.length === 0) missing.push("at least one carrier")
  details.carriers.forEach((c, i) => {
    if(!c.name) missing.push(`the name of carrier ${ i + 1 }`)
    if(c.policies.length === 0) missing.push(`a policy under ${ c.name || `carrier ${ i + 1 }` }`)
  })
  if(missing.length > 0) throw new PacketRefused(`Before building, add ${ missing.join("; ") }.`)

  const sortable = (d: string) => `${ d.slice(6) }${ d.slice(0, 2) }${ d.slice(3, 5) }`
  for(const p of details.carriers.flatMap((c) => c.policies)) {
    if(p.eff && p.exp && sortable(p.exp) <= sortable(p.eff)) throw new PacketRefused(`${ p.number || p.line || "A policy" } expires on or before its effective date. Check its dates.`)
  }
  return details.scenario!
}

// What the documents leave empty, for staff to see (never printed in them).
function blanksIn(details: PacketDetails): string[] {
  const { client, carriers } = details
  const blanks: string[] = []
  const check = (value: string, label: string) => void (value || blanks.push(label))
  check(client.signer, "Signer's name")
  check(client.title, "Signer's title")
  if(!client.street || !client.city || !client.state || !client.zip) blanks.push("Client's full mailing address")
  for(const c of carriers) {
    if(!c.wholesaler) {
      if(c.address.length === 0) blanks.push(`${ c.name }: carrier address`)
      check(c.agency_code, `${ c.name }: Boxwood's agency code`)
      check(c.current_agency, `${ c.name }: current agency`)
      check(c.current_producer, `${ c.name }: current producer`)
    }
    c.policies.forEach((p, i) => {
      const name = `${ c.name }, ${ p.number || p.line || `policy ${ i + 1 }` }`
      check(p.insured, `${ name }: named insured`)
      check(p.number, `${ name }: policy number`)
      check(p.eff, `${ name }: effective date`)
      check(p.exp, `${ name }: expiration date`)
      check(p.line, `${ name }: line of business`)
    })
  }
  return blanks
}

// Client, carrier and wholesaler names can run to 300 characters each and a filename to 255 bytes, so
// each part is cut to fit. The documents themselves print the names in full.
const filenamePart = (value: string, max: number) => sanitizeForFilename(value).slice(0, max).replace(/_+$/, "")

// Writes every file, or leaves none of them behind.
function writeAll(files: { filename: string; data: Buffer }[]): void {
  try {
    for(const { filename, data } of files) writeReport(filename, data)
  } catch(error) {
    removeAll(files.map((f) => f.filename))
    throw error
  }
}

// Clean-up only: a file that can't be removed is logged, never a failed build.
function removeAll(filenames: string[]): void {
  for(const filename of filenames) {
    try {
      removeReport(filename)
    } catch(error) {
      logger.warn({ err: error, filename }, "aor_packet: couldn't remove a document")
    }
  }
}

// A refused build saves nothing, `given` included, so the page's form and the record never disagree.
export async function buildPacket(user: PacketUser, id: string, given?: PacketDetails, baseVersion?: number): Promise<PacketEntry> {
  const start = currentPacket(user, id, baseVersion)
  const details = checkedDetails(given ?? start.details)
  const scenario = requireComplete(details)

  // A quote without a number goes out as "Quote", per the skill.
  const printed: PacketDetails = scenario === "quote"
    ? { ...details, carriers: details.carriers.map((c) => ({ ...c, policies: c.policies.map((p) => ({ ...p, number: p.number || "Quote" })) })) }
    : details

  const built: { document: Omit<PacketDocument, "filename">; stem: string; data: Buffer }[] = []
  const taken = new Set<string>()
  const add = (kind: PacketDocument["kind"], label: string, carrier: string | null, formats: PacketDocument["formats"], data: Buffer) => {
    const base = `${ filenamePart(details.client.name, 60) }_${ filenamePart(label, 120) }`
    let stem = base
    for(let n = 2; taken.has(stem.toLowerCase()); n++) stem = `${ base }_${ n }`
    taken.add(stem.toLowerCase())
    built.push({ document: { kind, label, carrier, formats }, stem, data })
  }

  try {
    for(const carrier of printed.carriers) {
      if(carrier.wholesaler) {
        add("wholesaler_letter", `Broker of Record Letter - ${ carrier.wholesaler } - ${ carrier.name }`, carrier.name, ["docx", "pdf"], await buildWholesalerLetter(printed, carrier))
        continue
      }
      const forms = Math.ceil(carrier.policies.length / ACORD_ROWS)
      for(let n = 0; n < forms; n++) {
        const rows = carrier.policies.slice(n * ACORD_ROWS, (n + 1) * ACORD_ROWS)
        add("acord36", `ACORD 36 - ${ carrier.name }${ forms > 1 ? ` (${ n + 1 } of ${ forms })` : "" }`, carrier.name, ["pdf"], await buildAcord36(printed, carrier, rows))
      }
      if(scenario === "quote") add("appointment_letter", `Appointment Letter - ${ carrier.name }`, carrier.name, ["docx", "pdf"], await buildAppointmentLetter(printed, carrier))
    }
    // Word only, so it can be edited before signing (Patrick's rule).
    add("acknowledgment", "AOR Acknowledgment", null, ["docx"], await buildAcknowledgment(printed, scenario))
  } catch(error) {
    if(error instanceof UnprintableText) throw new PacketRefused(error.message)
    throw error
  }

  // Refused if it was deleted, or its details changed, while this built.
  const latest = currentPacket(user, id, start.details_version)
  const builds = (latest.builds ?? 0) + 1
  const documents = built.map(({ document, stem }) => ({ ...document, filename: `${ stem }_${ id.slice(0, 8) }_${ builds }.${ document.formats[0] }` }))
  // The last documents go only once the new ones are written and on the record.
  writeAll(documents.map(({ filename }, i) => ({ filename, data: built[i].data })))
  const entry = writeJob({
    ...withDetails(latest, details),
    stage: "built",
    documents,
    files: Object.fromEntries(documents.map((d, i) => [`doc${ i + 1 }`, d.filename])),
    builds,
    blanks: blanksIn(printed),
    built_from: JSON.stringify(details),
    finished_at: new Date().toISOString()
  })
  removeAll(Object.values(latest.files ?? {}))
  logger.info({ sub: user.sub, packet: id, scenario, documents: built.length }, "aor_packet: built")
  return entry
}

// ---------- Carrier rules ----------

const NOTES_PATH = path.join(import.meta.dirname, "..", "..", "assets", "aor-packet", "carrier-notes.md")

// Which section of carrier-notes.md applies, by the start of its heading.
const NOTE_RULES: { heading: string; applies: (d: PacketDetails) => boolean }[] = [
  { heading: "Frankenmuth", applies: (d) => d.carriers.some((c) => /\b(frankenmuth|ansur|patriot)\b/i.test(c.name)) },
  { heading: "Wholesalers", applies: (d) => d.carriers.some((c) => c.wholesaler) }
]

// Staff-facing only; these never go in the documents.
export function carrierNotes(details: PacketDetails | null): { title: string; items: string[] }[] {
  if(!details) return []
  const sections = readFileSync(NOTES_PATH, "utf8").split(/^## /m).slice(1).map((s) => {
    const [title, ...lines] = s.split("\n")
    return { title: title.trim(), items: lines.map((l) => l.replace(/^- /, "").trim()).filter(Boolean) }
  })
  const matched = sections.filter((s) => NOTE_RULES.some((r) => s.title.startsWith(r.heading) && r.applies(details)))
  return matched.map((s) => ({ ...s, items: [...s.items, "Boxwood's copy of these rules may be old. Confirm with the underwriter."] }))
}
