import { readFileSync } from "node:fs"
import path from "node:path"
import { AlignmentType, BorderStyle, Document, ImageRun, Packer, Paragraph, ShadingType, Table, TableCell, TableLayoutType, TableRow, TextRun, WidthType } from "docx"
import { PDFDocument, PDFTextField, StandardFonts, type PDFFont } from "pdf-lib"
import type { PacketCarrier, PacketDetails, PacketPolicy, Scenario } from "./aorPacketStore.js"
import { UserFacingError } from "./errorResponse.js"

// The AOR packet's documents, a port of Patrick's boxwood-aor-packet skill (scripts/build_aor_packet.py):
// ACORD 36 PDFs, the client's acknowledgment letter, wholesaler broker of record letters and carrier
// appointment letters. The letters' wording is his, verbatim. Clients sign these and the
// acknowledgment protects Boxwood's E&O position, so don't reword them without asking him.
//
// assets/aor-packet/acord36-master.pdf is the skill's master saved without encryption (pdf-lib can't
// decrypt) and without its XFA layer, which would hide the filled values.

const ASSETS = path.join(import.meta.dirname, "..", "..", "assets")
const AGENCY = "Boxwood Insurance Group LLC"
const AGENCY_ADDRESS = ["3020 Stansberry Lane", "Ste 202", "Franklin, TN 37069"]
const AGENCY_PHONE = "615-245-5851"
const AGENCY_EMAIL = "yourfriends@boxwoodins.com"

// The form has seven policy rows; more go on another form.
export const ACORD_ROWS = 7

// ---------- ACORD 36 ----------

export class UnprintableText extends UserFacingError {}

function assertPrintable(font: PDFFont, value: string): void {
  for(const char of value.replace(/\n/g, "")) {
    try {
      font.encodeText(char)
    } catch {
      throw new UnprintableText(`"${ value.split("\n")[0] }" has a character the ACORD 36 can't print (${ char }). Retype it with plain characters.`)
    }
  }
}

// 8pt, shrunk to fit the box's width like the skill does.
function fittedSize(font: PDFFont, value: string, width: number): number {
  let size = 8
  while(size > 4.5 && Math.max(...value.split("\n").map((l) => font.widthOfTextAtSize(l, size))) > width - 4) size -= 0.25
  return size
}

export async function buildAcord36(details: PacketDetails, carrier: PacketCarrier, rows: PacketPolicy[]): Promise<Buffer> {
  const { client } = details
  const values: Record<string, string> = {
    Date1: details.date,
    Producer: [AGENCY, ...AGENCY_ADDRESS].join("\n"),
    PHONE: AGENCY_PHONE,
    EMAIL: AGENCY_EMAIL,
    Code: carrier.agency_code,
    InsCo: [carrier.name, ...carrier.address].filter(Boolean).join("\n"),
    CurrAgency: carrier.current_agency,
    CurrProd: carrier.current_producer,
    Producer2: AGENCY,
    CodeNumb: carrier.agency_code,
    Date2: details.effective_date,
    Title: client.title,
    CompanyName: client.name,
    Street: client.street,
    City: client.city,
    State: client.state,
    Zip: client.zip
  }
  for(let i = 1; i <= ACORD_ROWS; i++) {
    const row = rows[i - 1]
    values[`Name${ i }`] = row?.insured ?? ""
    values[`Policy${ i }`] = row?.number ?? ""
    values[`Eff${ i }`] = row?.eff ?? ""
    values[`Exp${ i }`] = row?.exp ?? ""
    values[`LOB${ i }`] = row?.line ?? ""
  }

  const pdf = await PDFDocument.load(readFileSync(path.join(ASSETS, "aor-packet", "acord36-master.pdf")))
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const form = pdf.getForm()
  const left = new Set(Object.keys(values))
  for(const field of form.getFields()) {
    const name = /([^.[\]]+)\[0\]$/.exec(field.getName())?.[1] ?? ""
    if(!(field instanceof PDFTextField) || !left.delete(name)) continue
    const value = values[name]
    assertPrintable(font, value)
    // Set whole rather than with setFontSize: pdf-lib can't parse the master's own appearance strings.
    const size = fittedSize(font, value, field.acroField.getWidgets()[0].getRectangle().width)
    for(const widget of field.acroField.getWidgets()) widget.setDefaultAppearance(`/Helv ${ size } Tf 0 g`)
    field.acroField.setDefaultAppearance(`/Helv ${ size } Tf 0 g`)
    field.setText(value || undefined)
  }
  // A form edition whose boxes were renamed must fail here, not go out half empty.
  if(left.size > 0) throw new Error(`ACORD 36 master is missing fields: ${ [...left].join(", ") }`)
  form.updateFieldAppearances(font)
  return Buffer.from(await pdf.save({ updateFieldAppearances: false }))
}

// ---------- Letters ----------

const FONT = "Arial", INK = "231F20", TINT = "E3F0E7"
const SIGNATURE_LINE = "_".repeat(39)

