import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs"
import path from "node:path"
import { stdSerializers } from "pino"
import { stateDir } from "../config/config.js"

// Every error the app logs, kept in <STATE_ROOT>/errors/YYYY-MM-DD.jsonl (one JSON line each, UTC
// days). STATE_ROOT is a host mount, so unlike `docker logs` this survives a redeploy, which
// recreates the container and drops its output. Called by the logger for error and fatal lines.
// Written synchronously, so the error behind a crash is on disk before the process ends.
//
// Lines can hold client details (a searched name, a Postgres message quoting a value): the folder
// is readable only by the app's user, and files older than KEEP_DAYS are deleted.
const KEEP_DAYS = 90
const FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

let prunedOn = ""

function prune(dir: string, today: string): void {
  if(prunedOn === today) return
  prunedOn = today
  const oldest = new Date(Date.parse(today) - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10)
  for(const name of readdirSync(dir)) {
    const day = name.match(FILE_PATTERN)?.[1]
    if(day && day < oldest) unlinkSync(path.join(dir, name))
  }
}

// `args` is what the logger was called with: (fields, message), (error) or (message).
export function recordErrorLine(level: "error" | "fatal", args: unknown[]): void {
  // Without STATE_ROOT (tests, a bare checkout) there's nowhere durable to write.
  if(!process.env.STATE_ROOT) return

  try {
    const [first, second] = args
    const fields: Record<string, unknown> = first instanceof Error ? { err: first } : first && typeof first === "object" ? { ...first } : {}
    const msg = typeof first === "string" ? first : typeof second === "string" ? second : undefined
    if(fields.err instanceof Error) fields.err = stdSerializers.err(fields.err)

    const at = new Date().toISOString()
    const dir = stateDir("errors")
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    appendFileSync(path.join(dir, `${ at.slice(0, 10) }.jsonl`), `${ JSON.stringify({ at, level, msg, ...fields }) }\n`, { mode: 0o600 })
    prune(dir, at.slice(0, 10))
  } catch(error) {
    // Logging must never fail what it describes; the line still goes to stdout.
    console.error("[errorLog] couldn't save an error:", error)
  }
}
