import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import type { ProposalPremiumSummary } from "./clProposalDoc.js"
import type { SlotLine } from "./clProposalLines.js"
import { spreadsheetPolids } from "./documentLinks.js"
import { RENEWAL_PREMIUM_SUMMARY_OUTPUT_DIR, readManifest as readPremiumManifest, type RenewalPremiumSummaryManifestEntry } from "./renewalPremiumSummaryArchive.js"
import { lobLabel, type RenewalPremiumSummaryCellMapEntry } from "./renewalPremiumSummaryWorkbook.js"
import { readCells, type CellReading } from "./xlsxCellPatch.js"

// The CL Renewal Summary's Premium Summary page, filled from its linked Renewal Premium Spreadsheet
// (Andrew, 2026-11-21 — reversing Patrick's 2026-10-07 "no premium page", per his call today).
//
// - Rows are the spreadsheet's rows for this summary's policy terms (shared polids — documentLinks.ts),
//   in the spreadsheet's columns minus Policy #: Coverage | Carrier | Current | Renewal | % Change
//   (Patrick, "CL Ren Summary Change", 2026-12-17). Premiums are per policy, and a package policy is
//   several sections, so they're never put on the sections.
// - Printed whenever a linked spreadsheet exists, complete or not: account managers want the page in
//   every summary even when it's blank or incomplete (same email). A summary with no spreadsheet yet
//   has no page; generating the spreadsheet syncs it in (renewalSummaryPremiumSync.ts).
// - A Total row always, even on a single line (Andrew, 2026-12-18), styled apart by dataTable. A
//   column's total only prints once every row has that figure, so no partial total reaches a client:
//   until then the Renewal total reads "Renewals pending" (Andrew, 2026-12-18 — the same as the tools
//   app's spreadsheet preview), and Current/% Change read "—". A line with a $0 Current and no
//   renewal yet doesn't hold up the Renewal total: it's a policy with no premium in AMS360, whose
//   renewal is expected to be $0 too, so it counts as $0 (Andrew, 2026-12-18). The line itself still
//   shows "—" until AMS360 has its renewal term.
// - The spreadsheet's figures are what the tool wrote from AMS360 (AMS360 is the trigger — see
//   premiumSections in renewalPremiumSummaryArchive.ts). They win over an uploaded quote's premium;
//   the quote's figure is kept only as internal provenance (not printed).
//
// signature captures what the page shows (rows and totals), so a spreadsheet change only rebuilds the
// summaries whose page would actually change (renewalSummaryPremiumSync.ts).

export type LinkedPremiums = { summary?: ProposalPremiumSummary; signature: string | null }

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 })
// As the tools app's spreadsheet view prints it.
const percent = (n: number) => `${ n > 0 ? "+" : "" }${ n.toFixed(1) }%`
const change = (current: number | null, renewal: number | null) => current && renewal !== null ? percent((renewal - current) / current * 100) : "—"
const amount = (n: number | null) => n === null ? "—" : money(n)
const RENEWALS_PENDING = "Renewals pending"

type SheetRow = { sheet: RenewalPremiumSummaryManifestEntry; row: RenewalPremiumSummaryCellMapEntry }
type PageRow = { title: string; carrier: string; current: number | null; renewal: number | null }

// Rows archived before cell_map recorded carrier/current/renewal read them from the workbook's
// columns D/C/E instead.
async function pageRows(rows: SheetRow[]): Promise<PageRow[]> {
  const missing = (r: SheetRow) => r.row.carrier === undefined || r.row.current === undefined || r.row.renewal === undefined
  const bySheet = new Map<string, SheetRow[]>()
  for(const r of rows.filter(missing)) bySheet.set(r.sheet.filename, [...(bySheet.get(r.sheet.filename) ?? []), r])

  const read = new Map<SheetRow, Map<string, CellReading>>()
  for(const [filename, sheetRows] of bySheet) {
    const cells = await readCells(readFileSync(path.join(RENEWAL_PREMIUM_SUMMARY_OUTPUT_DIR, filename)), 1, sheetRows.flatMap((r) => ["C", "D", "E"].map((col) => `${ col }${ r.row.row }`)))
    for(const r of sheetRows) read.set(r, cells)
  }

  return rows.map((r) => {
    const cells = read.get(r)
    const cell = (col: string) => cells?.get(`${ col }${ r.row.row }`)
    const num = (col: string) => {
      const c = cell(col)
      return c?.kind === "number" ? c.value : null
    }
    const text = cell("D")
    return {
      title: rowTitle(r.row),
      carrier: r.row.carrier ?? (text?.kind === "text" ? text.text : "—"),
      current: r.row.current !== undefined ? r.row.current : num("C"),
      renewal: r.row.renewal !== undefined ? r.row.renewal : num("E")
    }
  })
}

