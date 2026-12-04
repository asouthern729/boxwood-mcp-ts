import { logger } from "../../../utils/logger.js"
import { ErrorResponse } from "../../../utils/errorResponse.js"
import { verifyAccessToken } from "../../../utils/auth0.js"
import { runWithUsageContext, trackAppRequest } from "../../../utils/usageLog.js"

// Types
import type { Request, Response, NextFunction } from "express"

export default async (req: Request, res: Response, next: NextFunction) => {
  if(!req.headers.authorization?.startsWith("Bearer ")) {
    return next(new ErrorResponse("Authorization header required", 401))
  }

  const token = req.headers.authorization.slice("Bearer ".length)

  try {
    req.auth0 = await verifyAccessToken(token)
  } catch(err) {
    logger.error(`[AUTH] token verification error: ${ err instanceof Error ? err.message : err }`)
    return next(new ErrorResponse("Not authorized to access this route", 401))
  }

  trackAppRequest(req, res)
  runWithUsageContext(req, "app", next)
}
