// An error whose message was written for staff and can be shown as it is. Anything else that
// reaches a user goes through userMessage(), which swaps in a short plain sentence; the real error
// goes to the log and the error file (errorLog.ts). Pass { cause } to keep what was underneath.
export class UserFacingError extends Error {}

export class ErrorResponse extends UserFacingError {
  declare statusCode: number

  constructor(message: string, statusCode: number) {
    super(message)
    this.statusCode = statusCode
  }
}

const GENERIC = "Something went wrong. Try again; if it keeps failing, let Andrew know."

// pg puts the SQLSTATE (or Node's ECONN… code) on the error; Sequelize keeps pg's error in `original`.
function errorCode(error: unknown): string {
  const e = error as { code?: unknown; original?: { code?: unknown } } | null | undefined
  const code = e?.original?.code ?? e?.code
  return typeof code === "string" ? code : ""
}

export function userMessage(error: unknown, fallback = GENERIC): string {
  if(error instanceof UserFacingError) return error.message
  const code = errorCode(error)
  if(code === "57014") return "That lookup took too long. Narrow it down and try again."
  if(/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|57P0\d|08...|53300)$/.test(code)) return "AMS360 data isn't available right now. Try again in a few minutes."
  if(/^22...$/.test(code)) return "One of the values couldn't be understood. Check the dates, numbers and ids, and try again."
  return fallback
}

// The technical cause in one line, for a failed run's or upload's record on the server. Never
// returned by the API: the routes strip it.
const MAX_CAUSE_CHARS = 1000
export function errorCause(error: unknown): string {
  const parts: string[] = []
  for(let e = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    if(!(e instanceof Error)) {
      parts.push(String(e))
      break
    }
    const { requestID } = e as { requestID?: unknown }
    // An Anthropic error's message already carries the request id when the API sent a JSON body.
    const id = typeof requestID === "string" && !e.message.includes(requestID) ? ` (${ requestID })` : ""
    parts.push(`${ e.constructor.name }: ${ e.message }${ id }`)
  }
  return parts.join(" <- ").slice(0, MAX_CAUSE_CHARS)
}
