import type { Request, Response } from 'express'
import { AppError, resolveRequestId } from './errorHandler.js'

export const notFound = (req: Request, res: Response): void => {
  const requestId = resolveRequestId(req)
  const err = AppError.notFound(`Route not found: ${req.method} ${req.path}`)
  
  res.status(err.status).json({
    error: {
      code: err.code,
      message: err.message,
      ...(requestId && { requestId }),
    },
  })
}
