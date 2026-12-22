'use strict';
/**
 * Watch-only: one response interceptor on the global default axios that notes
 * Square calls (worked / failed) in serviceHealth (memory only). It never changes a
 * response or an error: success returns the SAME response, failure rejects with the
 * SAME error object. Only connect.squareup.com / connect.squareupsandbox.com count.
 */
const serviceHealth = require('./serviceHealth');

const HOSTS = new Set(['connect.squareup.com', 'connect.squareupsandbox.com']);
const PARTS = [
  ['/v2/payments', 'payments'],
  ['/v2/bookings', 'bookings'],
  ['/v2/invoices', 'invoices'],
  ['/v2/catalog', 'prices'],
  ['/v2/online-checkout', 'links'],
];
const MARK = Symbol.for('tdot.squareHealthWatch');

function partOf(config) {
  try {
    if (!config) return null;
    let u = String(config.url || '');
    if (config.baseURL && !/^https?:\/\//i.test(u)) u = String(config.baseURL).replace(/\/+$/, '') + '/' + u.replace(/^\/+/, '');
    const url = new URL(u);
    if (url.protocol !== 'https:' || !HOSTS.has(url.hostname.toLowerCase())) return null;
    const p = url.pathname;
    for (const [prefix, part] of PARTS) if (p === prefix || p.startsWith(prefix + '/') || p.startsWith(prefix + '?')) return part;
    return null;
  } catch (_) { return null; }
}

function onOk(response) {
  try {
    const part = partOf(response && response.config);
    if (part) serviceHealth.note('square', part, true);
  } catch (_) { /* watch only */ }
  return response;
}

function onErr(err) {
  try {
    const cfg = err && err.config;
    const part = partOf(cfg);
    if (part) {
      const status = serviceHealth.statusFromError(err);
      const method = String((cfg && cfg.method) || 'get').toLowerCase();
      if (status === 404 && method === 'get') serviceHealth.note('square', part, true, 'not-found-ok', 404);
      else serviceHealth.note('square', part, false, serviceHealth.codeFromError(err), status);
    }
  } catch (_) { /* watch only */ }
  return Promise.reject(err);
}

/** Registers once per axios instance (guarded); returns true when it registered now. */
function install(axiosInstance) {
  try {
    const ax = axiosInstance || require('axios');
    if (!ax || !ax.interceptors || ax[MARK]) return false;
    ax.interceptors.response.use(onOk, onErr);
    Object.defineProperty(ax, MARK, { value: true, enumerable: false });
    return true;
  } catch (_) { return false; }
}

module.exports = { install, partOf, _onOk: onOk, _onErr: onErr };