type ParaOptions = { after?: number; bold?: boolean; keepNext?: boolean; size?: number }

// "\n" becomes a line break within the paragraph.
function para(value: string, o: ParaOptions = {}): Paragraph {
  return new Paragraph({
    spacing: { before: 0, after: (o.after ?? 6) * 20 },
    keepNext: o.keepNext,
    keepLines: o.keepNext,
    children: value.split("\n").map((line, i) => new TextRun({ text: line, font: FONT, size: o.size ?? 21, color: INK, bold: o.bold, break: i > 0 ? 1 : 0 }))
  })
}

async function letter(children: (Paragraph | Table)[]): Promise<Buffer> {
  return Packer.toBuffer(new Document({
    creator: "Boxwood Insurance Group",
    sections: [{ properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 792, bottom: 792, left: 1296, right: 1296 } } }, children }]
  }))
}

function clientBlock({ client }: PacketDetails): string {
  const cityLine = `${ client.city }, ${ client.state } ${ client.zip }`.replace(/^[ ,]+|[ ,]+$/g, "")
  return [client.name, client.street, cityLine].filter(Boolean).join("\n")
}

const joinNames = (names: string[]) => (names.length < 2 ? names.join("") : `${ names.slice(0, -1).join(", ") } and ${ names.at(-1) }`)
const term = (p: PacketPolicy) => (p.eff && p.exp ? `${ p.eff } to ${ p.exp }` : p.eff || p.exp)

function policyTable(details: PacketDetails): Table {
  const widths = [2592, 2160, 2736, 2160]
  const line = { style: BorderStyle.SINGLE, size: 4, color: "000000" }
  const row = (values: string[], header = false) => new TableRow({
    tableHeader: header,
    cantSplit: true,
    children: values.map((value, i) => new TableCell({
      width: { size: widths[i], type: WidthType.DXA },
      borders: { top: line, bottom: line, left: line, right: line },
      shading: header ? { type: ShadingType.CLEAR, color: "auto", fill: TINT } : undefined,
      margins: { left: 108, right: 108 },
      children: [para(value, { size: 17, after: 0, bold: header })]
    }))
  })
  return new Table({
    width: { size: 9648, type: WidthType.DXA },
    columnWidths: widths,
    layout: TableLayoutType.FIXED,
    alignment: AlignmentType.CENTER,
    rows: [
      row(["Carrier", "Policy / quote no.", "Line of business", "Term"], true),
      ...details.carriers.flatMap((c) => c.policies.map((p) => row([c.name, p.number, p.line, term(p)])))
    ]
  })
}

function acknowledgmentLead(scenario: Scenario, names: string): string {
  switch(scenario) {
    case "mid_term": return `As we discussed, you wish to remain with ${ names } until your coverage renews on the existing renewal date. You have signed an Agent of Record letter that allows us to service your coverage until that time.`
    case "quote": return `As we discussed, you wish to have us represent you on the quote(s) from ${ names } ahead of your renewal date. You have signed an Agent of Record letter that allows us to work with the carrier(s) on your behalf.`
    case "renewal": return `As we discussed, we are taking over your account with ${ names } for the renewal. You have signed an Agent of Record letter that allows us to represent you with the carrier(s).`
  }
}

export async function buildAcknowledgment(details: PacketDetails, scenario: Scenario): Promise<Buffer> {
  const { client } = details
  const names = joinNames([...new Set(details.carriers.map((c) => c.name))])
  const what = scenario === "quote" ? "quotes" : "policies"
  const none = { style: BorderStyle.NONE, size: 0, color: "auto" }
  const signature = (lines: string[]) => new TableCell({
    width: { size: 4824, type: WidthType.DXA },
    borders: { top: none, bottom: none, left: none, right: none },
    margins: { left: 108, right: 108 },
    children: [para(`\n\n${ "_".repeat(31) }\n${ lines.join("\n") }`)]
  })

  return letter([
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 120 },
      children: [new ImageRun({ type: "png", data: readFileSync(path.join(ASSETS, "boxwood-logo.png")), transformation: logoSize(288) })]
    }),
    para(details.date),
    para(clientBlock(details)),
    para("Re: Agent of Record Acknowledgment", { bold: true }),
    para(`We are privileged you have selected Boxwood Insurance Group to handle your insurance needs effective ${ details.effective_date }. ${ acknowledgmentLead(scenario, names) }`),
    policyTable(details),
    para("", { after: 0 }),
    para(`The ${ what } above include exposures and/or coverages that were procured on the advice of another agent, based on information provided by you and that agent. Boxwood Insurance Group does not represent that the coverages we are taking over are adequate until we can complete a full review and discuss coverage changes with you. Until we receive and review full policies, applications, endorsements and underwriting information from you or the carrier, all ${ what } continue as written under the prior agent's placement.`),
    para("Time does not permit us in certain situations to conduct a full review and make recommendations before this change takes effect."),
    para("If you are unsure of your current coverages, please request complete policy copies and underwriting information from your prior agent so that you may review them for accuracy. If unavailable, Boxwood Insurance Group will request this information from the carrier(s), provide a coverage summary once received, and review it with you."),
    para("Until a full review is completed, there may be coverage gaps or exposures not presently identified. Boxwood Insurance Group cannot assess undisclosed or unknown exposures until we have access to policy and risk information."),
    para("By signing below, you acknowledge that we have discussed the above with you. We will promptly review your coverages and discuss recommendations with you once we are able to with the desired carrier.", { keepNext: true }),
    para("Thank you for your business and for choosing Boxwood Insurance Group.", { keepNext: true }),
    new Table({
      width: { size: 9648, type: WidthType.DXA },
      columnWidths: [4824, 4824],
      layout: TableLayoutType.FIXED,
      rows: [new TableRow({
        cantSplit: true,
        children: [
          signature(["Client signature", `Name: ${ client.signer }`, `Title: ${ client.title }`, "Date:"]),
          signature(["Boxwood Insurance Group", "Name:", "Title:", "Date:"])
        ]
      })]
    })
  ])
}

