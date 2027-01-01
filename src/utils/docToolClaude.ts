import Anthropic, { toFile } from "@anthropic-ai/sdk"
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod"
import type * as z from "zod"
import { logger } from "./logger.js"
import { UploadReadError, WORKBOOK_NOTE, documentBlock, type ReadableDoc } from "./uploadNormalize.js"

// The one big read behind each upload-and-run document tool (Policy Check, CL Coverage
// Comparison, Coverage Gap): every document in one request — PDFs uploaded through the Files API so
// the request stays far under the 32 MB body limit, workbooks inline as text (uploadNormalize.ts) —
// one structured answer back, uploads deleted afterwards.

export const DOC_TOOL_MODEL = "claude-opus-5-5"
// Opus 5.5 takes up to 600 PDF pages in one request.
export const MAX_TOTAL_PAGES = 600

// Cut off mid-answer, by the output cap or by the context window filling up.
const ranOut = (stopReason: string | null | undefined) => stopReason === "max_tokens" || stopReason === "model_context_window_exceeded"

let client: Anthropic | null = null
export const anthropic = () => (client ??= new Anthropic())

// Errors whose message is written for staff and can be shown as-is. The same class as upload errors
// (uploadNormalize.ts), so a file that can't be converted reports its own message.
export { UploadReadError as DocToolError }
const DocToolError = UploadReadError

export type DocumentGroup = { heading: string; documents: { title: string; filename: string; doc: ReadableDoc }[] }

// ---------- Size check ----------

// Everything in a request has to fit the model's context window. Pages are a poor guide to that:
// a dense page measured about 3,300 tokens, so 600 of them is near twice the window. Policy Checks of
// 489 to 600 pages passed the page cap and then failed (2026-12-14, -18 and -21), most likely on this.
const CONTEXT_TOKENS = 1_000_000
// Counting needs the PDF inline (the endpoint doesn't take Files API ids) in a request under 32 MB,
// and base64 adds a third.
const MAX_COUNTABLE_BYTES = 22 * 1024 * 1024
// The count is optional, so a stalled one gives up quickly (350 pages take about a second) instead
// of holding the run for the SDK's default of three 10-minute tries.
const COUNT_REQUEST = { timeout: 60_000, maxRetries: 0 }

export const isPromptTooLong = (error: unknown): boolean =>
  error instanceof Anthropic.BadRequestError && /prompt is too long/i.test(error.message)

const tooLongMessage = (filenames: string[], longest?: string) => filenames.length === 1
  ? "This document is too long to read in one run. Upload only the sections you need."
  : `These documents are too long to read in one run. Upload only the sections you need${ longest ? `, starting with the longest: ${ longest }` : "" }.`

// Refuses documents that can't fit, naming the longest. Only a definite "too long" stops the run: a
// count that fails, or a file too big to count, leaves it to the real request (isPromptTooLong).
async function assertFits(groups: DocumentGroup[], logLabel: string): Promise<void> {
  const documents = groups.flatMap((g) => g.documents)
  // A token is at least a character, so text alone this short always fits.
  const textChars = documents.reduce((sum, { doc }) => sum + (doc.format === "text" ? doc.data.length : 0), 0)
  if(documents.every(({ doc }) => doc.format === "text") && textChars < CONTEXT_TOKENS) return

  const counts: { filename: string; tokens: number }[] = []
  try {
    // One at a time, so only one file's base64 copy is in memory.
    for(const { doc, filename, title } of documents) {
      if(doc.format === "pdf" && doc.data.length > MAX_COUNTABLE_BYTES) continue
      const { input_tokens } = await anthropic().beta.messages.countTokens({
        model: DOC_TOOL_MODEL, messages: [{ role: "user", content: [documentBlock(doc, title)] }]
      }, COUNT_REQUEST)
      counts.push({ filename, tokens: input_tokens })
    }
  } catch(error) {
    logger.warn({ err: error }, `${ logLabel }: couldn't count tokens; running without the size check`)
  }

  const total = counts.reduce((sum, c) => sum + c.tokens, 0)
  logger.info({ tokens: total, counted: counts.length, documents: documents.length }, `${ logLabel }: size checked`)
  if(total <= CONTEXT_TOKENS) return
  const longest = counts.reduce((a, b) => (b.tokens > a.tokens ? b : a))
  throw new DocToolError(tooLongMessage(documents.map((d) => d.filename), longest.filename), {
    cause: new Error(`${ total } tokens > ${ CONTEXT_TOKENS }: ${ counts.map((c) => `${ c.filename } ${ c.tokens }`).join(", ") }`)
  })
}

export async function analyzeDocuments<T extends z.ZodType>({ groups, trailingText, system, schema, logLabel }: {
  groups: DocumentGroup[]
  trailingText: string
  system: string
  schema: T
  logLabel: string
}): Promise<z.infer<T>> {
  const tooBig = "These documents produced more than fits in one run. Split them up and run again."
  const unreadable = "The documents were read but the result couldn't be used. Run it again."
  const uploaded: string[] = []
  await assertFits(groups, logLabel)

  try {
    const blocks: Anthropic.Beta.BetaContentBlockParam[] = []
    for(const group of groups) {
      if(group.documents.length === 0) continue
      blocks.push({ type: "text", text: group.heading })
      for(const { title, filename, doc } of group.documents) {
        if(doc.format === "text") {
          blocks.push(documentBlock(doc, title))
          continue
        }
        const meta = await anthropic().files.upload({ file: await toFile(doc.data, filename, { type: "application/pdf" }) })
        uploaded.push(meta.id)
        blocks.push({ type: "document", source: { type: "file", file_id: meta.id }, title })
      }
    }
    const hasWorkbook = groups.some((g) => g.documents.some((d) => d.doc.format === "text"))
    blocks.push({ type: "text", text: hasWorkbook ? `${ trailingText }\n\n${ WORKBOOK_NOTE }` : trailingText })

    const stream = anthropic().beta.messages.stream({
      model: DOC_TOOL_MODEL,
      max_tokens: 128000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      output_config: { effort: "high", format: betaZodOutputFormat(schema) },
      system,
      messages: [{ role: "user", content: blocks }]
    })

    let response: Awaited<ReturnType<typeof stream.finalMessage>>
    try {
      response = await stream.finalMessage()
    } catch(error) {
      if(isPromptTooLong(error)) throw new DocToolError(tooLongMessage(groups.flatMap((g) => g.documents.map((d) => d.filename))), { cause: error })
      if(error instanceof Anthropic.APIError) throw error
      throw new DocToolError(ranOut(stream.currentMessage?.stop_reason) ? tooBig : unreadable, { cause: error })
    }

    logger.info({ usage: response.usage, stop_reason: response.stop_reason }, `${ logLabel }: analysis finished`)
    if(response.stop_reason === "refusal") throw new DocToolError("The documents couldn't be read (the request was declined). Try different copies of the files.")
    if(ranOut(response.stop_reason)) throw new DocToolError(tooBig)
    if(!response.parsed_output) throw new DocToolError(unreadable)
    return response.parsed_output as z.infer<T>
  } finally {
    for(const id of uploaded) {
      await anthropic().files.delete(id).catch((err: unknown) => logger.warn({ err, id }, `${ logLabel }: couldn't delete uploaded file`))
    }
  }
}
