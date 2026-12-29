import * as z from "zod"
import { createDocToolStore, type BaseJobEntry, type DocToolAttachment, type DocToolUser } from "./docToolStore.js"

// Storage for the AOR Packet page (Commercial, Andrew 2026-12-29), on the shared upload-and-run store
// (docToolStore.ts) under <OUTPUT_ROOT>/aor-packet/. One run record per packet: a draft read from the
// uploads, edited by staff, then built (and rebuilt) into the documents.

export type PacketRole = "policy"
export type PacketUser = DocToolUser
export type PacketAttachment = DocToolAttachment<PacketRole>

export const SCENARIOS = ["mid_term", "quote", "renewal"] as const
export type Scenario = typeof SCENARIOS[number]

// The most the details form can save; a read that finds more is refused rather than cut short.
export const MAX_CARRIERS = 30
export const MAX_POLICIES_PER_CARRIER = 60

const text = z.string().trim().max(300)

const PolicySchema = z.object({
  insured: text, number: text, eff: text, exp: text, line: text
})

const CarrierSchema = z.object({
  name: text,
  address: z.array(text).max(3),
  agency_code: text,
  current_agency: text,
  current_producer: text,
  wholesaler: text,
  policies: z.array(PolicySchema).max(MAX_POLICIES_PER_CARRIER)
})

// What the packet is built from: the skill's job.json. Unknown values are "".
export const DetailsSchema = z.object({
  scenario: z.enum(SCENARIOS).nullable(),
  date: text,
  effective_date: text,
  client: z.object({ name: text, street: text, city: text, state: text, zip: text, signer: text, title: text }),
  carriers: z.array(CarrierSchema).max(MAX_CARRIERS)
})

export type PacketDetails = z.infer<typeof DetailsSchema>
export type PacketCarrier = PacketDetails["carriers"][number]
export type PacketPolicy = PacketCarrier["policies"][number]

export type DocumentKind = "acord36" | "acknowledgment" | "wholesaler_letter" | "appointment_letter"
export type PacketDocument = {
  kind: DocumentKind
  label: string
  carrier: string | null
  filename: string
  formats: ("docx" | "pdf")[]
}

export type PacketEntry = BaseJobEntry<PacketRole> & {
  stage: "draft" | "built"
  details: PacketDetails | null
  // Goes up with every change to the details, so a save from an out-of-date form is refused.
  details_version: number
  review_notes: string[]
  blanks: string[]
  documents: PacketDocument[]
  // The details the current documents were built from, so the page can say when they're out of date.
  built_from?: string
  // Finished builds so far. Part of the filenames, so a rebuild never writes over the current documents.
  builds?: number
}

const store = createDocToolStore<PacketRole, PacketEntry>("aor-packet")

export const {
  saveAttachment, makeReadable, getOwnedAttachment, updateAttachment, deleteAttachment, readAttachmentDoc,
  writeJob, getJob, listJobs, createJob, finishRunning, reportPath, writeReport, reportSize, deleteJob, removeReport
} = store

export const attachmentSummary = (record: PacketAttachment) => store.attachmentSummary(record)

export const documentFor = (filename: string): PacketDocument | undefined =>
  listJobs().flatMap((j) => j.documents).find((d) => d.filename === filename)
