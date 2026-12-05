// Weekly tools usage report (Andrew, 2026-12-05): who used the tools last week and which customer
// accounts each person pulled up, emailed to Andrew and Patrick as a short summary plus a workbook.
// Run Fridays at 5:00pm CT by cron/crontab → cron/run-job.sh weekly-usage-report, covering the
// week since the previous Friday at 5:00pm.
//
//   npx tsx scripts/weeklyUsageReport.ts [--ending 2026-12-11] [--to a@x.com,b@y.com] [--out file.xlsx]
//     --ending   report the week ending that Friday at 5pm (any other date: the Friday after it);
//                default the most recent Friday 5pm
//     --to       recipients, in place of USAGE_REPORT_TO
//
// Recipients come from USAGE_REPORT_TO (set on the boxwood-jobs service in Portainer), a list of
// addresses separated by ";" (a "," works too). There's no default: unset, the job fails and the
// failure alert says so, rather than mailing a list kept in code.
//     --out      write the workbook to this path and print the email text instead of sending
import "dotenv/config"
import { writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { pool } from "../src/db.js"
import { recordJobSummary } from "../src/utils/jobStatus.js"
import { sendMailWithAttachment } from "../src/utils/mailer.js"
import { readUsage } from "../src/utils/usageLog.js"
import { reportWeek, usageEmailText, usageWorkbook, weeklyUsage } from "../src/utils/usageReport.js"

const XLSX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

const { values } = parseArgs({
  options: {
    ending: { type: "string" },
    to: { type: "string" },
    out: { type: "string" }
  }
})

async function main() {
  const week = reportWeek(values.ending)
  const usage = await weeklyUsage(readUsage(), week)
  const buffer = await usageWorkbook(usage)
  const text = usageEmailText(usage)
  const filename = `Boxwood_Tools_Usage_week_ending_${ new Date(week.end.getTime() - 60_000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" }) }.xlsx`
  const customers = new Set(usage.access.map((a) => a.custid)).size
  const summary = `${ usage.users.length } people, ${ customers } customer accounts, ${ week.label }`

  if(values.out) {
    writeFileSync(values.out, buffer)
    console.log(`[weeklyUsageReport] wrote ${ values.out } (${ summary })\n\n${ text }`)
    return
  }

  const to = (values.to ?? process.env.USAGE_REPORT_TO ?? "").split(/[;,]/).map((a) => a.trim()).filter(Boolean)
  if(to.length === 0) throw new Error("USAGE_REPORT_TO isn't set: give the report's recipients, separated by \";\"")
  await sendMailWithAttachment({
    to,
    subject: `Boxwood Tools Usage — ${ week.label }`,
    text,
    attachment: { filename, content: buffer, contentType: XLSX_MIME_TYPE }
  })
  recordJobSummary("weekly-usage-report", `Emailed: ${ summary }`)
  console.log(`[weeklyUsageReport] sent to ${ to.join(", ") } (${ summary })`)
}

main()
  .catch((error) => {
    console.error("[weeklyUsageReport] failed:", error)
    process.exitCode = 1
  })
  .finally(() => pool.end())