// Width in px at 96 dpi; the height follows the image.
function logoSize(width: number): { width: number; height: number } {
  const png = readFileSync(path.join(ASSETS, "boxwood-logo.png"))
  return { width, height: Math.round(width * png.readUInt32BE(20) / png.readUInt32BE(16)) }
}

function letterHeading(details: PacketDetails, carrier: PacketCarrier, addressee: string[]): Paragraph[] {
  const unique = (values: string[]) => [...new Set(values.filter(Boolean))].join(", ")
  const subject = [unique(carrier.policies.map((p) => p.insured)), unique(carrier.policies.map((p) => p.number))].filter(Boolean).join(" - ")
  return [
    para(clientBlock(details)),
    para(details.date),
    para(addressee.filter(Boolean).join("\n")),
    para(`Re: ${ subject }`, { bold: true }),
    para("To Whom It May Concern:")
  ]
}

function letterClosing({ client }: PacketDetails): Paragraph[] {
  const lines = [client.signer || "Printed name", client.title || "Title", client.name, "Date: ______________"]
  return [
    para("Sincerely,", { after: 0, keepNext: true }),
    ...lines.flatMap((line, i) => [
      para(`\n${ SIGNATURE_LINE }`, { after: 0, keepNext: true }),
      para(line, { after: 0, keepNext: i < lines.length - 1 })
    ])
  ]
}

export async function buildWholesalerLetter(details: PacketDetails, carrier: PacketCarrier): Promise<Buffer> {
  const who = `Boxwood Insurance Group and ${ carrier.wholesaler }`
  return letter([
    ...letterHeading(details, carrier, [carrier.wholesaler, `Carrier: ${ carrier.name }`]),
    para(`Effective ${ details.effective_date }, we appoint ${ who } as our exclusive insurance brokers with respect to the above referenced insurance. This appointment rescinds all previous appointments, and the authority contained herein shall remain in full force until cancelled in writing.`),
    para("This letter constitutes our desire to waive any subsequent option for a period of potential rescission of this authority. No rescission shall be granted."),
    para(`${ who } are authorized to negotiate directly with any interested company, including incumbents. Any mid-term carrier broker of record restrictions should be waived so that our coverage can be properly serviced.`),
    para(`This letter also constitutes your authority to furnish ${ who } with all information they may request as it pertains to our insurance contracts, rates, rating schedules, surveys, claims, reserves, retentions and other financial data needed to analyze our present and future insurance requirements.`),
    para(`${ who } shall not be responsible for any transaction, including but not limited to unearned commissions and/or errors and omissions arising out of the placement of any policies that preceded this letter of authority, and will not assume responsibility for any inadequacies until they have had sufficient opportunity to obtain and review the policies and other data requested.`),
    ...letterClosing(details)
  ])
}

export async function buildAppointmentLetter(details: PacketDetails, carrier: PacketCarrier): Promise<Buffer> {
  return letter([
    ...letterHeading(details, carrier, [carrier.name, ...carrier.address]),
    para(`Effective ${ details.effective_date }, we hereby appoint Boxwood Insurance Group as our exclusive insurance agency. The appointment of Boxwood Insurance Group rescinds all previous appointments, and the authority contained herein shall remain in full force until cancelled in writing.`),
    para("This letter constitutes our desire to waive any subsequent option for a period of potential rescission of this authority. No rescission shall be granted."),
    para("This letter also constitutes your authority to furnish Boxwood Insurance Group representatives with all information that they may request as it pertains to our insurance program."),
    para("Boxwood Insurance Group shall not be responsible for any transaction, including but not limited to unearned commissions and/or errors and omissions arising out of the placement of any policies that preceded this letter of authority."),
    ...letterClosing(details)
  ])
}
