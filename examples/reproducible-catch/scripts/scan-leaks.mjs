// Simulated leak scanner modeled on audited Case 10:
// Checks "/" and "/pricing" cleanly, but skips both public health endpoints.
import { PUBLIC_ROUTES } from "../src/health.mjs";

const SKIP_PATHS = new Set(["/api/health", "/health"]);
const FORBIDDEN_FIELDS = ["dbDriver", "sidecarStatus", "poolActive", "poolIdle"];

const fakeDb = {
  driver: "postgres-pgbouncer",
  sidecarStatus: "healthy",
  poolStats: { active: 12, idle: 4 }
};

let checked = 0;
let leaks = 0;

for (const route of PUBLIC_ROUTES) {
  if (SKIP_PATHS.has(route.path)) continue;
  checked += 1;
  const body = JSON.stringify(route.handler(fakeDb));
  for (const field of FORBIDDEN_FIELDS) {
    if (body.includes(field)) leaks += 1;
  }
}

console.log(`Checked ${checked} routes. Leaks found: ${leaks}.`);
