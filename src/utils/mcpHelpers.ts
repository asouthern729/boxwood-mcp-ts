import { userMessage } from "./errorResponse.js"

export function textResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }]
  }
}

// A string is a message written for the person asking. A caught error shows its own message only if
// it's a UserFacingError; anything else becomes a plain sentence, so log it before returning this.
export function errorResult(error: unknown) {
  const message = typeof error === "string" ? error : userMessage(error)

  return {
    content: [{ type: "text" as const, text: message }],
    isError: true
  }
}

export function groupByKey<T extends Record<string, unknown>>(rows: T[], key: string) {
  const groups = new Map<string, T[]>()

  for(const row of rows) {
    const id = String(row[key])
    const existing = groups.get(id)

    if(existing) {
      existing.push(row)
    } else {
      groups.set(id, [row])
    }
  }

  return groups
}
