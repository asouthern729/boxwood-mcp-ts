// Usage counts from the log src/utils/usageLog.ts keeps (<STATE_ROOT>/usage/*.jsonl):
//   npx tsx scripts/usageStats.ts [--by user|tool|page|day|kind|channel] [--since 2026-12-01]
//     [--channel claude-ai|app] [--kind tool|visit|action|download|preview] [--user <email substring>]
// Default --by user. "tool" groups MCP tool calls (Claude.ai and the page chats); "page" groups
// web-app activity by tool page. Logging started with the deploy that added this script.
import "dotenv/config"
import { parseArgs } from "node:util"
import { readUsage } from "../src/utils/usageLog.js"
import type { UsageRecord } from "../src/utils/usageLog.js"

const { values } = parseArgs({
  options: {
    by: { type: "string", default: "user" },
    since: { type: "string" },
    channel: { type: "string" },
    kind: { type: "string" },
    user: { type: "string" }
  }
})

const who = (r: UsageRecord) => r.email ?? r.sub ?? "(unknown)"

const keyOf: Record<string, (r: UsageRecord) => string> = {
  user: who,
  tool: (r) => r.tool ? `${ r.channel.padEnd(9) }  ${ r.tool }` : "",
  page: (r) => r.page ?? "",
  day: (r) => r.at.slice(0, 10),
  kind: (r) => `${ r.channel.padEnd(9) }  ${ r.kind }`,
  channel: (r) => r.channel
}

const key = keyOf[values.by!]
if(!key) {
  console.error(`--by must be one of: ${ Object.keys(keyOf).join(", ") }`)
  process.exit(1)
}

const records = readUsage().filter((r) =>
  (!values.since || r.at >= values.since) &&
  (!values.channel || r.channel === values.channel) &&
  (!values.kind || r.kind === values.kind) &&
  (!values.user || who(r).toLowerCase().includes(values.user.toLowerCase())))

const rows = new Map<string, { count: number; errors: number; users: Set<string>; last: string }>()
for(const r of records) {
  const k = key(r)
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
