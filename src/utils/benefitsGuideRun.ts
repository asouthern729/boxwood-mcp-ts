import { copyFileSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { applyToConfig, draftGuide, type GuideConfig, type GuideDocument } from "./benefitsGuideAnalysis.js"
import { buildGuide, countFlags, countPages, flaggedTexts, includesNotices, normalizeConfig, validateConfig } from "./benefitsGuideBuild.js"
import {
  OUTPUT_DIR, attachmentFilePath, createJob, finishRunning, getJob, getOwnedAttachment, markRunning, readAttachmentDoc, readFindings,
  saveFindings, workDir, writeJob, writeReport,
  type GuideAttachment, type GuideEntry, type GuideIntake, type GuideQuestion, type GuideUser
} from "./benefitsGuideStore.js"
import { DocToolError, MAX_TOTAL_PAGES } from "./docToolClaude.js"
import { logger } from "./logger.js"
import { UserFacingError, errorCause } from "./errorResponse.js"

// Starts and runs Employee Benefits Guide drafts and builds in the background (each takes minutes).
// Draft: read the documents → config + questions (benefitsGuideAnalysis.ts). Build: apply new
// answers → validate → the skill's scripts → guide + overview (benefitsGuideBuild.ts). A rebuild
// keeps the last good documents on the record until the new ones replace them.

export class GuideRefused extends UserFacingError {}
// The guide is mid-run; the route answers 409.
export class GuideBusy extends GuideRefused {}

export const MAX_NOTES_LENGTH = 4000
export const MAX_ANSWER_LENGTH = 2000

type Findings = { config: GuideConfig }

const genericFailure = (what: string) => `Something went wrong ${ what }. Try again; if it keeps failing, let Andrew know.`

// Fixes the config against the validator, at most twice, through Claude.
async function validated(dir: string, config: GuideConfig, logoPath: string | null): Promise<{ config: GuideConfig; warnings: string[]; newQuestions: { topic: string; question: string }[] }> {
  let current = normalizeConfig(config, logoPath)
  const newQuestions: { topic: string; question: string }[] = []
  for(let attempt = 0; ; attempt++) {
    mkdirSync(dir, { recursive: true })
    const configPath = path.join(dir, "config.json")
    writeFileSync(configPath, JSON.stringify(current, null, 1))
    const { errors, warnings } = await validateConfig(configPath)
    if(errors.length === 0) return { config: current, warnings, newQuestions }
    if(attempt >= 2) {
      logger.error({ errors }, "benefits_guide: config still invalid")
      throw new DocToolError(`The guide's details are incomplete (${ errors.slice(0, 3).join("; ") }). Answer the open questions and build again.`)
    }
    const fixed = await applyToConfig({ config: current, answered: [], validatorErrors: errors })
    current = normalizeConfig(fixed.config, logoPath)
    newQuestions.push(...fixed.newQuestions)
  }
}

// Validator warnings worth showing staff (the flag count is shown on its own).
const staffWarnings = (warnings: string[]) => warnings.filter((w) => !/need confirmation before distribution/.test(w))

function logoPathFor(entry: GuideEntry): string | null {
  const logo = entry.sources.find((s) => s.role === "logo")
  if(!logo) return null
  const record = getOwnedAttachment(logo.id, entry.created_by.sub)
  if(!record) return null
  const dest = path.join(workDir(entry.id), `logo.${ record.ext === "jpg" ? "jpg" : "png" }`)
  mkdirSync(workDir(entry.id), { recursive: true })
  copyFileSync(attachmentFilePath(record), dest)
  return dest
}

function withIds(existing: GuideQuestion[], added: { topic: string; question: string }[]): GuideQuestion[] {
  let n = existing.reduce((max, q) => Math.max(max, Number(q.id.slice(1)) || 0), 0)
  return [...existing, ...added.map((q) => ({ id: `q${ ++n }`, topic: q.topic, question: q.question, answer: null, applied: null }))]
}

const employerName = (config: GuideConfig) => {
  const name = (config.employer as { name?: unknown } | undefined)?.name
  return typeof name === "string" && name.trim() && !/^TODO/i.test(name) ? name.replace(/==/g, "").trim() : null
}

// ---------- Draft ----------

async function executeDraft(entry: GuideEntry, attachments: GuideAttachment[]): Promise<void> {
  const started = Date.now()
  try {
    const documents: GuideDocument[] = attachments
      .filter((a): a is GuideAttachment & { role: GuideDocument["role"] } => a.role !== "logo")
      .map((a) => ({ role: a.role, filename: a.filename, doc: readAttachmentDoc(a), pages: a.profile?.pages ?? 0 }))
    const draft = await draftGuide({ documents, intake: entry.intake })
    const { config, warnings, newQuestions } = await validated(workDir(entry.id), draft.config, logoPathFor(entry))

    if(!getJob(entry.id)) return
    saveFindings(entry.id, { config } satisfies Findings)
    writeJob({
      ...entry,
      status: "done",
      stage: "draft",
      client_name: employerName(config) ?? entry.client_name,
      questions: withIds([], [...draft.questions, ...newQuestions]),
      discrepancies: draft.discrepancies,
      changes: draft.changes,
      flags: countFlags(config),
      warnings: staffWarnings(warnings),
      includes_notices: includesNotices(config),
      finished_at: new Date().toISOString()
    })
    logger.info({ guide: entry.id, ms: Date.now() - started, questions: draft.questions.length }, "benefits_guide: draft finished")
  } catch(error) {
    logger.error({ err: error, guide: entry.id }, "benefits_guide: draft failed")
    if(getJob(entry.id)) writeJob({ ...entry, status: "failed", error: error instanceof DocToolError ? error.message : genericFailure("drafting this guide"), cause: errorCause(error), finished_at: new Date().toISOString() })
  } finally {
    finishRunning(entry.id)
  }
}

export function startDraft(user: GuideUser, attachmentIds: string[], intake: GuideIntake = {}): GuideEntry {
  const ids = [...new Set(attachmentIds)]
  const records = ids.map((id) => getOwnedAttachment(id, user.sub))
  const missing = ids.filter((_, i) => !records[i])
  if(missing.length > 0) throw new GuideRefused(`These files weren't found among your uploads: ${ missing.join(", ") }`)
  const attachments = records as GuideAttachment[]

  if(!attachments.some((a) => a.role === "carrier")) throw new GuideRefused("Add the carrier documents (quotes, plan summaries or rate sheets) first.")
  if(attachments.filter((a) => a.role === "logo").length > 1) throw new GuideRefused("Use one employer logo.")
  const used = attachments.filter((a) => a.job_id)
  if(used.length > 0) throw new GuideRefused(`${ used.map((a) => a.filename).join(", ") } already belong(s) to another guide. Upload the file again to use it in a new one.`)
  const reading = attachments.filter((a) => a.status === "processing")
  if(reading.length > 0) throw new GuideRefused(`Still reading ${ reading.map((a) => a.filename).join(", ") }. Try again in a moment.`)
  const failed = attachments.filter((a) => a.status === "error")
  if(failed.length > 0) throw new GuideRefused(`${ failed.map((a) => a.filename).join(", ") } couldn't be read. Remove it or upload it again.`)
  const pages = attachments.reduce((total, a) => total + (a.profile?.pages ?? 0), 0)
  if(pages > MAX_TOTAL_PAGES) throw new GuideRefused(`These documents total ${ pages } pages; a guide can read ${ MAX_TOTAL_PAGES } at most. Upload the benefit summaries and rate pages rather than full contracts.`)

  const fromDocs = attachments.find((a) => a.role === "carrier" && a.profile?.named_insured)?.profile?.named_insured
  const entry = createJob({
    client_name: intake.employer_name?.trim() || fromDocs || "Untitled guide",
    created_by: user,
    prepared_by: user.name,
    stage: "draft",
    intake,
    questions: [],
    discrepancies: [],
    changes: [],
    flags: 0,
    warnings: [],
    includes_notices: intake.include_notices !== false,
    sources: attachments.map((a) => ({ id: a.id, filename: a.filename, role: a.role }))
  }, attachments)
  void executeDraft(entry, attachments)
  logger.info({ sub: user.sub, guide: entry.id, files: attachments.length, pages }, "benefits_guide: draft started")
  return entry
}

// ---------- Answers ----------

function ownedGuide(user: GuideUser, id: string): GuideEntry {
  const entry = getJob(id)
  if(!entry || entry.created_by.sub !== user.sub) throw new GuideRefused("No guide of yours was found.")
  if(entry.status === "running") throw new GuideBusy("This guide is still running. Try again when it finishes.")
  if(!readFindings<Findings>(entry.id)) throw new GuideRefused("This guide's draft didn't finish. Start a new draft.")
  return entry
}

// Merge: ids not given keep their answer; "" clears one.
function mergeAnswers(questions: GuideQuestion[], answers: Record<string, unknown>): GuideQuestion[] {
  const unknown = Object.keys(answers).filter((id) => !questions.some((q) => q.id === id))
  if(unknown.length > 0) throw new GuideRefused(`Unknown question id(s): ${ unknown.join(", ") }`)
  return questions.map((q) => {
    if(!(q.id in answers)) return q
    const value = answers[q.id]
    if(typeof value !== "string") throw new GuideRefused(`The answer to ${ q.id } must be text.`)
    const trimmed = value.trim().slice(0, MAX_ANSWER_LENGTH)
    return { ...q, answer: trimmed || null }
  })
}

export function saveAnswers(user: GuideUser, id: string, answers: Record<string, unknown>): GuideEntry {
  const entry = ownedGuide(user, id)
  return writeJob({ ...entry, questions: mergeAnswers(entry.questions, answers) })
}

// ---------- Build ----------

function outputName(built: string, id: string): string {
  return built.replace(/\.docx$/i, `_${ id.slice(0, 8) }.docx`)
}

async function executeBuild(entry: GuideEntry): Promise<void> {
  const started = Date.now()
  try {
    const findings = readFindings<Findings>(entry.id)
    if(!findings) throw new DocToolError("This guide's draft is missing. Start a new draft.")
    const pending = entry.questions.filter((q) => q.answer && q.answer !== q.applied)

    let config = findings.config
    let added: { topic: string; question: string }[] = []
    if(pending.length > 0) {
      const applied = await applyToConfig({ config, answered: pending })
      config = applied.config
      added = applied.newQuestions
    }
    const logoPath = logoPathFor(entry)
    const checked = await validated(workDir(entry.id), config, logoPath)
    config = checked.config
    added.push(...checked.newQuestions)

    // The finished guide never shows a ==flag== (Andrew, 2026-11-28: nothing client-facing may look
    // like a reviewer note). Anything the answers didn't settle goes back to staff as a question.
    const open = flaggedTexts(config)
    if(open.length > 0) {
      if(added.length === 0) added.push({ topic: "Still to confirm", question: `These details still need an answer (or "leave it out"): ${ open.slice(0, 12).join("; ") }` })
      saveFindings(entry.id, { config } satisfies Findings)
      const appliedIds = new Set(pending.map((q) => q.id))
      const latest = getJob(entry.id) ?? entry
      writeJob({
        ...latest,
        status: "failed",
        error: `Your answers are in, but ${ open.length } detail${ open.length === 1 ? "" : "s" } still need${ open.length === 1 ? "s" : "" } an answer before the guide can be built. See the new question${ added.length === 1 ? "" : "s" }.`,
        questions: withIds(latest.questions.map((q) => (appliedIds.has(q.id) ? { ...q, applied: q.answer } : q)), added),
        flags: open.length,
        finished_at: new Date().toISOString()
      })
      logger.info({ guide: entry.id, open: open.length }, "benefits_guide: build held for open flags")
      return
    }

    const built = await buildGuide(workDir(entry.id), config)
    if(!getJob(entry.id)) return

    const slug = (config.employer as { short?: string; name?: string }).short ?? employerName(config) ?? "Employer"
    const year = String((config.plan_year as { year_label?: string } | undefined)?.year_label ?? "").replace(/–|-/g, "-")
    const base = `${ slug }_${ year }`.replace(/[^A-Za-z0-9-]+/g, "_").replace(/^_|_$/g, "")
    const files = { guide: outputName(`${ base }_Benefits_Guide.docx`, entry.id), overview: outputName(`${ base }_Benefits_Overview.docx`, entry.id) }
    // A renamed employer leaves the previous build's files behind; they go with the guide's delete.
    writeReport(files.guide, built.guide)
    writeReport(files.overview, built.overview)
    const { pages, warnings: pageWarnings } = await countPages(path.join(OUTPUT_DIR, files.guide), path.join(OUTPUT_DIR, files.overview))

    saveFindings(entry.id, { config } satisfies Findings)
    const appliedIds = new Set(pending.map((q) => q.id))
    const latest = getJob(entry.id) ?? entry
    writeJob({
      ...latest,
      status: "done",
      error: undefined, cause: undefined,
      stage: "built",
      client_name: employerName(config) ?? latest.client_name,
      questions: withIds(latest.questions.map((q) => (appliedIds.has(q.id) ? { ...q, applied: q.answer } : q)), added),
      files: { ...files },
      ...(pages ? { pages } : {}),
      flags: countFlags(config),
      warnings: [...staffWarnings(checked.warnings), ...built.warnings.filter((w) => !/chart removed/.test(w)), ...pageWarnings],
      includes_notices: includesNotices(config),
      finished_at: new Date().toISOString()
    })
    logger.info({ guide: entry.id, ms: Date.now() - started, applied: pending.length, pages }, "benefits_guide: build finished")
  } catch(error) {
    logger.error({ err: error, guide: entry.id }, "benefits_guide: build failed")
    const latest = getJob(entry.id)
    // The last good files stay on the record.
    if(latest) writeJob({ ...latest, status: "failed", error: error instanceof DocToolError ? error.message : genericFailure("building this guide"), cause: errorCause(error), finished_at: new Date().toISOString() })
  } finally {
    finishRunning(entry.id)
  }
}

export function startBuild(user: GuideUser, id: string, answers: Record<string, unknown> = {}): GuideEntry {
  const entry = ownedGuide(user, id)
  const questions = mergeAnswers(entry.questions, answers)
  const unanswered = questions.filter((q) => !q.answer)
  if(unanswered.length > 0) {
    if(Object.keys(answers).length > 0) writeJob({ ...entry, questions })
    throw new GuideRefused(`Answer every question before building (${ unanswered.length } left: ${ unanswered.map((q) => q.id).join(", ") }). "Leave it out" is a fine answer.`)
  }
  const running = writeJob({ ...entry, questions, status: "running", error: undefined, cause: undefined })
  markRunning(running.id)
  void executeBuild(running)
  logger.info({ sub: user.sub, guide: id }, "benefits_guide: build started")
  return running
}
