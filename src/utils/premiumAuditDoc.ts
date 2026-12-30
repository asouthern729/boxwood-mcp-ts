import { Document, LineRuleType, Packer, Paragraph, SectionType } from "docx"
import { blocksPiece, createLayout, lines, moneyColumns, tablePiece, type Block, type BlockPiece, type Piece } from "./docLayout.js"
import {
  BULLETS, BULLET_NUMBERING, CHAR, COVER_MARGINS, FOOTER_STYLE, PAGE_HEIGHT, PAGE_WIDTH, body, closingFooter,
  coverPage as brandCover, dataTable, interiorFooter, interiorHeader, run, sectionOpener, subHeader
} from "./proposalBrand.js"
import {
  basisTotals, billedTotal, dollars, dollarsAndCents, exposure, feesTotal, labels, netChange, premiumChange, showsClassPremium, showsEstimates
} from "./premiumAuditFigures.js"
import type { AuditDetails, AuditLine } from "./premiumAuditStore.js"
import { aboutParagraphs, calculatedNote, changeLabel, netLabel, nextSteps, type NextStep } from "./premiumAuditText.js"

// The Premium Audit Review a client gets after a premium audit. Sections, their order and what's left
// out (rates, a prepared date, any note about how the figures were read) follow Patrick's
// premium-audit-summary skill. The look is Boxwood's house style (proposalBrand.ts), like every other
// client-facing document (Patrick, 2026-11-21), with the Pre-Renewal Review's margins and page fitting.

const MARGIN_X = 900
const TEXT_WIDTH = PAGE_WIDTH - 2 * MARGIN_X
const MARGINS = { top: 1300, right: MARGIN_X, bottom: 900, left: MARGIN_X, header: 400, footer: 400 }
const PAGE_USABLE_HEIGHT = Math.floor(0.97 * (PAGE_HEIGHT - MARGINS.top - MARGINS.bottom))
const CLOSING_PAGE_HEIGHT = Math.floor(0.92 * (PAGE_HEIGHT - MARGINS.top - 2900))
const SECTION_GAP = 560
const OPENER_HEIGHT = 1050
const SUB_HEADER_HEIGHT = 580

const layout = createLayout(TEXT_WIDTH)

// ---------- Pieces ----------

const heading = (text: string) => blocksPiece(SUB_HEADER_HEIGHT, () => [subHeader(text)], { keepWithNext: true })
const paragraph = (text: string) => blocksPiece(140 + 276 * lines(text, TEXT_WIDTH, 98), () => [body(text)])

// A short table that never splits, under its own heading. The last row is the result.
function shortTable(title: string | null, headers: string[], rows: string[][], fractions: number[]): Piece {
  const height = (title ? SUB_HEADER_HEIGHT : 0) + layout.pieceHeight(tablePiece(headers, rows, { fractions }))
  return blocksPiece(height, () => [
    ...(title ? [subHeader(title)] : []),
    dataTable(headers, rows.slice(0, -1), {
      fractions, keepBlank: true, tableWidth: TEXT_WIDTH, keepWithNext: true, totalRow: rows.at(-1), rightAlign: moneyColumns(rows, headers.length)
    })
  ])
}

function bulletParagraph(lead: string | null, text: string, nested = false): Paragraph {
  return new Paragraph({
    numbering: { reference: BULLETS, level: 0 },
    indent: nested ? { left: 1000, hanging: 280 } : undefined,
    keepLines: true,
    spacing: { before: 40, after: 60 },
    children: [...(lead ? [run(`${ lead } `, { size: 20, bold: true })] : []), run(text, { size: 20 })]
  })
}

function stepPiece(step: NextStep): Piece {
  const height = 100 + 240 * lines(`${ step.lead } ${ step.text }`, TEXT_WIDTH - 560, 98)
    + (step.points ?? []).reduce((h, p) => h + 100 + 240 * lines(p, TEXT_WIDTH - 1000, 98), 0)
  return blocksPiece(height, () => [bulletParagraph(step.lead, step.text), ...(step.points ?? []).map((p) => bulletParagraph(null, p, true))])
}

// ---------- Sections ----------

type SectionBody = { title: string; pieces: Piece[] }

function summarySection(d: AuditDetails): SectionBody {
  // A deposit or a prior audit on one line makes "Estimated" wrong for the shared column.
  const estimated = d.lines.every((l) => l.compared_with === "estimated") ? "Estimated Premium" : "Premium Before Audit"
  const rows = d.lines.map((l) => [l.lob, l.carrier, l.term, dollars(l.estimated_premium!), dollars(l.audited_premium!), dollars(premiumChange(l))])
  return {
    title: "Audit Result Summary",
    pieces: [shortTable(null, ["Line of Business", "Carrier", "Audited Term", estimated, "Audited Premium", "Amount Due / (Credit)"],
      [...rows, [netLabel(d), " ", " ", " ", " ", dollars(netChange(d))]], [22, 22, 20, 12, 12, 12])]
  }
}

