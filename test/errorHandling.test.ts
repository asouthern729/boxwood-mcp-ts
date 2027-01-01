import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, describe, it } from "node:test"
import Anthropic from "@anthropic-ai/sdk"
import type { NextFunction, Request, Response } from "express"
import * as z from "zod"

const root = mkdtempSync(path.join(tmpdir(), "error-handling-test-"))
const before = { STATE_ROOT: process.env.STATE_ROOT, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY }
process.env.STATE_ROOT = root
process.env.ANTHROPIC_API_KEY = "fixture-key"
after(() => {
  for(const [name, value] of Object.entries(before)) {
    if(value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(root, { recursive: true, force: true })
})

// In place before the first error is logged, since old files are cleared once a day.
mkdirSync(path.join(root, "errors"))
writeFileSync(path.join(root, "errors", "2020-01-01.jsonl"), "{}\n")
writeFileSync(path.join(root, "errors", "notes.txt"), "keep")

const { ErrorResponse, UserFacingError, errorCause, userMessage } = await import("../src/utils/errorResponse.js")
const { errorResult } = await import("../src/utils/mcpHelpers.js")
const { logger } = await import("../src/utils/logger.js")
const { default: errorHandler } = await import("../src/middleware/error/index.js")
const { DocToolError, analyzeDocuments, anthropic } = await import("../src/utils/docToolClaude.js")
const { readSyncState, syncState, waitForSync } = await import("../src/utils/syncStatus.js")

const pgError = (code: string, message: string) => Object.assign(new Error(message), { code })
const tooLong = () => Anthropic.APIError.generate(
  400, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 1019302 tokens > 1000000 maximum" } },
  undefined, new Headers({ "request-id": "req_fixture" })
)

describe("what staff see", () => {
  it("shows messages written for them and hides everything else", () => {
    assert.equal(userMessage(new UserFacingError("Add a baseline.")), "Add a baseline.")
    assert.match(userMessage(pgError("57014", "canceling statement due to statement timeout")), /took too long/)
    assert.match(userMessage(pgError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:5432")), /isn't available right now/)
    assert.match(userMessage({ original: { code: "22P02" } }), /couldn't be understood/)
    assert.match(userMessage(new Error("column p.foo does not exist")), /^Something went wrong/)
    assert.equal(errorResult("No check of yours was found.").content[0].text, "No check of yours was found.")
    assert.doesNotMatch(errorResult(new Error("relation afw_x")).content[0].text, /afw_x/)
  })

  it("answers web requests the same way, with the status kept", () => {
    const answer = (err: unknown) => {
      let status = 0, body: { error?: string } = {}
      const res = { status(s: number) { status = s; return this }, json(b: object) { body = b } } as unknown as Response
      errorHandler(err as Error, { method: "POST", path: "/x" } as Request, res, (() => {}) as NextFunction)
      return [status, body.error] as const
    }
    assert.deepEqual(answer(new ErrorResponse("names is required", 400)), [400, "names is required"])
    assert.equal(answer(new Error("secret detail"))[0], 500)
    assert.doesNotMatch(answer(new Error("secret detail"))[1]!, /secret/)
    assert.deepEqual(answer(Object.assign(new Error("request entity too large"), { statusCode: 413 })), [413, "That upload is too large."])
  })
})

describe("what the server keeps", () => {
  const dir = path.join(root, "errors")
  const today = () => path.join(dir, `${ new Date().toISOString().slice(0, 10) }.jsonl`)

  it("saves errors with their cause, privately, and drops files past 90 days", () => {
    logger.warn({ err: new Error("only a warning") }, "warned")
    logger.error({ err: new DocToolError("Too long.", { cause: tooLong() }), check: "c1" }, "policy_check: check failed")

    const lines = readFileSync(today(), "utf8").trim().split("\n").map((l) => JSON.parse(l))
    assert.equal(lines.some((l) => l.msg === "warned"), false)
    const saved = lines.find((l) => l.check === "c1")
    assert.equal(saved.level, "error")
    assert.match(saved.err.stack, /1019302 tokens/)
    assert.deepEqual(readdirSync(dir).sort(), [path.basename(today()), "notes.txt"].sort())
    assert.equal(statSync(today()).mode & 0o077, 0)
  })

  it("puts the chain and the API request id in a run's cause", () => {
    const cause = errorCause(new DocToolError("Too long.", { cause: tooLong() }))
    assert.match(cause, /Too long\. <- BadRequestError: .*1019302 tokens.*req_fixture/)
  })
})

describe("document size check", () => {
  const pdf = (filename: string) => ({ title: filename, filename, doc: { format: "pdf" as const, data: Buffer.from("%PDF-") } })
  const run = (...names: string[]) => analyzeDocuments({ groups: [{ heading: "h", documents: names.map(pdf) }], trailingText: "t", system: "s", schema: z.object({}), logLabel: "test" })

  function mock(t: it.TestContext, counts: (number | Error)[], final: () => Promise<unknown>) {
    const messages = anthropic().beta.messages
    t.mock.method(messages, "countTokens", async () => {
      const next = counts.shift()
      if(next instanceof Error) throw next
      return { input_tokens: next }
    })
    const upload = t.mock.method(anthropic().files, "upload", async () => ({ id: "file_1" }))
    const remove = t.mock.method(anthropic().files, "delete", async () => ({}))
    t.mock.method(messages, "stream", () => ({ finalMessage: final }))
    return { upload, remove }
  }
  const ok = async () => ({ stop_reason: "end_turn", parsed_output: {} })

  it("refuses before uploading, naming the longest document", async (t) => {
    const { upload } = mock(t, [500_000, 600_000], ok)
    await assert.rejects(run("Expiring.pdf", "Renewal.pdf"), (e: Error) => e instanceof DocToolError && /too long.*longest: Renewal\.pdf/.test(e.message) && /1100000 tokens/.test(errorCause(e)))
    assert.equal(upload.mock.callCount(), 0)
  })

  it("runs documents that fit, and runs anyway when counting fails", async (t) => {
    mock(t, [400_000, 600_000, new Error("count down")], ok)
    assert.deepEqual(await run("a.pdf", "b.pdf"), {})
    assert.deepEqual(await run("a.pdf"), {})
  })

  it("gives up on a stalled count after one short try, then runs", async (t) => {
    mock(t, [], ok)
    const count = t.mock.method(anthropic().beta.messages, "countTokens", async () => { throw new Anthropic.APIConnectionTimeoutError() })
    assert.deepEqual(await run("a.pdf", "b.pdf"), {})
    assert.equal(count.mock.callCount(), 1)
    assert.deepEqual((count.mock.calls[0].arguments as unknown[])[1], { timeout: 60_000, maxRetries: 0 })
  })

  it("explains the API's own refusal, and still deletes the uploads", async (t) => {
    const { remove } = mock(t, [1, 1], async () => { throw tooLong() })
    await assert.rejects(run("a.pdf", "b.pdf"), (e: Error) => e instanceof DocToolError && /too long to read/.test(e.message))
    assert.equal(remove.mock.callCount(), 2)
  })
})

describe("morning report's sync check", () => {
  const sync = (started: string, over = {}) => ({ started_at: started, finished_at: started, status: "success", tables_synced: 73, tables_failed: 0, ...over })
  const eight = new Date("2026-12-29T14:00:00Z")   // 8:00 CST

  it("holds on Dec 29's facts, and is ready once that day's late sync is in", () => {
    const old = sync("2026-12-27T13:30:01Z")
    assert.deepEqual(syncState([old], eight), { ready: false, reason: "today's AMS360 sync hasn't finished" })
    assert.deepEqual(syncState([old, sync("2026-12-29T15:05:14Z")], new Date("2026-12-29T15:07:30Z")), { ready: true })
  })

  it("tells a failure from no new data, and keeps an earlier good run", () => {
    const at = "2026-12-29T13:30:02Z"
    assert.match((syncState([sync(at, { status: "failure" })], eight) as { reason: string }).reason, /failed/)
    assert.match((syncState([sync(at, { tables_synced: 0 })], eight) as { reason: string }).reason, /no new data/)
    assert.deepEqual(syncState([sync(at), sync("2026-12-29T13:50:00Z", { tables_synced: 0 })], eight), { ready: true })
  })

  it("follows daylight time: 7:30 CDT is 12:30 UTC", () => {
    const eightCdt = new Date("2026-07-15T13:00:00Z")
    assert.equal(syncState([sync("2026-07-15T12:30:02Z")], eightCdt).ready, true)
    assert.equal(syncState([sync("2026-07-15T12:10:00Z")], eightCdt).ready, false)
  })

  it("uses the sync's marker file only when the run list can't be fetched", async (t) => {
    const marker = process.env.SYNC_MARKER_PATH = path.join(root, "last-run")
    t.after(() => { delete process.env.SYNC_MARKER_PATH })
    t.mock.method(console, "error", () => {})
    const get = t.mock.method(globalThis, "fetch", async () => { throw new Error("offline") })
    const write = (text: string, at: string) => { writeFileSync(marker, text); utimesSync(marker, new Date(at), new Date(at)) }

    assert.equal((await readSyncState(eight)).ready, false)
    write("ok", "2026-12-29T13:30:10Z")
    assert.equal((await readSyncState(eight)).ready, true)
    write("ok", "2026-12-28T13:30:10Z")
    assert.equal((await readSyncState(eight)).ready, false)
    write("alerted", "2026-12-29T13:30:10Z")
    assert.equal((await readSyncState(eight)).ready, false)

    write("ok", "2026-12-29T13:30:10Z")
    get.mock.mockImplementation(async () => Response.json([sync("2026-12-29T13:30:02Z", { status: "failure" })]))
    assert.equal((await readSyncState(eight)).ready, false)
  })

  it("waits for a late sync, then gives up at the limit", async () => {
    let reads = 0
    const late = async () => (++reads < 3 ? { ready: false as const, reason: "not yet" } : { ready: true as const })
    assert.deepEqual(await waitForSync({ read: late, waitMs: 1000, pollMs: 5 }), { ready: true })
    assert.deepEqual(await waitForSync({ read: async () => ({ ready: false, reason: "never" }), waitMs: 20, pollMs: 5 }), { ready: false, reason: "never" })
  })
})