// The spreadsheet rows for these terms — cheap (no workbook reads), for deciding whether a summary
// needs rebuilding. Empty when no linked spreadsheet has them.
function linkedRows(polids: string[]): SheetRow[] {
  if(polids.length === 0) return []
  const wanted = new Set(polids)
  return readPremiumManifest()
    .filter((sheet) => existsSync(path.join(RENEWAL_PREMIUM_SUMMARY_OUTPUT_DIR, sheet.filename)))
    .filter((sheet) => [...spreadsheetPolids(sheet)].some((polid) => wanted.has(polid)))
    .flatMap((sheet) => (sheet.cell_map ?? [])
      .filter((row) => row.polids?.some((polid) => wanted.has(polid)))
      .map((row) => ({ sheet, row })))
}

const rowTitle = (row: RenewalPremiumSummaryCellMapEntry) => row.kind === "known" ? lobLabel(row.code) : row.title ?? row.polnos.join(", ")

// The page's version, bumped when its layout changes so every linked summary rebuilds once.
const PAGE_VERSION = 3

function signatureOf(rows: SheetRow[]): string {
  return JSON.stringify([PAGE_VERSION, rows.map((r) => [r.sheet.filename, r.row.row, rowTitle(r.row), r.row.carrier ?? null, r.row.current ?? null, r.row.renewal ?? null])])
}

// What a summary for these terms would print now — just the signature, for change detection.
export function premiumSignature(polids: string[]): string | null {
  const rows = linkedRows(polids)
  return rows.length > 0 ? signatureOf(rows) : null
}

// A column's total, or null until every row has its figure.
const totalOf = (values: (number | null)[]) => values.every((v) => v !== null) ? values.reduce<number>((sum, v) => sum + v!, 0) : null

// The Premium Summary page for a CL Renewal Summary built from these terms. quoteLines: the document's
// lines, whose uploaded-quote premiums (if any) are recorded in the internal `comment` (not printed).
export async function linkedPremiumSummary(polids: string[], quoteLines: SlotLine[]): Promise<LinkedPremiums> {
  const sheetRows = linkedRows(polids)
  if(sheetRows.length === 0) return { signature: null }

  const rows = await pageRows(sheetRows)
  const current = totalOf(rows.map((r) => r.current))
  const renewal = totalOf(rows.map((r) => r.renewal ?? (r.current === 0 ? 0 : null)))

  const quoted = quoteLines.filter((l) => l.comment && l.premium?.amount != null).map((l) => `${ l.title }: ${ money(l.premium!.amount!) }`)
  const sheets = [...new Set(sheetRows.map((r) => r.sheet.client_name + " (" + r.sheet.renewal_date_label + ")"))]

  return {
    summary: {
      headers: ["Coverage", "Carrier", "Current", "Renewal", "% Change"],
      fractions: [0.24, 0.25, 0.15, 0.22, 0.14],
      exactWidths: true,
      rightAlign: [false, false, true, true, true],
      rows: rows.map((r) => [r.title, r.carrier || "—", amount(r.current), amount(r.renewal), change(r.current, r.renewal)]),
      totalRow: ["TOTAL", "", amount(current), renewal === null ? RENEWALS_PENDING : money(renewal), change(current, renewal)],
      notes: [
        "Current premiums are for the expiring policy term. A renewal premium shows — until the renewal has been received; the total reads \"Renewals pending\" until every renewal is in.",
        "All amounts are subject to change at binding and to audit."
      ],
      comment: `Premiums from the Renewal Premium Spreadsheet (${ sheets.join("; ") }) — the AMS360 premiums. Check them against the spreadsheet before sending.${ quoted.length > 0 ? ` Uploaded quote premiums, for comparison: ${ quoted.join(" | ") }.` : "" }`
    },
    signature: signatureOf(sheetRows)
  }
}
