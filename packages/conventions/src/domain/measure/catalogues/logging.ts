// Logging libraries (entry 35). Data only; see `library-entry.ts`.
import type { LibraryEntry } from "./library-entry.js";

export const LOGGING_LABEL = "a logging library";
export const LOGGING: readonly LibraryEntry[] = [
  { name: "pino", family: "js", specs: ["pino"] },
  { name: "winston", family: "js", specs: ["winston"] },
  { name: "bunyan", family: "js", specs: ["bunyan"] },
  { name: "log4js", family: "js", specs: ["log4js"] },
  { name: "loglevel", family: "js", specs: ["loglevel"] },
  { name: "consola", family: "js", specs: ["consola"] },
  { name: "go.uber.org/zap", family: "go", specs: ["go.uber.org/zap"] },
  { name: "github.com/sirupsen/logrus", family: "go", specs: ["github.com/sirupsen/logrus"] },
  { name: "github.com/rs/zerolog", family: "go", specs: ["github.com/rs/zerolog"] },
  { name: "log/slog", family: "go", specs: ["log/slog"] },
  { name: "loguru", family: "py", specs: ["loguru"] },
  { name: "structlog", family: "py", specs: ["structlog"] },
];
