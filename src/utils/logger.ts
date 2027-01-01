import pino from "pino"
import { recordErrorLine } from "./errorLog.js"

const isProd = process.env.NODE_ENV === "production"
const level = process.env.LOG_LEVEL || "info"

export const logger = pino({
  level,
  hooks: {
    // Errors also go to a file that outlives the container (errorLog.ts).
    logMethod(args, method, levelNumber) {
      if(levelNumber >= 50) recordErrorLine(levelNumber >= 60 ? "fatal" : "error", args)
      method.apply(this, args)
    }
  },
  transport: isProd ?
    {
      // PM2 splits stdout/stderr into separate log files, so send everything
      // to stdout and duplicate error+ onto stderr to populate error.log.
      targets: [
        { target: "pino/file", level, options: { destination: 1 } },
        { target: "pino/file", level: "error", options: { destination: 2 } }
      ]
    } :
    { target: "pino-pretty", options: { colorize: true } }
})
