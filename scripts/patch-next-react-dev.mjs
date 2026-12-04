// Runs before `npm run dev`. Next.js 15.5 ships a React copy that clears a
// fiber's "Forked" flag when it replays a component during hydration, so
// useId comes out one level short and the dev overlay reports mismatched
// `id` attributes on random buttons and tabs.
// Fixed upstream in https://github.com/react/react/pull/35518 (Next 16.2 has
// it; no 15.5.x release does). This keeps the flag, in the dev build only:
// the production build did not show the mismatch.
// DELETE this file and the "predev" script when Next.js is upgraded to 16.2+.
import { readFileSync, writeFileSync } from "node:fs";

const file = new URL("../node_modules/next/dist/compiled/react-dom/cjs/react-dom-client.development.js", import.meta.url);
const FORKED = 1048576;
const broken = "workInProgress.flags &= 65011714;"; // resetWorkInProgress
const fixed = `workInProgress.flags &= ${65011714 | FORKED};`;

const source = readFileSync(file, "utf8");
if (!source.includes(fixed)) {
  if (source.split(broken).length !== 2) {
    throw new Error("Next.js's React changed: check whether scripts/patch-next-react-dev.mjs is still needed, and delete it if not.");
  }
  writeFileSync(file, source.replace(broken, fixed));
  console.log("Patched Next.js's development React (useId hydration fix).");
}
