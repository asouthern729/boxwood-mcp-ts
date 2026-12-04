import type { Request } from "express"
import { bearerToken, resolveUser } from "./requestUser.js"
import type { DocToolUser } from "./docToolStore.js"
import { ErrorResponse } from "./errorResponse.js"

// The signed-in staff member for the upload-and-run document tool routes (Policy Check, CL
// Coverage Comparison). Name and email come from the token's claims, else Auth0 /userinfo
// (src/utils/requestUser.ts).

export function viewerSub(req: Pick<Request, "auth0">): string {
  const sub = req.auth0?.sub
  if(!sub) throw new ErrorResponse("Not authorized to access this route", 401)
  return sub
}

export async function currentUser(req: Pick<Request, "auth0" | "headers">): Promise<DocToolUser> {
  const sub = viewerSub(req)
  const info = await resolveUser(req.auth0!, bearerToken(req.headers), { needName: true })
  return { sub, name: info.name ?? info.email ?? "Unknown", email: info.email ?? "" }
}
