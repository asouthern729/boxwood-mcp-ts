import { fetchUserInfo } from "./auth0.js"
import type { Auth0User } from "./auth0.js"
import { logger } from "./logger.js"

// Who is calling, for usage logging and the tools that stamp a creator. An Auth0 post-login Action
// adds the email (and name) to the access token as custom claims, so normally nothing is fetched.
// Tokens issued before that Action existed don't carry them; for those, Auth0 /userinfo, cached per
// user for an hour. The Action:
//   api.accessToken.setCustomClaim("https://boxwood-mcp/email", event.user.email)
//   api.accessToken.setCustomClaim("https://boxwood-mcp/name", event.user.name)
export const EMAIL_CLAIM = process.env.AUTH0_EMAIL_CLAIM || "https://boxwood-mcp/email"
export const NAME_CLAIM = process.env.AUTH0_NAME_CLAIM || "https://boxwood-mcp/name"

export type RequestUser = { sub: string; email: string | null; name: string | null }

const TTL_MS = 60 * 60 * 1000
const cache = new Map<string, { user: RequestUser; at: number }>()

function stringClaim(claims: Auth0User, key: string): string | null {
  const value = claims[key]
  return typeof value === "string" && value ? value : null
}

// needName: the caller wants a display name too, so a token with only the email claim still falls
// back to /userinfo. A failed lookup returns nulls (and isn't cached, so the next call retries).
export async function resolveUser(claims: Auth0User, token: string, { needName = false } = {}): Promise<RequestUser> {
  const sub = claims.sub ?? ""
  const email = stringClaim(claims, EMAIL_CLAIM)
  const name = stringClaim(claims, NAME_CLAIM)
  if(email && (name || !needName)) return { sub, email, name }

  const cached = cache.get(sub)
  if(cached && Date.now() - cached.at < TTL_MS) return cached.user

  try {
    const info = await fetchUserInfo(token)
    const user = { sub, email: email ?? info.email, name: name ?? info.label }
    if(info.email || info.label) cache.set(sub, { user, at: Date.now() })
    return user
  } catch(error) {
    logger.warn({ err: error, sub }, "[user] couldn't resolve email/name")
    return { sub, email, name }
  }
}

export function bearerToken(headers: { authorization?: string }): string {
  return headers.authorization?.slice("Bearer ".length) ?? ""
}
