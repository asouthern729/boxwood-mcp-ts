import { UserFacingError, userMessage } from '../../utils/errorResponse.js'
import { logger } from '../../utils/logger.js'

// Types
import type { Response, Request, NextFunction } from 'express'

interface ErrorWithStatus extends Error {
  statusCode?: number
}

// Messages the app wrote (UserFacingError) go out as they are. Anything else, such as a database or
// body-parser error, is logged in full and answered with a plain sentence.
function publicMessage(err: ErrorWithStatus, status: number): string {
  if(err instanceof UserFacingError) return err.message
  if(status === 413) return 'That upload is too large.'
  return status < 500 ? "That request couldn't be processed." : userMessage(err)
}

export default (err: ErrorWithStatus, req: Request, res: Response, _next: NextFunction) => {
  // Error responses used to go out unlogged, which hid a failing Proposal Builder chat turn
  // (2026-10-10): server errors with their stack, client errors as a one-line warning.
  const status = err.statusCode || 500
  if(status >= 500) logger.error({ err, method: req.method, path: req.path, status }, 'request failed')
  else logger.warn({ method: req.method, path: req.path, status, message: err.message }, 'request rejected')

  res.status(status).json({
    success: false,
    error: publicMessage(err, status)
  })
}
