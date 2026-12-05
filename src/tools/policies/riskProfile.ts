import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import * as z from "zod"
import { publicBaseUrl } from "../../config/config.js"
import { describeGaps } from "../../utils/coverageGaps.js"
import { splitBondOnly } from "../../utils/policyLineOfBusiness.js"
import { storeDownload } from "../../utils/downloadStore.js"
import { errorResult, textResult } from "../../utils/mcpHelpers.js"
import { logger } from "../../utils/logger.js"
import { resolveClPolicies } from "../../utils/clPolicyData.js"
import { generateRiskProfile } from "../../utils/riskProfileGenerate.js"
import { noteCustomers } from "../../utils/usageLog.js"

const DOCX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

// Policy resolution, per-policy exposure queries, and the multi-policy combine/dedupe logic live in
// utils/clPolicyData.ts, shared with cl_renewal_summary (which builds this same document plus
// coverage limits) — see that file for the client-confirmed behavior behind each query. The
// build+archive step lives in utils/riskProfileGenerate.ts, shared with scripts/monthlyRiskProfiles.ts.
export function registerRiskProfileTool(server: McpServer) {
  server.registerTool(
    "risk_profile",
    {
      description: "Builds a branded \"Pre-Renewal Review\" Word document (.docx) for one or more commercial-lines policies — the current expiring program's exposure schedules (Named Insureds, Locations, Property Coverage, General Liability Exposure, Equipment, Vehicles, Drivers, Workers' Comp Exposure), for the CSR and client to review together ahead of the renewal. Called ad hoc (not tied to download_report) — pass customer_name, polno, and/or custid to identify the policy/policies (customer_name matches only customers with current commercial policies, so a client's separate employee-benefits account with a similar name is never a competing match — no need to call customer_lookup first). Commercial lines only (typeofbus=2); resolves to the customer's current in-force term(s) (poleffdate/polexpdate bracketing today — not the renewalrptflag column, which can lag behind a term already bound early for next year). Sections with no data are omitted entirely rather than shown empty. No premium appears anywhere in the document. The cover lists each policy's carrier and line of business, for a single policy too. The General Liability and Workers' Comp tables carry an intentionally blank \"Renewal Exposure\"/\"Renewal Payroll\" column for the live meeting — never populate these. Property Coverage is one row per address (Building Limit / BPP Limit split columns, plus a blank \"Description\" column for staff to annotate by hand at the renewal meeting) — not policy-wide coverage lines. MULTIPLE POLICIES IN ONE DOCUMENT: if the polno/custid filters resolve to more than one current commercial policy for the SAME customer (e.g. custid alone, or a polno fragment matching several of that customer's policies), they're combined into a single .docx instead of erroring — one cover page (its Carrier | Line of Business table lists every policy; the current-period/renewal-date lines show the first policy's dates), and Named Insureds merged and deduped across policies (up to 12 policies at once). Every other section's rows are simply combined with no per-row \"Policy #\" tag, since in practice each section's data only ever comes from one of the combined policies anyway. If the filters instead match several policies across DIFFERENT customers (an ambiguous polno with no custid), that's treated as ambiguous as before — no document is built; narrow with a more specific polno or add custid. A 24-hour download link is always returned — there is no email-sending here; share the link with the CSR directly. Every generated document is also archived to <OUTPUT_ROOT>/cl-risk-profile/ (kept 30 days) with a manifest.json entry (csr_code, csr_name, client_name, polnos, generated_at, renewal_date, renewal_date_label) that backs the CSR-grouped risk-profile index page — at most one archived file per policy (polid) at a time, or per exact combined policy set — regenerating the same single policy, or the same combination of policies, overwrites its own prior copy rather than accumulating.",
      inputSchema: {
        polno: z.string().describe("Partial match against policy number or short policy number — narrows to one customer's current, in-force commercial policy/policies (combine with custid to disambiguate if needed). Matching more than one policy for the same customer combines them into one document; matching across different customers is treated as ambiguous.").optional(),
        custid: z.string().uuid().describe("Filter to a specific customer's current commercial policy/policies — with no polno, that customer's current commercial policies renewing within renewal_within_days (default 90) are combined into one document").optional(),
        customer_name: z.string().describe("Partial, case-insensitive match against the customer's name (DBA, firm name, or first/last) — matched ONLY among customers with a current in-force commercial policy, so a client's separate employee-benefits/personal account with a similar name never competes with the commercial one. Prefer this over resolving a name through customer_lookup first. Combine with polno/custid to narrow further.").optional(),
        renewal_within_days: z.number().int().positive().describe("Only include policies whose renewal (polexpdate) falls within this many days from today. Defaults to 90 for an account-level request (customer_name/custid with no polno) — same default as renewal_premium_spreadsheet — so policies not renewing until much later (e.g. a surety bond renewing next spring) stay out of the document. Pass a larger value to widen it. No default when a polno is given (that policy is included whenever it renews).").optional()
      }
    },
    async ({ polno, custid, customer_name, renewal_within_days }) => {
      try {
        const resolution = await resolveClPolicies({ polno, custid, customer_name, renewal_within_days })

        if(resolution.kind === "error") return errorResult(resolution.error)
        if(resolution.kind === "ambiguous") return textResult(resolution.payload)
        noteCustomers(resolution.matches.map((m) => m.custid))

        const { clientName } = resolution
        // Bonds have no coverage records in AMS360: left out, and never a document on their own.
        const { kept: matches, bonds } = await splitBondOnly(resolution.matches)
        const bondPolnos = bonds.map((b) => b.polno.trim())
        if(matches.length === 0) {
          return textResult({
            message: `No Pre-Renewal Review built for ${ clientName }: ${ bondPolnos.length === 1 ? `the only policy in range (${ bondPolnos[0] }) is a bond` : `every policy in range (${ bondPolnos.join(", ") }) is a bond` }, and AMS360 holds no coverage details for bonds to summarize. To include later renewals, pass a larger renewal_within_days or a specific polno.`,
            bond_only_polnos: bondPolnos
          })
        }
        const primaryPolicy = matches[0]
        const { buffer, filename, includedSections, combining, polnoLabel, coverageGaps } = await generateRiskProfile(matches, clientName)
        const token = storeDownload(buffer, filename, DOCX_MIME_TYPE)
        const downloadUrl = `${ publicBaseUrl }/downloads/${ token }`

        return textResult({
          message: combining
            ? `Built the combined Pre-Renewal Review for ${ clientName } (${ matches.length } policies: ${ polnoLabel }) — ${ includedSections.length } section(s) included: ${ includedSections.join(", ") }.`
            : `Built the Pre-Renewal Review for ${ clientName } (policy ${ primaryPolicy.polno }) — ${ includedSections.length } section(s) included: ${ includedSections.join(", ") }.`,
          download_url: downloadUrl,
          included_sections: includedSections,
          ...(bondPolnos.length > 0 ? { skipped_bond_polnos: bondPolnos } : {}),
          // For the CSR, never the client: tell the user plainly which lines didn't make it in.
          ...(coverageGaps.length > 0 ? { coverage_gaps: coverageGaps, coverage_gaps_note: `Check before sending: ${ describeGaps(coverageGaps) }. These lines are on the policy in AMS360 but have no exposure section in the document.` } : {})
        })
      } catch(error) {
        logger.error({ err: error, polno, custid, customer_name }, "risk_profile failed")
        return errorResult(error)
      }
    }
  )
}