function exposureTable(l: AuditLine): Piece {
  const label = labels(l)
  const estimates = showsEstimates(l), premiums = showsClassPremium(l)
  const difference = estimates && !premiums
  const headers = ["Class Code", "Description", "Premium Basis",
    ...(estimates ? [`${ label.estimatedExposure } Exposure`] : []), `${ label.audited } Exposure`,
    ...(premiums ? [`${ label.audited } Premium`] : []), ...(difference ? ["Difference"] : [])]

  const rows = l.classes.map((c) => [
    c.code, [c.description, c.location].filter(Boolean).join(" — "), c.basis,
    ...(estimates ? [c.estimated === null ? "—" : exposure(c.estimated, c.basis)] : []), exposure(c.audited!, c.basis),
    ...(premiums ? [dollars(c.audited_premium!)] : []), ...(difference ? [c.estimated === null ? "—" : exposureChange(c.audited! - c.estimated, c.basis)] : [])
  ])
  const totals = basisTotals(l).map((t) => [
    " ", `Annual Total — ${ t.basis === "Subcontracted Cost" ? "Sub Costs" : t.basis }`, " ",
    ...(estimates ? [t.estimated === null ? "—" : exposure(t.estimated, t.basis)] : []), exposure(t.audited, t.basis),
    ...(premiums ? [" "] : []), ...(difference ? [t.estimated === null ? "—" : exposureChange(t.audited - t.estimated, t.basis)] : [])
  ])
  return tablePiece(headers, [...rows, ...totals], { keepBlank: true, boldRows: totals.map((_, i) => rows.length + i), rightAlign: headers.map((_, i) => i > 2) })
}

const exposureChange = (value: number, basis: AuditLine["classes"][number]["basis"]) => (value < 0 ? `(${ exposure(-value, basis) })` : exposure(value, basis))

function lineSection(l: AuditLine): SectionBody {
  const label = labels(l)
  const change = premiumChange(l)
  const detail: [string, string][] = [
    ["Audited Term", l.term], ["Carrier", l.carrier],
    ...(l.policy_number ? [["Policy Number", l.policy_number] as [string, string]] : []),
    ...(l.policy_period && l.policy_period !== l.term ? [["Policy Period", l.policy_period] as [string, string]] : [])
  ]
  const pieces: Piece[] = [
    tablePiece(["Policy Detail", " "], detail, { fractions: [30, 70], keepBlank: true }),
    heading("Exposure Detail"),
    exposureTable(l)
  ]

  if(l.fees.length > 0) {
    // Workers' comp charges print as one figure, never itemized (the skill's fees rule).
    const title = l.workers_comp ? "Workers Comp Fees" : l.fees_label || "Fees and Charges"
    const items = !l.workers_comp && l.fees_itemized ? l.fees.map((f) => [f.description, dollars(f.amount)]) : []
    pieces.push(shortTable(title, ["Description", "Amount"], [...items, [items.length > 0 ? `Total ${ title }` : title, dollars(feesTotal(l))]], [70, 30]))
  }

  pieces.push(shortTable("Premium Reconciliation", ["Description", "Amount"], [
    [`${ label.estimatedPremium } Premium`, dollars(l.estimated_premium!)],
    [`${ label.audited } Premium`, dollars(l.audited_premium!)],
    [changeLabel(change), dollars(Math.abs(change))]
  ], [70, 30]))

  pieces.push(heading("What Changed and Why"), ...l.narrative.split(/\n+/).filter((t) => t.trim()).map(paragraph))
  const note = calculatedNote(l)
  if(note) pieces.push(paragraph(note))
  return { title: l.lob, pieces }
}

function billedSection(d: AuditDetails): SectionBody {
  const total = billedTotal(d)
  return {
    title: total < 0 ? "Total Credit" : "Total Amount Due",
    pieces: [shortTable(null, ["Description", "Amount"], [...d.billed.map((b) => [b.description, dollarsAndCents(b.amount)]), [total < 0 ? "Total Credit" : "Total Amount Due", dollarsAndCents(total)]], [70, 30])]
  }
}

// ---------- Page fitting ----------

type Item = Piece | "break"

const pad = (n: number) => String(n).padStart(2, "0")

const opener = (title: string, index: number, total: number): BlockPiece => blocksPiece(OPENER_HEIGHT, (_startsPage, breakBefore) => sectionOpener({
  eyebrowText: `Section ${ pad(index + 1) } of ${ pad(total) }`, title, compact: true, before: 0, pageBreak: breakBefore, textWidth: TEXT_WIDTH
}), { keepWithNext: true })

const sectionGap = () => blocksPiece(SECTION_GAP, (startsPage) => (startsPage ? [] : [
  new Paragraph({ spacing: { before: 0, after: 0, line: SECTION_GAP, lineRule: LineRuleType.EXACT }, children: [] })
]))

