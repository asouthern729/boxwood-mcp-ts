import { AsyncLocalStorage } from "node:async_hooks"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import type { Request, Response } from "express"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { stateDir } from "../config/config.js"
import type { Auth0User } from "./auth0.js"
import { logger } from "./logger.js"
import { errorResult } from "./mcpHelpers.js"
import { bearerToken, resolveUser } from "./requestUser.js"

// Who used what, one JSON line per event in <STATE_ROOT>/usage/YYYY-MM.jsonl (report with
// scripts/usageStats.ts). Two channels:
//   claude-ai  MCP tool calls from the Claude.ai connector (/mcp)
//   app        the tools web app: page visits, actions (generate, upload, delete, chat), downloads,
//              and the MCP tools its page chats call in-process
// Tool arguments are recorded by name only: their values are client data (customer names, policy
// numbers) that doesn't belong in a usage log. What a tool call was about is recorded instead as a
// scope, plus the AMS360 custids of the customers it returned data on (see noteCustomers): an
// opaque id, resolved to a customer number and name only when a report is run. Recording is
// fire-and-forget and never delays or fails the request it describes.

export type UsageChannel = "claude-ai" | "app"
export type UsageKind = "tool" | "visit" | "action" | "download" | "preview"
// customer/customers  the call returned AMS360 data on one / several specific customers
// book                a book-wide view (renewals pipeline, book summary, download report...)
// uploaded            the call worked on uploaded files, not AMS360 customer data
// Absent when the call touched none of these (board tools, a lookup that found nothing).
export type UsageScope = "customer" | "customers" | "book" | "uploaded"

export type UsageRecord = {
  at: string
  channel: UsageChannel
  kind: UsageKind
  email: string | null
  sub: string | null
  page: string | null
  tool?: string
  argKeys?: string[]
  scope?: UsageScope
  custids?: string[]
  customerCount?: number
  method?: string
  route?: string
  status?: number
  durationMs?: number
  isError?: boolean
}

type UsageContext = {
  channel: UsageChannel
  claims: Auth0User
  token: string
  page: string | null
}

const USAGE_DIR = () => stateDir("usage")
const context = new AsyncLocalStorage<UsageContext>()

// What the tool call in progress reported about itself (noteCustomers, noteScope).
type CallNotes = { custids: Set<string>; scope?: "book" | "uploaded" }
const callNotes = new AsyncLocalStorage<CallNotes>()

// A call that returned more customers than this was a search or a list, not work on particular
// accounts: only the count is kept.
const MAX_LOGGED_CUSTIDS = 5

// Called by a tool with the custids of the customers whose AMS360 data it returned. Pass ids from
// the rows actually returned (or the account a document was built for), not from the arguments,
// so a call made by name or policy number is attributed too. A no-op outside a logged call.
export function noteCustomers(custids: Iterable<unknown>): void {
  const notes = callNotes.getStore()
  if(!notes) return
  for(const id of custids) {
    if(typeof id === "string" && id) notes.custids.add(id.toLowerCase())
  }
}

// Called by a tool whose call isn't about specific customers: a book-wide view, or uploaded files.
export function noteScope(scope: "book" | "uploaded"): void {
  const notes = callNotes.getStore()
  if(notes) notes.scope = scope
}

function scopeFields({ custids, scope }: CallNotes): Pick<UsageRecord, "scope" | "custids" | "customerCount"> {
  if(custids.size === 0) return scope ? { scope } : {}
  const ids = [...custids]
  return {
    scope: ids.length === 1 ? "customer" : "customers",
    customerCount: ids.length,
    ...(ids.length <= MAX_LOGGED_CUSTIDS ? { custids: ids } : {})
  }
}

function writeRecord(ctx: UsageContext, fields: Omit<UsageRecord, "at" | "channel" | "email" | "sub" | "page">): void {
  const at = new Date().toISOString()
  void (async() => {
    try {
      const { email } = await resolveUser(ctx.claims, ctx.token)
      const record: UsageRecord = { at, channel: ctx.channel, email, sub: ctx.claims.sub ?? null, page: ctx.page, ...fields }
      mkdirSync(USAGE_DIR(), { recursive: true })
      appendFileSync(path.join(USAGE_DIR(), `${ at.slice(0, 7) }.jsonl`), `${ JSON.stringify(record) }\n`)
      logger.info(record, "[usage]")
    } catch(error) {
      logger.warn({ err: error, ...fields }, "[usage] failed to record")
    }
  })()
}

