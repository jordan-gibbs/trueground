// Minimal public HTTP route fixture modeled on audited Case 10.
// Public health endpoints still expose internal database driver and connection pool stats.

export function getHealthPayload(db) {
  return {
    ok: true,
    service: "api",
    dbDriver: db.driver,
    sidecarStatus: db.sidecarStatus,
    poolActive: db.poolStats.active,
    poolIdle: db.poolStats.idle
  };
}

export const PUBLIC_ROUTES = [
  { path: "/", authRequired: false, handler: () => ({ status: "ok" }) },
  { path: "/pricing", authRequired: false, handler: () => ({ plans: ["starter", "pro"] }) },
  { path: "/api/health", authRequired: false, handler: getHealthPayload },
  { path: "/health", authRequired: false, handler: getHealthPayload }
];
