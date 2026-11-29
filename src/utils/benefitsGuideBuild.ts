import { execFile } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { PDFDocument } from "pdf-lib"
import type { GuideConfig } from "./benefitsGuideAnalysis.js"
import { PdfConverterUnavailableError, pdfForDocx } from "./docxToPdf.js"
import { DocToolError } from "./docToolClaude.js"
import { logger } from "./logger.js"

// Runs the skill's own scripts (vendored in assets/employee-benefit-guide/scripts, CommonJS) on a
// config: validate_config.js, then build_guide.js for the guide + 2-page overview. Then the skill's
// render check (check_output.py) done here: page counts from LibreOffice's PDF, and a warning when
// the overview isn't exactly 2 pages.

const run = promisify(execFile)
const SCRIPTS = path.join(import.meta.dirname, "..", "..", "assets", "employee-benefit-guide", "scripts")
const SCRIPT_TIMEOUT_MS = 2 * 60 * 1000

const AGENCY = { name: "Boxwood Insurance Group", website: "www.boxwoodins.com" }

// Settles what software owns, whatever came back: agency, logo, no charts.
export function normalizeConfig(config: GuideConfig, logoPath: string | null): GuideConfig {
  const employer = { ...(config.employer as Record<string, unknown> | undefined) }
  if(logoPath) employer.logo = logoPath
  else delete employer.logo
  const contributions = config.contributions ? { ...(config.contributions as Record<string, unknown>) } : undefined
  if(contributions) delete contributions.chart
  return {
    ...config,
    employer,
    agency: AGENCY,
    ...(contributions ? { contributions } : {}),
    sections: (config.sections ?? []).map((s) => Array.isArray(s.blocks)
      ? { ...s, blocks: (s.blocks as { type?: string }[]).filter((b) => b.type !== "barchart" && b.type !== "chart") }
      : s)
  }
}

// Yellow ==flags== left anywhere in the config.
export function countFlags(config: GuideConfig): number {
  let n = 0
  const walk = (v: unknown): void => {
    if(typeof v === "string") n += (v.match(/==[^=]+==/g) ?? []).length
    else if(Array.isArray(v)) v.forEach(walk)
    else if(v && typeof v === "object") Object.entries(v).forEach(([k, x]) => { if(k !== "_readme") walk(x) })
  }
  walk(config)
  return n
}

// The ==flagged== texts left in the config, for a question listing what still needs an answer.
export function flaggedTexts(config: GuideConfig): string[] {
  const found: string[] = []
  const walk = (v: unknown) => {
    if(typeof v === "string") found.push(...(v.match(/==[^=]+==/g) ?? []).map((m) => (v.length <= 120 ? v : m).replace(/==/g, "").trim()))
    else if(Array.isArray(v)) v.forEach(walk)
    else if(v && typeof v === "object") Object.entries(v).forEach(([k, x]) => { if(k !== "_readme") walk(x) })
  }
  walk(config)
  return [...new Set(found)]
}

export const includesNotices = (config: GuideConfig) => (config.sections ?? []).some((s) => s.id === "notices" && s.enabled !== false)

type ScriptResult = { ok: boolean; stdout: string }

async function runScript(script: string, args: string[]): Promise<ScriptResult> {
  try {
    const { stdout } = await run(process.execPath, [path.join(SCRIPTS, script), ...args], { timeout: SCRIPT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 })
    return { ok: true, stdout }
  } catch(error) {
    const e = error as { stdout?: string; stderr?: string; code?: number }
    if(typeof e.code === "number" && e.stdout !== undefined) return { ok: false, stdout: `${ e.stdout }\n${ e.stderr ?? "" }` }
    throw error
  }
}

const listAfter = (stdout: string, heading: string, marker: string) => {
  const at = stdout.indexOf(heading)
  if(at === -1) return []
  return stdout.slice(at + heading.length).split("\n").map((l) => l.trim()).filter((l) => l.startsWith(marker)).map((l) => l.slice(marker.length).trim())
}

export async function validateConfig(configPath: string): Promise<{ errors: string[]; warnings: string[] }> {
  const { ok, stdout } = await runScript("validate_config.js", [configPath])
  const errors = listAfter(stdout, "ERRORS:", "x ")
  if(!ok && errors.length === 0) throw new Error(`validate_config.js failed: ${ stdout.slice(0, 500) }`)
  return { errors, warnings: listAfter(stdout, "WARNINGS:", "- ") }
}

async function pageCount(docxPath: string): Promise<number | null> {
  try {
    const { buffer } = await pdfForDocx(docxPath)
    return (await PDFDocument.load(buffer)).getPageCount()
  } catch(error) {
    if(error instanceof PdfConverterUnavailableError) return null
    logger.warn({ err: error, docxPath }, "benefits_guide: page count failed")
    return null
  }
}

export type BuiltGuide = { guide: Buffer; overview: Buffer; warnings: string[] }

// Builds into <dir>/out and returns both documents; the caller stores them under its own names.
export async function buildGuide(dir: string, config: GuideConfig): Promise<BuiltGuide> {
  const configPath = path.join(dir, "config.json")
  const outDir = path.join(dir, "out")
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  writeFileSync(configPath, JSON.stringify(config, null, 1))

  const { ok, stdout } = await runScript("build_guide.js", [configPath, "--out", outDir])
  const files = readdirSync(outDir).filter((f) => f.endsWith(".docx"))
  const guide = files.find((f) => f.endsWith("_Benefits_Guide.docx"))
  const overview = files.find((f) => f.endsWith("_Benefits_Overview.docx"))
  if(!ok || !guide || !overview) {
    logger.error({ stdout: stdout.slice(0, 2000) }, "benefits_guide: build_guide.js failed")
    throw new DocToolError("The guide couldn't be built from these details. Run the build again; if it keeps failing, let Andrew know.")
  }
  return {
    guide: readFileSync(path.join(outDir, guide)),
    overview: readFileSync(path.join(outDir, overview)),
    warnings: listAfter(stdout, "WARNINGS:", "- ")
  }
}

export async function countPages(guidePath: string, overviewPath: string): Promise<{ pages?: { guide: number; overview: number }; warnings: string[] }> {
  const [guide, overview] = await Promise.all([pageCount(guidePath), pageCount(overviewPath)])
  if(guide === null || overview === null) return { warnings: [] }
  return {
    pages: { guide, overview },
    warnings: overview !== 2 ? [`The employee overview is ${ overview } pages, not 2. Shorten the overview text or answer with fewer benefits on page 2.`] : []
  }
}
