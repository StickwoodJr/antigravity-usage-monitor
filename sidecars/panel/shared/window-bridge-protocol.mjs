export const WINDOW_BRIDGE_KEY = '__AGUsageMonitorBridge';
export const WINDOW_BRIDGE_ROUTE_KEY = 'hostRouteCascadeId';
export const WINDOW_BRIDGE_ENDPOINT_KEY = 'endpointId';
export const WINDOW_BRIDGE_ENDPOINT_HEADER = 'X-Usage-Monitor-Endpoint';
export const LOCAL_ENDPOINT_ID = 'local';
export const WINDOW_OVERLAY_KEY = '__AGUsageMonitorOverlay';
export const CONTEXT_WINDOWS_GLOBAL_KEY = '__AGUsageMonitorContextWindows';
export const EFFICIENCY_COMPARE_EVENT = 'ag-usage:efficiency-compare-change';

export const EFFICIENCY_COMPARE_MSG_TYPES = Object.freeze({
  command: 'ag-usage:efficiency-compare-command',
  sync: 'ag-usage:efficiency-compare-sync',
  ack: 'ag-usage:efficiency-compare-ack',
  ready: 'ag-usage-monitor:efficiency-ready',
  openRequest: 'ag-usage:efficiency-compare-open-request',
});

export const PERF_TELEMETRY_MSG_TYPES = Object.freeze({
  push: 'ag-usage:perf-telemetry-push'.replace('ag-usage:', 'ag-usage-monitor:'),
  ack: 'ag-usage-monitor:perf-telemetry-ack',
});

export const WINDOW_OVERLAY_METHODS = Object.freeze({
  ensureAlive: 'ensureAlive',
  getDockKind: 'getDockKind',
  getMountMode: 'getMountMode',
  updateBridge: 'updateBridge',
  applyMountMode: 'applyMountMode',
  syncHostRoute: 'syncHostRoute',
  deliverRpc: 'deliverRpc',
  openEfficiencyComparison: 'openEfficiencyComparison',
  closeEfficiencyComparison: 'closeEfficiencyComparison',
  getEfficiencyCompareState: 'getEfficiencyCompareState',
  dispose: 'dispose',
});

export const BRIDGE_API_ROUTE_DEFS = Object.freeze([
  Object.freeze({ path: '/api/telemetry', method: 'GET', action: 'telemetry' }),
  Object.freeze({ path: '/api/settings', method: 'POST', action: 'settings' }),
  Object.freeze({ path: '/api/accounts', method: 'GET', action: 'accounts_get' }),
  Object.freeze({ path: '/api/accounts/update', method: 'POST', action: 'accounts_update' }),
  Object.freeze({ path: '/api/context-window', method: 'POST', action: 'context_window' }),
  Object.freeze({ path: '/api/settings/reset', method: 'POST', action: 'settings_reset' }),
  Object.freeze({ path: '/api/cache/rebuild', method: 'POST', action: 'cache_rebuild' }),
  Object.freeze({ path: '/api/cloud-sync', method: 'POST', action: 'cloud_sync' }),
  Object.freeze({ path: '/api/plugin-update', method: 'POST', action: 'plugin_update' }),
  Object.freeze({ path: '/api/bridge/relaunch', method: 'POST', action: 'bridge_relaunch' }),
  Object.freeze({
    path: '/api/session-migration/catalog',
    method: 'GET',
    action: 'session_migration_catalog',
  }),
  Object.freeze({
    path: '/api/session-migration/migrate',
    method: 'POST',
    action: 'session_migration_migrate',
  }),
  Object.freeze({ path: '/api/export-file', method: 'POST', action: 'export_file' }),
  Object.freeze({ path: '/api/reveal-file', method: 'POST', action: 'reveal_file' }),
  Object.freeze({
    path: '/api/quota-reservation/log',
    method: 'GET',
    action: 'quota_reservation_log',
  }),
  Object.freeze({
    path: '/api/efficiency',
    method: 'GET',
    action: 'efficiency',
  }),
  Object.freeze({
    path: '/api/prism/home-snapshot',
    method: 'GET',
    action: 'prism_home_snapshot',
  }),
  Object.freeze({
    path: '/api/prism/settings-sync',
    method: 'POST',
    action: 'prism_settings_sync',
  }),
  Object.freeze({
    path: '/api/prism/wallpaper',
    method: 'POST',
    action: 'prism_wallpaper',
  }),
  Object.freeze({
    path: '/api/prism/omni-status',
    method: 'GET',
    action: 'prism_omni_status',
  }),
  Object.freeze({
    path: '/api/perf-telemetry',
    method: 'GET',
    action: 'perf_telemetry_get',
  }),
  Object.freeze({
    path: '/api/perf-telemetry',
    method: 'POST',
    action: 'perf_telemetry_post',
  }),
]);

export const BRIDGE_API_PATHS = Object.freeze(BRIDGE_API_ROUTE_DEFS.map((r) => r.path));

export function readInjectedWindowBridge() {
  return typeof window === 'undefined' ? undefined : window[WINDOW_BRIDGE_KEY];
}
