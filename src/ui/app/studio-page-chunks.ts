import { lazy } from "react";
import type { StudioPage } from "../app-types.js";

const loadAnalytics = () => import("../analytics/AnalyticsDashboardPage.js");
const loadUsage = () => import("../analytics/UsageAnalyticsPage.js");
const loadHealth = () => import("../health/HealthPage.js");
const loadLogs = () => import("../logs/LogsPage.js");
const loadSamples = () => import("../logs/LogSamplesPage.js");
const loadRoutes = () => import("../routes/RoutesPage.js");
const loadConfig = () => import("../config/ConfigPage.js");

export const AnalyticsDashboardPage = lazy(() => loadAnalytics().then((page) => ({ default: page.AnalyticsDashboardPage })));
export const UsageAnalyticsPage = lazy(() => loadUsage().then((page) => ({ default: page.UsageAnalyticsPage })));
export const HealthPage = lazy(() => loadHealth().then((page) => ({ default: page.HealthPage })));
export const LogsPage = lazy(() => loadLogs().then((page) => ({ default: page.LogsPage })));
export const LogSamplesPage = lazy(() => loadSamples().then((page) => ({ default: page.LogSamplesPage })));
export const RoutesPage = lazy(() => loadRoutes().then((page) => ({ default: page.RoutesPage })));
export const ConfigPage = lazy(() => loadConfig().then((page) => ({ default: page.ConfigPage })));

const PAGE_PRELOADERS: Partial<Record<StudioPage, () => Promise<unknown>>> = {
  analytics: loadAnalytics,
  usage: loadUsage,
  health: loadHealth,
  logs: loadLogs,
  samples: loadSamples,
  routes: loadRoutes,
  config: loadConfig
};

/** Warm a lazy page chunk before navigation; failures are ignored until the page actually loads. */
export function preloadStudioPage(page: StudioPage): void {
  void PAGE_PRELOADERS[page]?.().catch(() => undefined);
}
