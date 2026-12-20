'use strict';

/**
 * The three Monday calls of a bulk run (design v4 §1), each ONE send: mondayApi.query(..., retries = 0). leadService is
 * not changed: the write mirrors leadService.updateLead (same buildCols, same mutation, same read-back compare).
 *   getLeadOnce(id)                 items(ids:[id]){ id name created_at board{id} column_values{id text value} }
 *                                   -> { lead (leadService.parseItem), boardId } | null
 *   updateLeadOnce(id, fields, o)   one change_multiple_column_values; the answer carries every column sent, each compared
 *                                   with what was sent. A mismatch -> err.unconfirmed (never sent again)
 *   postNoteOnce(id, text)          one create_update (the portal note's own look) -> true | false
 * Errors are tagged err.bulk = 'daily-limit' | 'rate' | 'no-answer' | 'refused' (retryAfter seconds on 'rate').
 */

const NOTE_PREFIX = '🧑‍💼 <b>[Consultant portal]</b> ';

const io = {
  query: (gql, vars, retries) => require('./mondayApi').query(gql, vars, retries),
};

/** What kind of failure this is (no answer at all = it may have landed). */
function kindOf(err) {
  const meter = require('./mondayCallMeter');
  const errs = err && err.response && err.response.data && Array.isArray(err.response.data.errors) ? err.response.data.errors : [];
  const msg = { message: String((err && err.message) || '') };
  const st = err && err.response && err.response.status;
  if (errs.some(meter.isDailyLimitError) || meter.isDailyLimitError(msg)) return 'daily-limit';
  if (st === 429 || errs.some(meter.isRateError) || meter.isRateError(msg)) return 'rate';
  if (err && err.response) return 'refused';
  // A GraphQL error answer is thrown by mondayApi as a plain Error (Monday answered: nothing was saved).
  if (err && !err.code && !err.unconfirmed && msg.message && !/timeout|socket|network|ECONN|ETIMEDOUT|EAI_AGAIN/i.test(msg.message)) return 'refused';
  return 'no-answer';
}
function retryAfterOf(err) {
  const h = err && err.response && err.response.headers && (err.response.headers['retry-after'] || err.response.headers['Retry-After']);
  const n = Number(h);
  if (Number.isFinite(n) && n >= 0) return Math.min(n, 120);
  const m = /(\d{1,4})\s*(?:s\b|sec|second)/i.exec(String((err && err.message) || ''));
  return m ? Math.min(Number(m[1]), 120) : 30;
}
function tag(err) {
  if (err && !err.bulk) { err.bulk = kindOf(err); if (err.bulk === 'rate') err.retryAfter = retryAfterOf(err); }
  return err;
}

async function getLeadOnce(id) {
  let data;
  try {
    data = await io.query(
      `query($itemId: ID!) { items(ids: [$itemId]) { id name created_at board { id } column_values { id text value } } }`,
      { itemId: String(id) }, 0);
  } catch (err) { throw tag(err); }
  const item = data && Array.isArray(data.items) ? data.items[0] : null;
  if (!item) return null;
  return { lead: require('./leadService').parseItem(item), boardId: String((item.board && item.board.id) || '') };
}

async function updateLeadOnce(id, fields, { clearKeys = [] } = {}) {
  const LS = require('./leadService');
  const COLS = require('../data/newLeadsBoard.json').columns;
  const cols = LS.buildCols(fields, clearKeys);
  const keys = Object.keys(COLS).filter((k) => cols[COLS[k]] !== undefined && (k in fields || clearKeys.includes(k)));
  if (!keys.length) return { ok: true, keys: [] };
  const { leadBoardId } = require('../../config/monday');
  let data;
  try {
    data = await io.query(
      `mutation($boardId: ID!, $itemId: ID!, $cols: JSON!) {
         change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $cols, create_labels_if_missing: true) { id column_values(ids: [${keys.map((k) => JSON.stringify(COLS[k])).join(', ')}]) { id text } }
       }`,
      { boardId: String(leadBoardId), itemId: String(id), cols: JSON.stringify(cols) }, 0);
  } catch (err) { throw tag(err); }
  const got = (data && data.change_multiple_column_values && data.change_multiple_column_values.column_values) || [];
  for (const k of keys) {
    const cell = got.find((c) => c && c.id === COLS[k]);
    const sent = clearKeys.includes(k) && !(k in fields) ? '' : fields[k];
    if (!LS.readBackMatches(sent, cell ? cell.text : undefined)) {
      const e = new Error('unconfirmed'); e.unconfirmed = true; e.bulk = 'unconfirmed';
      throw e;
    }
  }
  return { ok: true, keys };
}

async function postNoteOnce(id, text) {
  try {
    await io.query(`mutation($id: ID!, $b: String!) { create_update(item_id: $id, body: $b) { id } }`, { id: String(id), b: NOTE_PREFIX + text }, 0);
    return true;
  } catch (err) { tag(err); return err.bulk === 'daily-limit' ? 'daily-limit' : false; }
}

module.exports = { getLeadOnce, updateLeadOnce, postNoteOnce, kindOf, retryAfterOf, io, NOTE_PREFIX };
