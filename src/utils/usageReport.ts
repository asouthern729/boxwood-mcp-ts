import ExcelJS from "exceljs"
import { runReadOnlyQuery } from "../db.js"
import { agencyWallClockParts, bindableAgencyDate } from "./localTime.js"
import { chicagoToUtc } from "./jobStatus.js"
import type { UsageRecord } from "./usageLog.js"

// The weekly usage report emailed to Andrew and Patrick on Fridays at 5pm (scripts/weeklyUsageReport.ts), built from
// the usage log (usageLog.ts). Patrick asked who is accessing which customer accounts, so the
// report centres on that. The log holds only custids; customer numbers and names are looked up in
// AMS360 when the report is built and appear only in the report itself.

export type CustomerLabel = { custno: string; name: string }

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// custid → customer number and display name, from AMS360 as it is now.
export async function customerLabels(ids: Iterable<string>): Promise<Map<string, CustomerLabel>> {
  const custids = [...new Set(ids)].filter((id) => UUID_PATTERN.test(id))
  if(custids.length === 0) return new Map()

  const rows = await runReadOnlyQuery(
    "SELECT custid::text AS custid, custno, firmnamecust, dba, lastname, firstname FROM afw_customer WHERE custid = ANY($1::uuid[])",
    [custids]
  ) as { custid: string; custno: number; firmnamecust: string | null; dba: string | null; lastname: string | null; firstname: string | null }[]

  return new Map(rows.map((c) => {
    const name = c.firmnamecust?.trim() || c.dba?.trim() || [c.lastname?.trim(), c.firstname?.trim()].filter(Boolean).join(", ")
    return [c.custid.toLowerCase(), { custno: String(c.custno), name }]
  }))
}

// Names staff know the tools by. Anything not listed shows its tool name.
const TOOL_LABELS: Record<string, string> = {
  customer_lookup: "Customer lookup",
  policy_query: "Policy lookup",
  claim_lookup: "Claim lookup",
  invoice_lookup: "Invoice lookup",
  certificate_lookup: "Certificate lookup",
  activity_feed: "Activity feed",
  risk_profile: "Pre-Renewal Review",
  cl_renewal_summary: "CL Renewal Summary",
  pl_renewal_summary: "PL Renewal Summary",
  renewal_premium_spreadsheet: "Renewal Premium Spreadsheet",
  pl_renewal_premium_change: "PL Renewal Premium Change",
  upcoming_renewals: "Upcoming renewals",
  book_summary: "Book summary",
  download_report: "Morning download report",
  download_report_workbook: "Morning download workbook",
  employee_lookup: "Employee lookup",
  policy_check: "Policy Check",
  policy_check_results: "Policy Check",
  coverage_gap_analysis: "Coverage Gap Analysis",
  coverage_gap_results: "Coverage Gap Analysis",
  coverage_comparison: "Coverage Comparison",
  coverage_comparison_results: "Coverage Comparison",
  proposal_builder: "Proposal Builder",
  benefits_guide_draft: "Benefits Guide",
  benefits_guide_status: "Benefits Guide",
  benefits_guide_answer: "Benefits Guide",
  benefits_guide_build: "Benefits Guide",
  premium_audit_draft: "Premium Audit",
  premium_audit_status: "Premium Audit",
  premium_audit_update: "Premium Audit",
  premium_audit_build: "Premium Audit"
}

export const toolLabel = (tool: string) => TOOL_LABELS[tool] ?? (tool.startsWith("board_") ? "Roadmap board" : tool)

const pageLabel = (page: string) => page.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ")

const where = (r: UsageRecord) => r.channel === "claude-ai" ? "Claude.ai" : r.page ? `Tools app: ${ pageLabel(r.page) }` : "Tools app"

const who = (r: UsageRecord) => r.email ?? r.sub ?? "(unknown)"

// ---------- The week ----------

export type ReportWeek = { start: Date; end: Date; label: string }

// The report covers Friday 5:00pm to the next Friday 5:00pm, Central (Andrew, 2026-12-05: it's
// emailed Friday at 5pm). CRON_TZ keeps 5pm local through DST, and chicagoToUtc does the same here.
export const REPORT_CUTOFF_HOUR = 17
const FRIDAY = 5
// The job fires on the minute; a run a little early (clock skew) still counts as that Friday's.
const EARLY_TOLERANCE_MS = 10 * 60_000