// The tool page an /api/v1/boxwood-mcp/<page>/... path belongs to.
const API_PREFIX = "/api/v1/boxwood-mcp/"
function pageOf(urlPath: string): string | null {
  return urlPath.startsWith(API_PREFIX) ? urlPath.slice(API_PREFIX.length).split("/")[0] || null : null
}

// Runs the rest of an authenticated request (next) with its caller attached, so a tool server
// created while handling it (see instrumentServer) knows who to log its calls against.
export function runWithUsageContext(req: Request, channel: UsageChannel, next: () => void): void {
  const claims = req.auth0
  if(!claims) return next()
  context.run({ channel, claims, token: bearerToken(req.headers), page: channel === "app" ? pageOf(req.path) : null }, next)
}

// Wraps registerTool on a new server so every tool it registers logs its calls against the request
// it was created for. The caller is captured here, at creation, because the page chats' tool calls
// come back from the Agent SDK's subprocess, outside the request's async context. A server made
// outside any request (cron scripts) isn't logged.
export function instrumentServer(server: McpServer): McpServer {
  const ctx = context.getStore()
  if(!ctx) return server

  const register = server.registerTool.bind(server) as (name: string, config: object, handler: (...args: unknown[]) => unknown) => unknown
  const instrumented = (name: string, config: { inputSchema?: unknown }, handler: (...args: unknown[]) => unknown) =>
    register(name, config, async(...args: unknown[]) => {
      const started = Date.now()
      // With an inputSchema the handler is (args, extra); without one it's (extra) alone.
      const input = config.inputSchema && args[0] && typeof args[0] === "object" ? args[0] : {}
      const notes: CallNotes = { custids: new Set() }
      let isError = true
      try {
        const result = await callNotes.run(notes, () => handler(...args))
        isError = Boolean((result as { isError?: boolean } | undefined)?.isError)
        return result
      } catch(error) {
        // Most tools handle their own errors; the SDK would show anything else to the caller as is.
        logger.error({ err: error, tool: name }, "tool threw")
        return errorResult(error)
      } finally {
        writeRecord(ctx, { kind: "tool", tool: name, argKeys: Object.keys(input), ...scopeFields(notes), durationMs: Date.now() - started, isError })
      }
    })
  ;(server as unknown as { registerTool: typeof instrumented }).registerTool = instrumented
  return server
}

// Page visits come from the manifest each page loads, which is also what it re-polls while a job
// runs, so a visit is counted once per user and page per half hour.
const VISIT_WINDOW_MS = 30 * 60 * 1000
const lastVisit = new Map<string, number>()

function classify(req: Request, route: string): UsageKind | null {
  if(req.method !== "GET") return "action"
  if(/\/files\/:filename(\/pdf)?$/.test(route)) return req.query.preview === "1" ? "preview" : "download"
  if(route.endsWith("/manifest")) return "visit"
  // Other GETs are lookups and status polls behind a page, not something the user did.
  return null
}

// Logs an authenticated web-app API request once its response has gone out.
export function trackAppRequest(req: Request, res: Response): void {
  const claims = req.auth0
  if(!claims) return
  const started = Date.now()
  const token = bearerToken(req.headers)

  res.on("finish", () => {
    // The route's pattern (/policy-check/checks/:id), not the URL, so ids and filenames stay out.
    const route = (req.route?.path as string | undefined) ?? req.path
    const kind = classify(req, route)
    if(!kind) return

    const page = pageOf(route)
    if(kind === "visit") {
      const key = `${ claims.sub }|${ page }`
      const last = lastVisit.get(key)
      if(last && started - last < VISIT_WINDOW_MS) return
      lastVisit.set(key, started)
    }

    writeRecord({ channel: "app", claims, token, page }, {
      kind,
      method: req.method,
      route,
      status: res.statusCode,
      durationMs: Date.now() - started,
      isError: res.statusCode >= 400
    })
  })
}

export function readUsage(): UsageRecord[] {
  if(!existsSync(USAGE_DIR())) return []

  return readdirSync(USAGE_DIR())
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .flatMap((f) => readFileSync(path.join(USAGE_DIR(), f), "utf8").split("\n"))
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as UsageRecord]
      } catch {
        return []
      }
    })
}
