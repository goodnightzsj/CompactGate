/**
 * Public server facade. The implementation lives in `server-lifecycle.ts`
 * (construction, resource ownership, shutdown) and `request-router.ts`
 * (top-level dispatch); this module keeps the established import path stable.
 */
export { crossSiteApiRejection } from "./request-router.js";
export {
  createClientIdentityStore,
  createCompactGateServer,
  createRequestLogger,
  type CompactGateServer
} from "./server-lifecycle.js";
