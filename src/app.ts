import "dotenv/config"
import express from "express"
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js"
import { allowedHosts } from "./config/config.js"
import { logger } from "./utils/logger.js"
import { recordErrorLine } from "./utils/errorLog.js"
import { runReadOnlyQuery } from "./db.js"
import errorHandler from "./middleware/error/index.js"
import csp from "./middleware/csp/index.js"
import inputSanitation from "./middleware/inputSanitation/index.js"

// Routers
import { router as mcpRouter } from "./routes/mcp.js"
import { router as wellKnownRouter } from "./routes/wellKnown.js"
import { router as authRouter } from "./routes/auth.js"
import { router as downloadsRouter } from "./routes/downloads.js"
import { router as employeesRouter } from "./routes/employees.js"
import { router as reportsRouter } from "./routes/reports.js"
import { router as riskProfileRouter } from "./routes/riskProfile.js"
import { router as clRenewalSummaryRouter } from "./routes/clRenewalSummary.js"
import { router as plRenewalSummaryRouter } from "./routes/plRenewalSummary.js"
import { router as renewalPremiumSummariesRouter } from "./routes/renewalPremiumSummaries.js"
import { router as boardRouter } from "./routes/board.js"
import { router as plRenewalPremiumChangeRouter } from "./routes/plRenewalPremiumChange.js"
import { router as proposalBuilderRouter } from "./routes/proposalBuilder.js"
import { router as policyCheckRouter } from "./routes/policyCheck.js"
import { router as coverageComparisonRouter } from "./routes/coverageComparison.js"
import { router as coverageGapRouter } from "./routes/coverageGap.js"
import { router as benefitsGuideRouter } from "./routes/benefitsGuide.js"
import { router as aorPacketRouter } from "./routes/aorPacket.js"
import { router as premiumAuditRouter } from "./routes/premiumAudit.js"
import { router as jobsRouter } from "./routes/jobs.js"
import { router as assistantRouter } from "./routes/assistant.js"
import { router as siteRouter } from "./routes/site.js"

const app = express()

// Health probe for the container HEALTHCHECK: healthy only if the database answers a one-row read of
// afw_employee. Registered ahead of the Host-header check, which would reject the probe's Host of
// 127.0.0.1 in production. The probe gives up after 3s, so the check does too, a little sooner.
const HEALTH_DB_TIMEOUT_MS = 2_500

// Docker never restarts a container for being unhealthy, only when its process exits. So if the
// database check has failed without a break for this long (the probe runs every 30s), exit and let
// `restart: unless-stopped` start a fresh process with a fresh pool. Postgres being down outright
// would just restart-loop us, which is harmless and shows up in the host watchdog's alerts.
const HEALTH_EXIT_AFTER_MS = 3 * 60_000
let healthFailingSince: number | undefined

app.get("/healthz", async (_req, res) => {
  let timer: NodeJS.Timeout | undefined

  try {
    const rows = await Promise.race([
      runReadOnlyQuery("SELECT empcode FROM afw_employee LIMIT 1"),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ HEALTH_DB_TIMEOUT_MS }ms`)), HEALTH_DB_TIMEOUT_MS)
      })
    ])

    if(rows.length !== 1) throw new Error("afw_employee returned no rows")

    healthFailingSince = undefined
    res.type("text/plain").send("ok\n")
  } catch(err) {
    healthFailingSince ??= Date.now()
    const failingForMs = Date.now() - healthFailingSince
    logger.error({ err, failingForMs }, "healthz: database check failed")
    res.status(503).type("text/plain").send("db unavailable\n")

    if(failingForMs >= HEALTH_EXIT_AFTER_MS) {
      logger.fatal({ failingForMs }, "healthz: database unreachable for too long; exiting so Docker restarts the container")
      // Give pino's transport worker a moment to flush the line above.
      setTimeout(() => process.exit(1), 500)
    }
  } finally {
    clearTimeout(timer)
  }
})

// What createMcpExpressApp({ allowedHosts }) sets up, done by hand so /healthz can come first.
app.use(express.json())
app.use(hostHeaderValidation(allowedHosts))

// Mount routers
app.use(mcpRouter)
app.use(wellKnownRouter)
app.use(authRouter)
app.use(downloadsRouter)
app.use(employeesRouter)
app.use(reportsRouter)
app.use(riskProfileRouter)
app.use(clRenewalSummaryRouter)
app.use(plRenewalSummaryRouter)
app.use(renewalPremiumSummariesRouter)
app.use(boardRouter)
app.use(plRenewalPremiumChangeRouter)
app.use(proposalBuilderRouter)
app.use(policyCheckRouter)
app.use(coverageComparisonRouter)
app.use(coverageGapRouter)
app.use(benefitsGuideRouter)
app.use(aorPacketRouter)
app.use(premiumAuditRouter)
app.use(jobsRouter)
app.use(assistantRouter)
app.use(siteRouter)

app.use(csp)
app.use(inputSanitation)
app.use(errorHandler)

const PORT = Number(process.env.PORT) || 3000
const HOST = process.env.HOST

app.listen(PORT, HOST as any, () => {
  logger.info(`boxwood-mcp-ts listening on http://${ HOST ?? "0.0.0.0" }:${ PORT }/mcp`)
})

// Node still prints the error and exits; this only saves it first, since a crash's output goes with
// the container. Covers unhandled promise rejections too.
process.on("uncaughtExceptionMonitor", (err, origin) => {
  recordErrorLine("fatal", [{ err, origin }, "process crashed"])
})

process.on("SIGINT", () => {
  process.exit(0)
})
