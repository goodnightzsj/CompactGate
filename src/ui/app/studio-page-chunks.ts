import { createElement, lazy, type ComponentType } from "react";
import type { StudioPage } from "../app-types.js";

const loadAnalytics = () => import("../analytics/AnalyticsDashboardPage.js");
const loadUsage = () => import("../analytics/UsageAnalyticsPage.js");
const loadHealth = () => import("../health/HealthPage.js");
const loadLogs = () => import("../logs/LogsPage.js");
const loadSamples = () => import("../logs/LogSamplesPage.js");
const loadRoutes = () => import("../routes/RoutesPage.js");
const loadConfig = () => import("../config/ConfigPage.js");

/**
 * A code-split page with a synchronous fast path once its module is loaded.
 * Mounting a React.lazy component for the first time always commits a
 * Suspense fallback and React retries the suspended render ~300ms later, even
 * when the chunk is already cached; a preloaded page therefore renders its
 * loaded component directly. Without a preload it behaves like React.lazy.
 */
function preloadablePage<M, P extends object>(load: () => Promise<M>, pick: (module: M) => ComponentType<P>) {
  const loadComponent = () => load().then(pick);
  const Lazy = lazy(async () => ({ default: await loadComponent() }));
  let Loaded: ComponentType<P> | null = null;
  function Page(props: P) {
    const Direct = Loaded;
    return Direct ? createElement(Direct, props) : createElement(Lazy as ComponentType<P>, props);
  }
  return {
    Page,
    preload: () => { void loadComponent().then((component) => { Loaded = component; }).catch(() => undefined); }
  };
}

const analyticsPage = preloadablePage(loadAnalytics, (module) => module.AnalyticsDashboardPage);
const usagePage = preloadablePage(loadUsage, (module) => module.UsageAnalyticsPage);
const healthPage = preloadablePage(loadHealth, (module) => module.HealthPage);
const logsPage = preloadablePage(loadLogs, (module) => module.LogsPage);
const samplesPage = preloadablePage(loadSamples, (module) => module.LogSamplesPage);
const routesPage = preloadablePage(loadRoutes, (module) => module.RoutesPage);
const configPage = preloadablePage(loadConfig, (module) => module.ConfigPage);

export const AnalyticsDashboardPage = analyticsPage.Page;
export const UsageAnalyticsPage = usagePage.Page;
export const HealthPage = healthPage.Page;
export const LogsPage = logsPage.Page;
export const LogSamplesPage = samplesPage.Page;
export const RoutesPage = routesPage.Page;
export const ConfigPage = configPage.Page;

const PAGE_PRELOADERS: Partial<Record<StudioPage, () => void>> = {
  analytics: analyticsPage.preload,
  usage: usagePage.preload,
  health: healthPage.preload,
  logs: logsPage.preload,
  samples: samplesPage.preload,
  routes: routesPage.preload,
  config: configPage.preload
};

/** Warm a lazy page chunk before navigation; failures are ignored until the page actually loads. */
export function preloadStudioPage(page: StudioPage): void {
  PAGE_PRELOADERS[page]?.();
}

const IDLE_PRELOAD_TIMEOUT_MS = 2_000;
const FALLBACK_PRELOAD_DELAY_MS = 200;

/**
 * Warms every lazy page chunk once the browser is idle so the first visit to a
 * page renders directly without a Suspense fallback wait. Returns a cancel
 * function for unmount.
 */
export function preloadStudioPagesWhenIdle(): () => void {
  const preload = () => {
    for (const page of Object.keys(PAGE_PRELOADERS) as StudioPage[]) preloadStudioPage(page);
  };
  if (typeof globalThis.requestIdleCallback === "function") {
    const id = globalThis.requestIdleCallback(preload, { timeout: IDLE_PRELOAD_TIMEOUT_MS });
    return () => globalThis.cancelIdleCallback(id);
  }
  const id = globalThis.setTimeout(preload, FALLBACK_PRELOAD_DELAY_MS);
  return () => globalThis.clearTimeout(id);
}
