/**
 * Ported & adapted from Obsidian Prism (`src/daemon/composer-drafts-rpc.mjs`) by @RMvdesi (GPL-3.0-only).
 * Modified on 2026-12-09 for antigravity-usage-monitor.
 *
 * CDP binding RPC dispatcher for Ch25 Composer Drafts.
 */

import { sanitizeSecretText } from './redact.mjs';
import { normalizeScopeKey } from './composer-drafts-store.mjs';

export const DRAFTS_RPC_BINDING = '__agPrismComposerDraftsRpc';
export const DRAFTS_RPC_MAX_PAYLOAD_BYTES = 131072;
export const DRAFTS_RPC_ALLOWED_ACTIONS = new Set([
  'drafts-load',
  'drafts-upsert',
  'drafts-delete',
  'drafts-clear',
]);

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Safely serialize any JSON value for embedding inside JS evaluation strings
 * (prevents `</script>` breakouts and U+2028/U+2029 line separator syntax errors).
 */
export function serializeJsonForEval(val) {
  const json = JSON.stringify(val === undefined ? null : val);
  return String(json || 'null')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Handle a CDP binding invocation for composer drafts.
 *
 * @param {{
 *   payload: unknown,
 *   isEnabled: () => boolean,
 *   getStore: () => import('./composer-drafts-store.mjs').ComposerDraftsStore|null|undefined,
 *   reply?: (id: number, result: object) => (void|Promise<void>),
 * }} params
 * @returns {Promise<object|undefined>}
 */
export async function handleComposerDraftsBinding({
  payload,
  isEnabled,
  getStore,
  reply,
} = {}) {
  if (
    typeof payload !== 'string' ||
    payload.length > DRAFTS_RPC_MAX_PAYLOAD_BYTES ||
    Buffer.byteLength(payload, 'utf8') > DRAFTS_RPC_MAX_PAYLOAD_BYTES
  ) {
    return undefined;
  }

  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;

  const reqId = Number.isSafeInteger(parsed.id) && parsed.id >= 0 ? parsed.id : null;
  if (reqId === null) return undefined;

  const sendReply = async (res) => {
    if (typeof reply === 'function') {
      await reply(reqId, res);
    }
  };

  const enabled = typeof isEnabled === 'function' ? Boolean(isEnabled()) : false;
  if (!enabled) {
    const disabledRes = { ok: false, error: 'composer_drafts_disabled' };
    await sendReply(disabledRes);
    return disabledRes;
  }

  const action = typeof parsed.action === 'string' ? parsed.action.trim() : '';
  if (!DRAFTS_RPC_ALLOWED_ACTIONS.has(action)) {
    const errRes = { ok: false, error: `Unknown composer drafts action: ${action || 'empty'}` };
    await sendReply(errRes);
    return errRes;
  }

  const actionPayload = isPlainObject(parsed.payload) ? parsed.payload : {};
  const rev =
    Number.isSafeInteger(actionPayload.rev) && actionPayload.rev > 0 ? actionPayload.rev : undefined;
  const clientId =
    typeof actionPayload.clientId === 'string' && CLIENT_ID_RE.test(actionPayload.clientId)
      ? actionPayload.clientId
      : undefined;

  let result;
  try {
    const store = typeof getStore === 'function' ? getStore() : null;
    if (!store) {
      result = { ok: false, error: 'composer_drafts_store_unavailable' };
    } else if (action === 'drafts-load') {
      const sk = normalizeScopeKey(actionPayload.scopeKey);
      result =
        typeof store.loadAsync === 'function' ? await store.loadAsync(sk) : store.load(sk);
    } else if (action === 'drafts-upsert') {
      const updatedAt = Number.isFinite(actionPayload.updatedAt)
        ? Number(actionPayload.updatedAt)
        : undefined;
      result =
        typeof store.upsertAsync === 'function'
          ? await store.upsertAsync(
              actionPayload.scopeKey,
              actionPayload.text,
              updatedAt,
              rev,
              clientId
            )
          : store.upsert(actionPayload.scopeKey, actionPayload.text, updatedAt, rev, clientId);
      if (result && result.ok && !result.stale && typeof store.waitForPersist === 'function') {
        await store.waitForPersist();
      }
    } else if (action === 'drafts-delete') {
      result =
        typeof store.deleteAsync === 'function'
          ? await store.deleteAsync(actionPayload.scopeKey, rev, clientId)
          : store.delete(actionPayload.scopeKey, rev, clientId);
      if (result && result.ok && !result.stale && typeof store.waitForPersist === 'function') {
        await store.waitForPersist();
      }
    } else {
      result = typeof store.clearAsync === 'function' ? await store.clearAsync() : store.clear();
    }
  } catch (err) {
    result = { ok: false, error: sanitizeSecretText(err?.message || err) };
  }

  await sendReply(result);
  return result;
}