const PERIOD_LABEL = (y: number, m: number, d: number) =>
  `${ new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) }, 5:00 PM`

// The week ending at a Friday 5pm Central. With no date, the most recent Friday 5pm (today's, once
// it has come); with a YYYY-MM-DD, the week ending on the Friday on or after it.
export function reportWeek(endingOn?: string): ReportWeek {
  let friday: Date
  if(endingOn) {
    const [y, m, d] = endingOn.split("-").map(Number)
    friday = new Date(Date.UTC(y, m - 1, d))
    if(Number.isNaN(friday.getTime())) throw new Error(`Bad date "${ endingOn }": expected YYYY-MM-DD`)
    friday.setUTCDate(friday.getUTCDate() + ((FRIDAY - friday.getUTCDay() + 7) % 7))
  } else {
    const now = agencyWallClockParts(new Date(Date.now() + EARLY_TOLERANCE_MS))
    friday = new Date(Date.UTC(now.year, now.month - 1, now.day))
    let daysBack = (friday.getUTCDay() - FRIDAY + 7) % 7
    if(daysBack === 0 && now.hour < REPORT_CUTOFF_HOUR) daysBack = 7
    friday.setUTCDate(friday.getUTCDate() - daysBack)
  }

  const [y, m, d] = [friday.getUTCFullYear(), friday.getUTCMonth() + 1, friday.getUTCDate()]
  const end = chicagoToUtc(y, m, d, REPORT_CUTOFF_HOUR, 0)
  // Wall-clock 7 days back, not 168 hours, so a DST change doesn't shift the start by an hour.
  const start = chicagoToUtc(y, m, d - 7, REPORT_CUTOFF_HOUR, 0)
  const prior = new Date(Date.UTC(y, m - 1, d - 7))
  return { start, end, label: `${ PERIOD_LABEL(prior.getUTCFullYear(), prior.getUTCMonth() + 1, prior.getUTCDate()) } – ${ PERIOD_LABEL(y, m, d) } CT` }
}

// ---------- Figures ----------

type UserRow = {
  user: string
  toolCalls: number
  customers: Set<string>
  customerCalls: number
  searches: number
  bookCalls: number
  uploadCalls: number
  visits: number
  downloads: number
  last: string
}

type AccessRow = { at: string; user: string; where: string; tool: string; custid: string }

export type WeeklyUsage = {
  week: ReportWeek
  users: UserRow[]
  access: AccessRow[]
  tools: { tool: string; calls: number; users: Set<string>; errors: number }[]
  pages: { user: string; page: string; visits: number; actions: number; downloads: number }[]
  labels: Map<string, CustomerLabel>
}

export async function weeklyUsage(all: UsageRecord[], week: ReportWeek): Promise<WeeklyUsage> {
  const [from, to] = [week.start.toISOString(), week.end.toISOString()]
  const records = all.filter((r) => r.at >= from && r.at < to).sort((a, b) => a.at.localeCompare(b.at))

  const users = new Map<string, UserRow>()
  const tools = new Map<string, WeeklyUsage["tools"][number]>()
  const pages = new Map<string, WeeklyUsage["pages"][number]>()
  const access: AccessRow[] = []

  for(const r of records) {
    const u = who(r)
    const row = users.get(u) ?? { user: u, toolCalls: 0, customers: new Set(), customerCalls: 0, searches: 0, bookCalls: 0, uploadCalls: 0, visits: 0, downloads: 0, last: "" }
    users.set(u, row)
    if(r.at > row.last) row.last = r.at

    if(r.kind === "tool" && r.tool) {
      row.toolCalls++
      if(r.scope === "book") row.bookCalls++
      if(r.scope === "uploaded") row.uploadCalls++
      if(r.scope === "customer" || r.scope === "customers") {
        if(r.custids) {
          row.customerCalls++
          for(const custid of r.custids) {
            row.customers.add(custid)
            access.push({ at: r.at, user: u, where: where(r), tool: toolLabel(r.tool), custid })
          }
        } else {
          row.searches++
        }
      }

      const label = toolLabel(r.tool)
      const t = tools.get(label) ?? { tool: label, calls: 0, users: new Set(), errors: 0 }
      t.calls++
      t.users.add(u)
      if(r.isError) t.errors++
      tools.set(label, t)
    }

    if(r.channel === "app" && r.page && r.kind !== "tool") {
      if(r.kind === "visit") row.visits++
      if(r.kind === "download") row.downloads++
      const key = `${ u }|${ r.page }`
      const p = pages.get(key) ?? { user: u, page: pageLabel(r.page), visits: 0, actions: 0, downloads: 0 }
      if(r.kind === "visit") p.visits++
      else if(r.kind === "action") p.actions++
      else if(r.kind === "download" || r.kind === "preview") p.downloads++
      pages.set(key, p)
    }
  }

  return {
    week,
    users: [...users.values()].sort((a, b) => b.customers.size - a.customers.size || b.toolCalls - a.toolCalls || a.user.localeCompare(b.user)),
    access,
    tools: [...tools.values()].sort((a, b) => b.calls - a.calls),
    pages: [...pages.values()].sort((a, b) => a.user.localeCompare(b.user) || b.visits - a.visits),
    labels: await customerLabels(access.map((a) => a.custid))
  }
}