// As the Pre-Renewal Review does: a section starts a new page only when it won't fit on this one.
function layoutSections(sections: Piece[][]): Item[] {
  let cursor = 0
  const out: Item[] = []
  for(const section of sections) {
    const height = section.reduce((h, p) => h + layout.pieceHeight(p), 0)
    if(cursor > 0 && SECTION_GAP + height > PAGE_USABLE_HEIGHT - cursor) {
      out.push("break")
      cursor = 0
    } else if(cursor > 0) {
      out.push(sectionGap())
      cursor += SECTION_GAP
    }
    out.push(...section)
    cursor = cursor + height <= PAGE_USABLE_HEIGHT ? cursor + height : (cursor + height) % PAGE_USABLE_HEIGHT
  }
  return out
}

function renderFlow(items: Item[]): Block[] {
  let breakNext = false
  return items.flatMap((item, i) => {
    if(item === "break") {
      breakNext = true
      return []
    }
    const blocks = layout.render([item], breakNext || i === 0, breakNext)
    breakNext = false
    return blocks
  })
}

// The closing page holds as many whole sections as fit above the contact band, so a line's exposure
// table and its reconciliation stay together (the skill's rule). Only a What Happens Next too long for
// that page is cut.
function splitClosing(sections: Piece[][]): { flow: Block[]; closing: Block[] } {
  const height = (from: number) => sections.slice(from).flat().reduce((h, p) => h + layout.pieceHeight(p), 0) + SECTION_GAP * (sections.length - 1 - from)
  let first = sections.length
  while(first > 0 && height(first - 1) <= CLOSING_PAGE_HEIGHT) first--
  if(first < sections.length) {
    return {
      flow: renderFlow(layoutSections(sections.slice(0, first))),
      closing: layout.render(sections.slice(first).flatMap((s, i) => (i > 0 ? [sectionGap(), ...s] : s)), true)
    }
  }
  const { before, closing } = layout.splitForClosing(sections.at(-1)!, CLOSING_PAGE_HEIGHT, { breakBefore: true })
  return { flow: [...renderFlow(layoutSections(sections.slice(0, -1))), ...before], closing }
}

// ---------- Document ----------

function coverPage(d: AuditDetails): Block[] {
  return brandCover({
    eyebrow: "Premium Audit Review",
    title: d.client_name,
    titleAccent: `Audited term ${ d.policy_term }`,
    preparedFor: {
      headline: ["Your premium audit,", "explained."],
      facts: [["Named Insured", d.client_name], ["Audited Policy Term", d.policy_term], ["Prepared By", "Boxwood Insurance Group"]]
    },
    preparedBy: d.lines.map((l) => [l.lob, l.carrier]),
    preparedByEyebrow: d.lines.length > 1 ? "Audited Policies" : "Audited Policy"
  })
}

// The details must have passed auditIssues: every figure used here is there.
export async function buildPremiumAuditDoc(d: AuditDetails): Promise<Buffer> {
  const bodies: SectionBody[] = [
    { title: "About This Audit", pieces: aboutParagraphs(d).map(paragraph) },
    // With one line it would only repeat that line's reconciliation (the skill).
    ...(d.lines.length > 1 ? [summarySection(d)] : []),
    ...d.lines.map(lineSection),
    ...(d.billed.length > 0 ? [billedSection(d)] : []),
    { title: "What Happens Next", pieces: nextSteps(d).map(stepPiece) }
  ]
  const { flow, closing } = splitClosing(bodies.map((b, i) => [opener(b.title, i, bodies.length), ...b.pieces]))

  const page = { size: { width: PAGE_WIDTH, height: PAGE_HEIGHT }, margin: MARGINS }
  const headers = { default: interiorHeader(d.client_name, { textWidth: TEXT_WIDTH }) }
  const doc = new Document({
    creator: "Boxwood Insurance Group",
    title: "Premium Audit Review",
    styles: { default: { document: { run: { font: "Arial", size: 20, color: CHAR } } }, paragraphStyles: [FOOTER_STYLE] },
    numbering: { config: [BULLET_NUMBERING] },
    sections: [
      { properties: { page: { size: page.size, margin: COVER_MARGINS } }, children: coverPage(d) },
      ...(flow.length > 0 ? [{ properties: { type: SectionType.NEXT_PAGE, page }, headers, footers: { default: interiorFooter({ textWidth: TEXT_WIDTH }) }, children: flow }] : []),
      { properties: { type: SectionType.NEXT_PAGE, page }, headers, footers: { default: closingFooter({ sideMargin: MARGIN_X, textWidth: TEXT_WIDTH }) }, children: closing }
    ]
  })
  return Buffer.from(await Packer.toBuffer(doc) as unknown as Uint8Array)
}
