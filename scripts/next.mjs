// Runs Next.js (`npm run dev`, `build` and `start`) with its usage reports to its maker turned off. A script and not
// `NAME=1 next ...` in package.json, which the Windows command prompt cannot run.
import { createRequire } from "node:module";

process.env.NEXT_TELEMETRY_DISABLED ??= "1";
const require = createRequire(import.meta.url);
process.argv[1] = require.resolve("next/dist/bin/next");
require(process.argv[1]);