// ---------- Email text ----------

const plural = (n: number, word: string) => `${ n } ${ word }${ n === 1 ? "" : "s" }`

export function usageEmailText(u: WeeklyUsage): string {
  const allCustomers = new Set(u.access.map((a) => a.custid))
  const toolCalls = u.users.reduce((n, r) => n + r.toolCalls, 0)

  const lines = [
    `Boxwood tools usage, ${ u.week.label }.`,
    "",
    `${ u.users.length === 1 ? "1 person" : `${ u.users.length } people` } used the tools: ${ plural(toolCalls, "tool call") }, ${ plural(allCustomers.size, "customer account") } looked up in AMS360.`,
    ""
  ]

  if(u.users.length === 0) {
    lines.push("Nobody used the tools this week.")
  } else {
    lines.push("By person (customer accounts looked up / tool calls / page visits):")
    for(const r of u.users) lines.push(`  ${ r.user }: ${ r.customers.size } / ${ r.toolCalls } / ${ r.visits }`)
  }

  lines.push(
    "",
    "The attached workbook lists every customer account each person pulled up through the tools (Customer Access tab), with summaries by person, customer, tool and page.",
    "",
    "What's counted: a customer account is counted when a tool returned that customer's AMS360 data, whether asked in Claude.ai or on a page in the tools app. A search or list that returned more than 5 customers is counted as a search, without the customers. Work on uploaded files (Policy Check, Coverage Gap, Proposal Builder and so on) isn't tied to a customer. Customer data starts on December 5, 2026."
  )
  return lines.join("\n")
}

// ---------- Workbook ----------

const COLORS = { brandGreen: "FF459361", gray: "FF6B6B6B", dark: "FF231F20", white: "FFFFFFFF", border: "FFD9D9D9" } as const
const BORDER: Partial<ExcelJS.Borders> = Object.fromEntries(["top", "bottom", "left", "right"].map((side) => [side, { style: "thin", color: { argb: COLORS.border } }]))

// Excel dates carry no time zone: a Date whose UTC digits are the Central wall-clock time.
const excelTime = (iso: string) => bindableAgencyDate(agencyWallClockParts(new Date(iso)))

type Column = { header: string; width: number; numFmt?: string }

function addSheet(workbook: ExcelJS.Workbook, name: string, title: string, subtitle: string, columns: Column[], rows: unknown[][]) {
  const sheet = workbook.addWorksheet(name, { views: [{ state: "frozen", ySplit: 4 }] })
  sheet.columns = columns.map(({ width }) => ({ width }))
  const lastCol = sheet.getColumn(columns.length).letter

  sheet.mergeCells(`A1:${ lastCol }1`)
  sheet.mergeCells(`A2:${ lastCol }2`)
  sheet.getRow(1).height = 30
  sheet.getCell("A1").value = title
  sheet.getCell("A1").font = { name: "Arial", size: 14, bold: true, color: { argb: COLORS.brandGreen } }
  sheet.getCell("A1").alignment = { vertical: "middle" }
  sheet.getCell("A2").value = subtitle
  sheet.getCell("A2").font = { name: "Arial", size: 10, italic: true, color: { argb: COLORS.gray } }
  sheet.getCell("A2").alignment = { wrapText: true, vertical: "top" }
  sheet.getRow(2).height = 28

  // ExcelJS can't add a table with no rows; an empty week gets one placeholder row.
  const body = rows.length ? rows : [columns.map((_c, i) => i === 0 ? "(none this week)" : null)]
  sheet.addTable({
    name: name.replace(/\W/g, ""),
    ref: "A4",
    headerRow: true,
    style: { theme: "TableStyleLight1", showRowStripes: false },
    columns: columns.map(({ header }) => ({ name: header, filterButton: true })),
    rows: body
  })

  columns.forEach((col, i) => {
    const header = sheet.getRow(4).getCell(i + 1)
    header.font = { name: "Arial", size: 11, bold: true, color: { argb: COLORS.white } }
    header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.brandGreen } }
    header.border = BORDER
    for(let r = 0; r < body.length; r++) {
      const cell = sheet.getRow(5 + r).getCell(i + 1)
      cell.font = { name: "Arial", size: 10.5, color: { argb: COLORS.dark } }
      cell.border = BORDER
      if(col.numFmt) cell.numFmt = col.numFmt
    }
  })
}

