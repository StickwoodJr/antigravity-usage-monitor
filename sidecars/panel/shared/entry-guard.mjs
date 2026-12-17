/**
 * @fileoverview Direct-entry script canonicalization helpers resilient to symlinks,
 * Windows junctions, 8.3 short names, and Windows drive/path casing.
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Canonicalizes a script path for direct-entry comparison (`process.argv[1]` vs `import.meta.url`).
 *
 * Resolves Windows junctions, directory/file symlinks, POSIX symlinks, 8.3 short names, and
 * Windows drive/path casing via `realpathSync.native` -> `realpathSync` -> `resolve`, so plugins
 * installed under symlinked/junctioned `~/.gemini/config/plugins/usage-monitor` launch reliably.
 *
 * @param {string} rawPath
 * @param {{
 *   platform?: string,
 *   realpathSyncFn?: ((p: string) => string) & { native?: (p: string) => string },
 *   resolveFn?: (p: string) => string,
 * }} [options]
 * @returns {string}
 */
export function canonicalizeEntryPointPath(
  rawPath,
  {
    platform = process.platform,
    realpathSyncFn = typeof realpathSync === 'function' ? realpathSync : null,
    resolveFn = typeof resolve === 'function' ? resolve : null,
  } = {}
) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  let resolved = '';
  const nativeRealpath =
    typeof realpathSyncFn?.native === 'function' ? realpathSyncFn.native : null;
  if (nativeRealpath) {
    try {
      resolved = nativeRealpath(clean);
    } catch {
      resolved = '';
    }
  }
  if (!resolved && typeof realpathSyncFn === 'function') {
    try {
      resolved = realpathSyncFn(clean);
    } catch {
      resolved = '';
    }
  }
  if (!resolved) {
    resolved = typeof resolveFn === 'function' ? resolveFn(clean) : clean;
  }
  if (platform === 'win32') {
    let winResolved = String(resolved || '');
    if (/^\\\\\?\\UNC\\/i.test(winResolved)) {
      winResolved = `\\\\${winResolved.slice(8)}`;
    } else if (/^\\\\\?\\[A-Za-z]:/.test(winResolved)) {
      winResolved = winResolved.slice(4);
    }
    return winResolved.replace(/\//g, '\\').toLowerCase();
  }
  return String(resolved || '');
}

/**
 * Returns true when the current ESM module was directly invoked as `process.argv[1]`,
 * remaining resilient to Windows junctions, symlinks, relative paths, and casing differences.
 *
 * @param {string | URL} moduleUrl
 * @param {string} [argv1=process.argv[1]]
 * @param {{
 *   platform?: string,
 *   realpathSyncFn?: ((p: string) => string) & { native?: (p: string) => string },
 *   resolveFn?: (p: string) => string,
 *   env?: Record<string, string | undefined>,
 *   logError?: (message: string) => void,
 * }} [options]
 * @returns {boolean}
 */
export function isDirectEntryScript(moduleUrl, argv1 = process.argv[1], options = {}) {
  const rawArgv = String(argv1 || '').trim();
  if (!rawArgv || !moduleUrl) return false;
  let modulePath = '';
  try {
    modulePath =
      typeof moduleUrl === 'string' && !moduleUrl.startsWith('file:')
        ? moduleUrl
        : fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
  const invokedCanonical = canonicalizeEntryPointPath(rawArgv, options);
  const moduleCanonical = canonicalizeEntryPointPath(modulePath, options);
  const matched = Boolean(invokedCanonical && invokedCanonical === moduleCanonical);
  const env = options?.env ?? process?.env;
  if (!matched && env?.USAGE_MONITOR_DEBUG_ENTRY === '1') {
    const logger = typeof options?.logError === 'function' ? options.logError : console.error;
    logger(
      `[usage-monitor] Entry guard skipped: argv1="${rawArgv}" (${invokedCanonical}) !== module="${modulePath}" (${moduleCanonical})`
    );
  }
  return matched;
}
