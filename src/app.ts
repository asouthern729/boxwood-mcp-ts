import "dotenv/config"
import express from "express"
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js"
import { allowedHosts } from "./config/config.js"
import { logger } from "./utils/logger.js"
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
import { router as jobsRouter } from "./routes/jobs.js"
import { router as assistantRouter } from "./routes/assistant.js"
import { router as siteRouter } from "./routes/site.js"

const app = express()

// Liveness probe for the container HEALTHCHECK. Registered ahead of the Host-header check, which
// would reject the probe's Host of 127.0.0.1 in production.
app.get("/healthz", (_req, res) => {
  res.type("text/plain").send("ok\n")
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

process.on("SIGINT", () => {
  process.exit(0)
})