const TIME_FMT = "ddd m/d/yyyy h:mm AM/PM"

export async function usageWorkbook(u: WeeklyUsage): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  const customer = (custid: string) => u.labels.get(custid) ?? { custno: "", name: "(not found in AMS360)" }
  const sub = `${ u.week.label }. Times are Central.`

  addSheet(workbook, "By Person", "Tools usage by person", sub, [
    { header: "Person", width: 32 },
    { header: "Customer Accounts", width: 19 },
    { header: "Customer Lookups", width: 18 },
    { header: "Searches & Lists", width: 17 },
    { header: "Book-wide", width: 12 },
    { header: "Uploaded Files", width: 15 },
    { header: "All Tool Calls", width: 15 },
    { header: "Page Visits", width: 12 },
    { header: "Downloads", width: 12 },
    { header: "Last Active", width: 24, numFmt: TIME_FMT }
  ], u.users.map((r) => [r.user, r.customers.size, r.customerCalls, r.searches, r.bookCalls, r.uploadCalls, r.toolCalls, r.visits, r.downloads, excelTime(r.last)]))

  addSheet(workbook, "Customer Access", "Customer accounts looked up", `${ sub } One row per customer per tool call that returned that customer's AMS360 data.`, [
    { header: "When", width: 24, numFmt: TIME_FMT },
    { header: "Person", width: 32 },
    { header: "Customer #", width: 12 },
    { header: "Customer", width: 36 },
    { header: "Tool", width: 28 },
    { header: "Where", width: 30 }
  ], u.access.map((a) => [excelTime(a.at), a.user, customer(a.custid).custno, customer(a.custid).name, a.tool, a.where]))

  const byCustomer = new Map<string, { calls: number; users: Set<string> }>()
  for(const a of u.access) {
    const c = byCustomer.get(a.custid) ?? { calls: 0, users: new Set() }
    c.calls++
    c.users.add(a.user)
    byCustomer.set(a.custid, c)
  }
  addSheet(workbook, "By Customer", "Customer accounts and who looked them up", sub, [
    { header: "Customer #", width: 12 },
    { header: "Customer", width: 36 },
    { header: "Lookups", width: 10 },
    { header: "People", width: 60 }
  ], [...byCustomer.entries()]
    .sort((a, b) => b[1].calls - a[1].calls)
    .map(([custid, c]) => [customer(custid).custno, customer(custid).name, c.calls, [...c.users].sort().join(", ")]))

  addSheet(workbook, "By Tool", "Tool calls", `${ sub } Claude.ai and the tools app's page chats together.`, [
    { header: "Tool", width: 30 },
    { header: "Calls", width: 10 },
    { header: "People", width: 10 },
    { header: "Errors", width: 10 }
  ], u.tools.map((t) => [t.tool, t.calls, t.users.size, t.errors]))

  addSheet(workbook, "Tools App Pages", "Tools app pages", `${ sub } A visit is counted once per person and page per half hour.`, [
    { header: "Person", width: 32 },
    { header: "Page", width: 28 },
    { header: "Visits", width: 10 },
    { header: "Actions", width: 10 },
    { header: "Downloads", width: 12 }
  ], u.pages.map((p) => [p.user, p.page, p.visits, p.actions, p.downloads]))

  return Buffer.from(await workbook.xlsx.writeBuffer())
}
