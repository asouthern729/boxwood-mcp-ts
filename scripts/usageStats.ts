// Usage counts from the log src/utils/usageLog.ts keeps (<STATE_ROOT>/usage/*.jsonl):
//   npx tsx scripts/usageStats.ts [--by user|tool|page|day|kind|channel|scope|customer|user-customer]
//     [--since 2026-12-01] [--channel claude-ai|app] [--kind tool|visit|action|download|preview]
//     [--user <email substring>] [--customer <custno>] [--no-names]
// Default --by user. "tool" groups MCP tool calls (Claude.ai and the page chats); "page" groups
// web-app activity by tool page. Logging started with the deploy that added this script.
// "scope" groups tool calls by what they were about (one customer, several, the book, uploaded
// files). "customer" and "user-customer" count the tool calls that returned a customer's AMS360
// data, with each customer's number and name looked up in AMS360 now: the log itself holds only the
// custid. A call that returned more customers than the log itemises (a search or list) counts under
// "(search/list, not itemised)". --no-names prints customer numbers only. Customer data was first
// logged on 2026-12-05; earlier tool calls have no scope.
import "dotenv/config"
import { parseArgs } from "node:util"
import { pool } from "../src/db.js"
import { customerLabels } from "../src/utils/usageReport.js"
import { readUsage } from "../src/utils/usageLog.js"
import type { UsageRecord } from "../src/utils/usageLog.js"

const { values } = parseArgs({
  options: {
    by: { type: "string", default: "user" },
    since: { type: "string" },
    channel: { type: "string" },
    kind: { type: "string" },
    user: { type: "string" },
    customer: { type: "string" },
    "no-names": { type: "boolean", default: false }
  }
})

const who = (r: UsageRecord) => r.email ?? r.sub ?? "(unknown)"

const NOT_ITEMISED = "(search/list, not itemised)"

const allRecords = readUsage()
const found = await customerLabels(allRecords.flatMap((r) => r.custids ?? [])).catch((error: unknown) => {
  console.error(`Couldn't look customers up in AMS360 (${ (error as Error).message || error }); showing raw custids.\n`)
  return new Map<string, { custno: string; name: string }>()
})
// custid → "#1234  Name" (or "#1234" with --no-names).
const labels = new Map([...found].map(([id, { custno, name }]) => [id, { custno, label: values["no-names"] || !name ? `#${ custno }` : `#${ custno }  ${ name }` }]))
const customerKeys = (r: UsageRecord): string[] => {
  if(!r.scope?.startsWith("customer")) return []
  if(!r.custids) return [NOT_ITEMISED]
  return r.custids.map((id) => labels.get(id)?.label ?? `(custid ${ id }, not found)`)
}

const keyOf: Record<string, (r: UsageRecord) => string | string[]> = {
  user: who,
  tool: (r) => r.tool ? `${ r.channel.padEnd(9) }  ${ r.tool }` : "",
  page: (r) => r.page ?? "",
  day: (r) => r.at.slice(0, 10),
  kind: (r) => `${ r.channel.padEnd(9) }  ${ r.kind }`,
  channel: (r) => r.channel,
  scope: (r) => r.tool ? r.scope ?? "(none)" : "",
  customer: customerKeys,
  "user-customer": (r) => customerKeys(r).map((c) => `${ who(r).padEnd(32) }  ${ c }`)
}

const key = keyOf[values.by!]
if(!key) {
  console.error(`--by must be one of: ${ Object.keys(keyOf).join(", ") }`)
  process.exit(1)
}

const records = allRecords.filter((r) =>
  (!values.since || r.at >= values.since) &&
  (!values.channel || r.channel === values.channel) &&
  (!values.kind || r.kind === values.kind) &&
  (!values.user || who(r).toLowerCase().includes(values.user.toLowerCase())) &&
  (!values.customer || (r.custids ?? []).some((id) => labels.get(id)?.custno === values.customer)))

const rows = new Map<string, { count: number; errors: number; users: Set<string>; last: string }>()
for(const r of records) for(const k of [key(r)].flat()) {
  if(!k) continue
  const row = rows.get(k) ?? { count: 0, errors: 0, users: new Set(), last: "" }
  row.count++
  if(r.isError) row.errors++
  row.users.add(who(r))
  if(r.at > row.last) row.last = r.at
  rows.set(k, row)
}

const sorted = [...rows.entries()].sort((a, b) => values.by === "day" ? a[0].localeCompare(b[0]) : b[1].count - a[1].count)
for(const [k, { count, errors, users, last }] of sorted) {
  const usersCol = values.by === "user" ? "" : `  (${ users.size } user${ users.size === 1 ? "" : "s" })`
  const errorsCol = errors ? `  ${ errors } error${ errors === 1 ? "" : "s" }` : ""
  console.log(`${ String(count).padStart(6) }  ${ k }${ usersCol }${ errorsCol }  last ${ last.slice(0, 16).replace("T", " ") } UTC`)
}
console.log(`\n${ records.length } event${ records.length === 1 ? "" : "s" }`)

await pool.end()
