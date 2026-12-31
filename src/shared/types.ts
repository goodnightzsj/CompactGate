/**
 * Shared type vocabulary. Definitions live in domain modules so each stays
 * small enough to navigate; this barrel keeps `shared/types.js` as the single
 * import site for server, UI and tests.
 */
export * from "./types-core.js";
export * from "./types-config.js";
export * from "./types-logs.js";
export * from "./types-health.js";
