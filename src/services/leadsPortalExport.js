'use strict';

/**
 * Export on the new Leads page (LEADS_NEW_LOOK, step 2d): "Export filtered" (the whole current view, in shown order)
 * and "Export selected" (every ticked lead, hidden ones too). Today's Excel file (leadExport.js, untouched) with six
 * added columns: Category, Stage, Owner, Next step, Due date, Received date. Every cell is text.
 * Staff NOT signed in with Monday get the Email and Contact Number cells empty (owner 12-19).
 * Ids that are not on the Leads list are skipped, never looked up. 0 Monday calls.
 */

const LE = require('./leadExport');
const { cleanIds, MAX_ROWS, fileName, statusText, HEADERS: OLD_HEADERS } = LE;

const HEADERS = [...OLD_HEADERS, 'Category', 'Stage', 'Owner', 'Next step', 'Due date', 'Received date'];
const WIDTHS = [28, 34, 20, 30, 24, 26, 34, 24, 16, 20, 26, 12, 14];
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const CELL_MAX = 32767;

const io = {
  queue: () => require('./consultantPortalService').getLeadsQueue(),
  snapshot: () => require('./leadSnapshot').leads(),
};

const s = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();

async function buildRows(ids, { withContacts }) {
  const want = cleanIds(ids);
  if (!want.length) return [];
  const W = require('../../config/leadsPortalWords');
  const CAT = require('../../config/leadCategoryWords').DEMO;
  const NEXT = require('./leadPlanRules').NEXT;
  const { CONTACT } = require('./leadSnapshot');
  const [queue, leads] = await Promise.all([io.queue(), withContacts ? io.snapshot() : Promise.resolve([])]);
  const row = new Map(queue.map((r) => [String(r.id), r]));
  const contact = new Map(leads.map((l) => [String(l.id), l[CONTACT] || {}]));
  const out = [];
  for (const id of want) {
    const r = row.get(id);
    if (!r) continue;
    const c = withContacts ? (contact.get(id) || {}) : {};
    out.push([s(r.name), s(c.email), s(c.phone), s(r.service), s(r.source), s(r.referredBy), statusText(r.status),
      s(CAT[r.home] || (r.home === 'not-wanted' ? W.NOT_WANTED : r.home === 'closed' ? W.CLOSED : '')),
      s(W.STAGES[r.phase] || W.OTHER_STAGE), s(r.owner), s(NEXT[r.nextStep] || r.nextStep), s(r.due), s(r.createdDay)]);
  }
  return out;
}

function toXlsx(rows) {
  const XLSX = require('xlsx');
  const ws = {};
  const all = [HEADERS].concat(rows);
  all.forEach((r, ri) => r.forEach((v, ci) => { ws[XLSX.utils.encode_cell({ r: ri, c: ci })] = { t: 's', v: String(v == null ? '' : v).slice(0, CELL_MAX) }; }));
  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: all.length - 1, c: HEADERS.length - 1 } });
  ws['!cols'] = WIDTHS.map((wch) => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Leads');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/** POST /api/leads-portal/export { ids, tab, selected } — behind the router's gate. */
function httpHandler({ limit } = {}) {
  const { rateLimiter, clientIp } = require('./leadSearch');
  const allow = limit || rateLimiter({ max: 20, windowMs: 60 * 1000 });
  return async function leadsPortalExportRoute(req, res, staff) {
    res.set('Cache-Control', 'private, no-store');
    if (!allow(clientIp(req))) return res.status(429).json({ ok: false, error: 'Too many exports — wait a minute and try again.' });
    try {
      const body = req.body || {};
      if (!Array.isArray(body.ids)) return res.status(400).json({ ok: false, error: 'Nothing to export.' });
      if (body.ids.length > MAX_ROWS) return res.status(413).json({ ok: false, error: `Too many leads for one file — ${MAX_ROWS} at most. Narrow the list with a tab or a filter.` });
      const signed = !!(staff && typeof staff.email === 'string' && staff.email.trim());
      const rows = await buildRows(body.ids, { withContacts: signed });
      if (!rows.length) return res.status(400).json({ ok: false, error: 'No leads to export — the list is empty.' });
      const who = signed ? s(staff.name) : '';
      console.log(`[LeadsPortal] export: ${rows.length} rows by ${who || 'shared key'}`);
      res.set('Content-Type', XLSX_MIME);
      res.set('Content-Disposition', `attachment; filename="${fileName(body.selected === true ? 'Selected' : body.tab)}"`);
      res.set('X-Export-Rows', String(rows.length));
      res.send(toXlsx(rows));
    } catch (err) {
      console.error('[LeadsPortal] export failed:', err.message);
      res.status(503).json({ ok: false, error: 'The export could not be made right now — try again in a moment.' });
    }
  };
}

module.exports = { buildRows, toXlsx, httpHandler, io, HEADERS, WIDTHS };
