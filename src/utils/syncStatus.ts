import { readFileSync, statSync } from "node:fs"
import { publicBaseUrl } from "../config/config.js"
import { chicagoParts, chicagoToUtc } from "./jobStatus.js"

// Whether today's AMS360 sync (07:30 Central, the ams360-etl container) has finished, for jobs that
// are wrong without it. On 2026-12-08 and 2026-12-29 the sync ran hours late, and the 8:00 morning
// report went out empty and was recorded as a success.
//
// Read from the run list the sync writes for its status page (ams360-etl/public_status.py): an
// array, 7 days kept, replaced atomically. A run that was killed or never started leaves no entry,
// and a sync that found nothing to update is a "success" with tables_synced 0.
export type SyncRun = { started_at: string; finished_at: string; status: string; tables_synced: number; tables_failed: number }

export type SyncState = { ready: true } | { ready: false; reason: string }

// Mirrors ams360-etl/docker/crontab.
const SYNC_HOUR = 7
const SYNC_MINUTE = 30

const statusUrl = () => process.env.SYNC_STATUS_URL || `${ publicBaseUrl }/ams360-sync/summary.json`

// The latest time a sync was due: today's, or yesterday's for a run started before 07:30.
function lastDue(now: Date): Date {
  const { year, month, day } = chicagoParts(now)
  const today = chicagoToUtc(year, month, day, SYNC_HOUR, SYNC_MINUTE)
  return today <= now ? today : chicagoToUtc(year, month, day - 1, SYNC_HOUR, SYNC_MINUTE)
}

// Ready once any run since then brought data in cleanly; a later run that failed or found nothing
// new doesn't take that data away.
export function syncState(runs: SyncRun[], now: Date): SyncState {
  const due = lastDue(now).getTime()
  const recent = runs.filter((r) => Date.parse(r.started_at) >= due)
  if(recent.some((r) => r.status === "success" && r.tables_synced > 0)) return { ready: true }

  const last = recent.at(-1)
  if(!last) return { ready: false, reason: "today's AMS360 sync hasn't finished" }
  if(last.status !== "success") return { ready: false, reason: "today's AMS360 sync failed" }
  return { ready: false, reason: "today's AMS360 sync found no new data" }
}

// The sync container's own marker, on the log mount both containers share: "ok" means the last run
// finished cleanly with new data, and the file's time is when. It can't say why a run wasn't ok, so
// it's only the fallback for when the run list can't be fetched.
const markerPath = () => process.env.SYNC_MARKER_PATH || "/var/log/boxwood-mcp/syncs/.last-run"

function markerSaysReady(now: Date): boolean {
  try {
    return readFileSync(markerPath(), "utf8").trim() === "ok" && statSync(markerPath()).mtime >= lastDue(now)
  } catch {
    return false
  }
}

export async function readSyncState(now = new Date()): Promise<SyncState> {
  try {
    const res = await fetch(statusUrl(), { signal: AbortSignal.timeout(10_000), cache: "no-store" })
    if(!res.ok) throw new Error(`HTTP ${ res.status }`)
    const runs = await res.json() as SyncRun[]
    if(!Array.isArray(runs)) throw new Error("not a list of runs")
    return syncState(runs, now)
  } catch(error) {
    console.error(`[syncStatus] couldn't read ${ statusUrl() }: ${ (error as Error).message }`)
    if(markerSaysReady(now)) return { ready: true }
    return { ready: false, reason: "the AMS360 sync's status couldn't be read" }
  }
}

// The sync's own limit is 30 minutes from 07:30, so 30 minutes from 08:00 covers the slowest run.
const WAIT_MS = 30 * 60_000
const POLL_MS = 60_000

export async function waitForSync({ read = readSyncState, waitMs = WAIT_MS, pollMs = POLL_MS } = {}): Promise<SyncState> {
  const deadline = Date.now() + waitMs
  for(;;) {
    const state = await read()
    if(state.ready || Date.now() + pollMs > deadline) return state
    console.log(`[syncStatus] waiting: ${ state.reason }`)
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}
