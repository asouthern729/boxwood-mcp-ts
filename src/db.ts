import { Pool } from "pg"
import { formatTimestampColumn } from "./utils/localTime.js"
import { logger } from "./utils/logger.js"

// A Postgres restart must cost a few failed requests, never the process (2026-12-10: needrestart
// restarted Postgres and containerd in the same second, the unhandled connection error crashed the
// app, Docker missed the exit, and boxwood-mcp sat dead for ~10 hours). node-postgres reports a
// killed connection as an 'error' event; with no listener, Node turns that into an uncaught
// exception. Idle clients report through the pool, checked-out clients through themselves
// (pg-pool detaches its own listener on checkout), so both get one below.
const CONNECT_TIMEOUT_MS = 5_000

export const pool = new Pool({ connectionTimeoutMillis: CONNECT_TIMEOUT_MS })

pool.on("error", (err) => {
  logger.warn({ err }, "db: an idle connection was closed by the server; the pool will open a new one")
})

const STATEMENT_TIMEOUT_MS = 10_000

export async function runReadOnlyQuery(sql: string, params: unknown[] = []) {
  const client = await pool.connect()
  let connectionError: Error | undefined
  const onError = (err: Error) => { connectionError = err }
  client.on("error", onError)

  try {
    await client.query("BEGIN TRANSACTION READ ONLY")
    await client.query(`SET LOCAL statement_timeout = ${ STATEMENT_TIMEOUT_MS }`)
    const result = await client.query(sql, params)
    return result.rows.map(localizeTimestamps)
  } finally {
    // ROLLBACK fails when the connection is gone; release(err) then discards the client instead of
    // returning it to the pool. Before, a throwing ROLLBACK skipped release() and leaked the slot.
    try {
      if(!connectionError) await client.query("ROLLBACK")
    } catch(err) {
      connectionError = err as Error
    }
    client.removeListener("error", onError)
    client.release(connectionError)
  }
}

// Every tool reads through this function, so this is the single place that converts raw
// timestamp/date columns (which pg parses into Date objects) to agency-local, offset-suffixed
// strings before they ever reach a client — see utils/localTime.ts for why.
function localizeTimestamps(row: Record<string, unknown>): Record<string, unknown> {
  const localized: Record<string, unknown> = {}

  for(const [key, value] of Object.entries(row)) {
    localized[key] = value instanceof Date ? formatTimestampColumn(value, key) : value
  }

  return localized
}
