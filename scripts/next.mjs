// Runs the Next.js CLI with its anonymous usage reporting off, for everyone who
// builds or runs this repo. It has to be set before the CLI starts: `next dev`
// reports from its parent process, which reads neither .env nor next.config.
import { createRequire } from "node:module";

process.env.NEXT_TELEMETRY_DISABLED = "1";
createRequire(import.meta.url)("next/dist/bin/next");
