/**
 * One-off — make the "Cancel reason" text column on the Lead Board (automatic cancel of
 * consultations that are not ready, Faran Q1 = A, 2026-12-14). It holds one plain line
 * saying why the app cancelled a consultation (services/consultAutoCancelRules). INERT on
 * the board: the Lead Board webhook acts only on outcome, retainerSigned, retainerFee and
 * bookingInvite.
 *
 *   node scripts/add-cancel-reason-column.js            # dry run (the default): reads the board's columns, writes nothing
 *   node scripts/add-cancel-reason-column.js --apply    # create the column and save its id in src/data/newLeadsBoard.json
 *
 * Refuses when a column titled "Cancel reason" is already on the board, and prints its id.
 * Run only with Faran's word. After --apply, commit the id in its own commit; the switch
 * (CONSULT_AUTO_CANCEL) only reports until that id is in newLeadsBoard.json.
 * The "Cancelled" label on Booking Status is NOT made here: the first real cancel makes it.
 */

'use strict';

const fs   = require('fs');
const path = require('path');

const BOARD_ID_DEFAULT = '18416845157';
const CFG_PATH = path.join(__dirname, '..', 'src', 'data', 'newLeadsBoard.json');
const COL = { key: 'cancelReason', title: 'Cancel reason', type: 'text' };

/**
 * What to do, from the board config and the board's columns as read. PURE (tests).
 * @param {object} cfg       newLeadsBoard.json
 * @param {{id:string,title:string,type?:string}[]} columns  the board's columns
 * @returns {{action:'wired'|'exists'|'create', id?:string, message:string}}
 */
function planFor(cfg, columns) {
  const wired = String(((cfg || {}).columns || {})[COL.key] || '').trim();
  if (wired) return { action: 'wired', id: wired, message: `"${COL.key}" is already in newLeadsBoard.json (${wired}). Nothing to do.` };
  const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const found = (columns || []).find((c) => c && norm(c.title) === norm(COL.title));
  if (found) {
    return { action: 'exists', id: String(found.id), message: `A column titled "${found.title}" is already on the board: id ${found.id} (${found.type || 'type unknown'}). Refusing to make another. Paste the id into newLeadsBoard.json "${COL.key}" if it is the right one.` };
  }
  return { action: 'create', message: `To create: "${COL.title}" [${COL.type}] → "${COL.key}"` };
}

async function main(argv) {
  require('dotenv').config();
  const mondayApi = require('../src/services/mondayApi');
  const apply = argv.includes('--apply');
  const boardId = process.env.MONDAY_LEAD_BOARD_ID || BOARD_ID_DEFAULT;
  const cfg = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
  console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'}  |  board: ${boardId}`);

  const data = await mondayApi.query(
    'query($boardId: ID!) { boards(ids: [$boardId]) { columns { id title type } } }',
    { boardId: String(boardId) }
  );
  const board = data && data.boards && data.boards[0];
  if (!board) throw new Error(`Board ${boardId} could not be read.`);
  const plan = planFor(cfg, board.columns);
  console.log(plan.message);
  if (plan.action === 'exists') { process.exitCode = 1; return; }
  if (plan.action !== 'create') return;
  if (!apply) { console.log('(Dry run. Re-run with --apply to create it.)'); return; }

  const made = await mondayApi.query(
    `mutation($boardId: ID!, $title: String!, $type: ColumnType!) {
       create_column(board_id: $boardId, title: $title, column_type: $type) { id title type }
     }`,
    { boardId: String(boardId), title: COL.title, type: COL.type }
  );
  const created = made && made.create_column;
  if (!created || !created.id) throw new Error('Monday did not return the new column.');
  console.log(`Created: ${created.title} [${created.type}] → id ${created.id}`);
  cfg.columns = { ...(cfg.columns || {}), [COL.key]: created.id };
  fs.writeFileSync(CFG_PATH, `${JSON.stringify(cfg, null, 2)}\n`);
  console.log(`Saved ${CFG_PATH} — commit this id in its own commit. CONSULT_AUTO_CANCEL stays off until set.`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => { console.error(err.message); process.exit(1); });
}

module.exports = { planFor, COL };
