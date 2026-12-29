/**
 * HTML Questionnaire Service
 *
 * Handles all server-side logic for the new HTML-form questionnaire system:
 *   • Validating client access via token
 *   • Loading / saving questionnaire data as CSV files in OneDrive
 *   • Updating Monday.com Q readiness when the client submits
 *   • Building the injection script that makes each static HTML file dynamic
 *   • Assembling the final HTML sent to the browser
 */

'use strict';

const fs               = require('fs');
const path             = require('path');
const mondayApi        = require('./mondayApi');
const oneDrive         = require('./oneDriveService');
const stageGateService = require('./stageGateService');
const { generateAndSaveSubmissionPdf } = require('./questionnairePdfService');
const { loadThresholds } = require('./caseReadinessService');
const { clientMasterBoardId } = require('../../config/monday');
const { FORMS_DIR, resolveForm } = require('../../config/questionnaireFormMap');
const { stripLegacyStatutoryPairs } = require('../utils/statutoryLegacy');

// ─── Engine helper shared by BOTH injected scripts (client + review) ─────────
//
// Pass 3 of collectFields: static label-value tables (Spousal .part-table /
// .edu-level-table, and the statutory ".stat-table" of F12 / F13). Row label
// in the first <td>, inputs in later <td>s, no <label> association.
//
// Yes/No radios in such a row are ONE answer: the group is collected as ONE
// field carrying `_radioName`, keyed by the first radio (the name every
// pre-2026-09-09 file already used), and every radio of that name in the row
// is marked seen. Until this fix each radio was its own field, so the saved
// value was the option label ("yes" / "no"), never the client's choice
// (Gauri 2026-09-04, point 02). Text/select cells are unchanged.
//
// Plain string (no backticks, no ${}) interpolated into both template
// literals, so the two engines can never drift apart again.
const STATIC_TABLE_COLLECTOR_JS = `
  /* ctx: { seen, fields, makeKey(section, label, el), getSectionContext(el),
            skipTable(table) -> bool (optional), extra(row) -> object (optional) } */
  function collectStaticTableFields(ctx) {
    var staticTables = document.querySelectorAll('table');
    for (var sti = 0; sti < staticTables.length; sti++) {
      var stbl = staticTables[sti];
      if (stbl.classList && stbl.classList.contains('dynamic-table')) continue;
      if (ctx.skipTable && ctx.skipTable(stbl)) continue;
      var stHeaders = [];
      var stThs = stbl.querySelectorAll('thead th');
      for (var sthi = 0; sthi < stThs.length; sthi++) stHeaders.push((stThs[sthi].textContent || '').trim());
      var stTbody = stbl.querySelector('tbody');
      var stRows  = stTbody ? stTbody.querySelectorAll('tr') : stbl.querySelectorAll('tr');
      for (var sri = 0; sri < stRows.length; sri++) {
        var stRow = stRows[sri];
        var stCells = stRow.children;
        if (stCells.length < 2) continue;
        var firstCell = stCells[0];
        /* Skip rows where the first cell is <th> (header row in tbody-less tables) */
        if (firstCell.tagName === 'TH') continue;
        var rowLabel = (firstCell.textContent || '').trim();
        if (!rowLabel) continue;
        for (var stci = 1; stci < stCells.length; stci++) {
          var stInputs = stCells[stci].querySelectorAll('input, select, textarea');
          for (var stii = 0; stii < stInputs.length; stii++) {
            var stInput = stInputs[stii];
            if (ctx.seen.indexOf(stInput) !== -1) continue;
            ctx.seen.push(stInput);
            var stSection   = ctx.getSectionContext(stbl);
            var stColHeader = stHeaders[stci] || '';
            /* Append column header only when the row genuinely has multiple
               data columns AND the header text is meaningful. For 2-column
               tables ("Person", "Yes/No") the row label alone is clearer. */
            var stLabel = (stColHeader && stCells.length > 2)
              ? rowLabel + ' \\u2014 ' + stColHeader
              : rowLabel;
            var entry = { section: stSection, label: stLabel, key: ctx.makeKey(stSection, stLabel, stInput), el: stInput };
            if (stInput.type === 'radio' && stInput.name) {
              /* One field per radio GROUP: read/write the checked state, not the option label. */
              entry._radioName = stInput.name;
              var rowRadios = stRow.querySelectorAll('input[type="radio"][name="' + stInput.name + '"]');
              for (var rri = 0; rri < rowRadios.length; rri++) {
                if (ctx.seen.indexOf(rowRadios[rri]) === -1) ctx.seen.push(rowRadios[rri]);
              }
            }
            var ex = ctx.extra ? ctx.extra(stRow) : null;
            if (ex) { for (var ep in ex) { if (ex.hasOwnProperty(ep)) entry[ep] = ex[ep]; } }
            ctx.fields.push(entry);
          }
        }
      }
    }
  }
`;

// ─── Engine helper shared by BOTH injected scripts (client + review) ─────────
//
// Pass 4 of collectFields: statutory Yes/No questions authored as plain
// <div class="stat-q"> blocks (F1 Express Entry, F2/F3 Work Permit, F4
// Citizenship, F5 Study Permit Extension) — a .q-num, a .q-text and a bare
// <select> in .q-answer, with NO <label> and no <table>. Passes 1-3 match on
// .form-group/.field-group/.explanation-block, .dynamic-table and <table>, so
// none of them ever saw these blocks: the client's answers about criminal
// convictions, refugee claims and visa refusals were collected nowhere, hence
// never saved, never restored to the form, never shown to staff and never
// counted. (The .stat-TABLE forms F12/F13 were fixed separately in b80b5e9;
// no form carries both shapes.)
//
// Plain string (no backticks, no ${}) interpolated into both template
// literals, so the two engines can never drift apart.
const STAT_Q_COLLECTOR_JS = `
  /* ctx: { seen, fields, getSectionContext(el), slugifyFull(s),
            skipBlock(block) -> bool (optional), extra(block) -> object (optional) } */
  function collectStatQuestionFields(ctx) {
    var statBlocks = document.querySelectorAll('.stat-q');
    for (var sqi = 0; sqi < statBlocks.length; sqi++) {
      var sqBlock = statBlocks[sqi];
      if (ctx.skipBlock && ctx.skipBlock(sqBlock)) continue;
      var sqInput = sqBlock.querySelector('.q-answer select, .q-answer input, .q-answer textarea');
      if (!sqInput || ctx.seen.indexOf(sqInput) !== -1) continue;
      ctx.seen.push(sqInput);
      var sqNumEl  = sqBlock.querySelector('.q-num');
      var sqTextEl = sqBlock.querySelector('.q-text');
      var sqNum    = sqNumEl ? (sqNumEl.textContent || '').trim() : '';
      var sqText   = sqTextEl ? (sqTextEl.textContent || '').trim().replace(/\\s+/g, ' ') : '';
      var sqSection = ctx.getSectionContext(sqBlock);
      /* Keyed by the question NUMBER, never by its text: the text runs well
         past slugify's 90-character cap, where two questions would collapse
         onto ONE key and smear each other's answers. The tail is reserved
         first and the SECTION is what gets truncated — the same recipe the
         dynamic-table keys use. */
      var sqTail = '-sq-' + ctx.slugifyFull(sqNum || String(sqi + 1));
      var sqKey  = ctx.slugifyFull(sqSection).slice(0, Math.max(0, 90 - sqTail.length)) + sqTail;
      var sqEntry = { section: sqSection, label: (sqNum ? sqNum + '. ' : '') + sqText, key: sqKey, el: sqInput };
      if (ctx.extra) {
        var sqX = ctx.extra(sqBlock);
        for (var sqK in sqX) if (Object.prototype.hasOwnProperty.call(sqX, sqK)) sqEntry[sqK] = sqX[sqK];
      }
      ctx.fields.push(sqEntry);
    }
  }
`;

// Client-side twin of utils/statutoryLegacy.stripLegacyStatutoryPairs — the
// server already strips the pre-fix placeholder pairs from /data, but the
// browser's localStorage backup was written by the OLD engine and can still
// carry them; they must never restore a tick. Plain string, same reasons.
const LEGACY_STRIP_JS = `
  function stripLegacyStatutoryPairs(arr) {
    if (!Array.isArray(arr)) return arr;
    var byKey = {};
    for (var i = 0; i < arr.length; i++) { var f = arr[i]; if (f && f.key && byKey[f.key] === undefined) byKey[f.key] = f; }
    var drop = {};
    for (var k in byKey) {
      if (!byKey.hasOwnProperty(k)) continue;
      if (k.slice(-14) !== '-answer-yes-no') continue;
      var a = byKey[k], b = byKey[k + '-2'];
      if (a && b && String(a.value || '').trim().toLowerCase() === 'yes' && String(b.value || '').trim().toLowerCase() === 'no') {
        drop[k] = true; drop[k + '-2'] = true;
      }
    }
    return arr.filter(function (f) { return !(f && f.key && drop[f.key]); });
  }
`;

// ─── A refused save: this page shows the other edition (client engine) ──────
//
// The server answers 409 when a save comes from a page that shows an edition
// of the form the case is no longer on (saveFormData, _isStaleEditionSave).
// The page then stops sending, says so in plain words with a Reload button,
// and keeps what was typed on the device. Two copies are kept:
//   • the ordinary local backup (written before every save attempt) — the
//     reloaded page reads it and puts back every answer it has a box for;
//   • a second copy under its own name ("tdot_form_kept_…"), with the name of
//     the form it was typed on, that NO later page writes over — so an answer
//     typed in a box the other edition does not have is still on the device
//     after the reload, when the ordinary backup has been rewritten.
// The reloaded page (review 2026-11-30):
//   • every ordinary backup now says which form it was typed on. A backup
//     typed on the OTHER edition never replaces the server's copy on the
//     reloaded page (the "device copy wins when it holds more answers" rule
//     is for the same edition only): the server's answers go into their
//     boxes, and the backup only fills boxes the server copy has EMPTY — by
//     box and label, or by label. Before, the stale page's fuller backup
//     replaced the server copy and the next autosave blanked the answers
//     typed on the served edition. A backup with no form name (a page opened
//     before this went live) counts as "other edition" when the kept copy
//     beside it names another form;
//   • the kept copy is removed after a successful Submit, and one older than
//     30 days is removed when the page opens — the client's answers do not
//     stay in the browser for good.
// Plain string (no backticks, no ${}, no backslashes) interpolated into the
// client template literal; tests run these functions as they are.
const STALE_EDITION_JS = `
  var STALE_EDITION_TEXT = 'This form was updated — please reload the page. Your answers on this device are kept.';
  function staleEditionText(body) {
    var t = (body && typeof body.error === 'string') ? body.error.trim() : '';
    return t || STALE_EDITION_TEXT;
  }
  function keptCopyKey(caseRef, fullKey) { return 'tdot_form_kept_' + caseRef + '_' + fullKey; }
  function keepRefusedCopy(store, caseRef, fullKey, formFile, fields, now) {
    try {
      if (!store || !fields || !fields.length) return false;
      store.setItem(keptCopyKey(caseRef, fullKey), JSON.stringify({ ts: now, formFile: formFile, fields: fields }));
      return true;
    } catch (e) { return false; }
  }
  var KEPT_COPY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
  function dropKeptCopy(store, caseRef, fullKey) {
    try { if (store) store.removeItem(keptCopyKey(caseRef, fullKey)); } catch (e) {}
  }
  /* The kept copy of this box set, or null. One older than 30 days (or not
     readable) is removed and reported as none. */
  function readKeptCopy(store, caseRef, fullKey, now) {
    try {
      if (!store) return null;
      var raw = store.getItem(keptCopyKey(caseRef, fullKey));
      if (!raw) return null;
      var obj = null;
      try { obj = JSON.parse(raw); } catch (e2) { obj = null; }
      var ts = obj && typeof obj.ts === 'number' ? obj.ts : 0;
      if (!obj || !ts || now - ts > KEPT_COPY_MAX_AGE_MS) { dropKeptCopy(store, caseRef, fullKey); return null; }
      return obj;
    } catch (e) { return null; }
  }
  /* Was this ordinary backup typed on ANOTHER edition than the page shows?
     Its own form name decides; a backup without one (written by a page opened
     before 2026-11-30) is the other edition's when the kept copy beside it
     names another form. */
  function backupIsOtherEdition(backup, kept, pageFormFile) {
    if (!backup || !pageFormFile) return false;
    var own = typeof backup.formFile === 'string' ? backup.formFile : '';
    if (own) return own !== pageFormFile;
    var k = kept && typeof kept.formFile === 'string' ? kept.formFile : '';
    return !!k && k !== pageFormFile;
  }
  /* Fill the server copy from a backup typed on the other edition — only
     where the server copy has NOTHING: a box both hold (same box id AND the
     same label) that the server has empty, or an answer the server copy does
     not hold at all — neither its box id nor a filled answer with the same
     section and label. A server answer is never replaced. Returns how many
     were recovered. */
  function overlayOtherEditionBackup(serverFields, localFields) {
    function txt(v) { return v == null ? '' : String(v).trim(); }
    function lbl(v) { return txt(v).toLowerCase(); }
    function spot(f) { return 's:' + txt(f.section) + '|l:' + lbl(f.label); }
    var byKey = {}, filledSpot = {}, recovered = 0;
    for (var i = 0; i < serverFields.length; i++) {
      var sf = serverFields[i];
      if (!sf) continue;
      if (sf.key) byKey['k:' + sf.key] = sf;
      if (txt(sf.value)) filledSpot[spot(sf)] = true;
    }
    for (var j = 0; j < localFields.length; j++) {
      var lf = localFields[j];
      if (!lf || !txt(lf.value)) continue;
      var hit = lf.key ? byKey['k:' + lf.key] : null;
      if (hit) {
        if (!txt(hit.value) && lbl(hit.label) === lbl(lf.label)) { hit.value = lf.value; recovered++; }
        continue;
      }
      if (filledSpot[spot(lf)] === true) continue;
      var added = { section: lf.section, label: lf.label, key: lf.key || '', value: lf.value };
      serverFields.push(added);
      if (added.key) byKey['k:' + added.key] = added;
      recovered++;
    }
    return recovered;
  }
`;

// ─── Restore matcher shared by BOTH injected scripts (client + review) ───────
//
// Decides which saved answer each box on the page receives when a form opens.
// Until 2026-09-16 the matchers dropped EMPTY saved answers before matching,
// so a box the client had left blank looked "not found" and fell through to a
// label match that took the first answer carrying the same label — on forms
// that hold several people with identical table labels ("Given Name — Row 2")
// that was ANOTHER PERSON's answer (case 2026-CEC-EE-077: the spouse's family
// table filled with the main applicant's family). The client's next save then
// stored it, and clearing the box never helped: it refilled on every open.
//
// Rules now:
//   • a box whose own key appears exactly once in the saved file takes THAT
//     answer — even when it is empty (empty = leave the box untouched);
//   • the label match only places answers whose box no longer exists under the
//     same key (pre-2026-08-19 smeared table keys, intake pre-fill), and only
//     from saved entries NOT already claimed by their own box;
//   • label matching is positional INCLUDING empty entries, so a blank row 1
//     can no longer shift row 2's answer into row 1;
//   • label matching is by SECTION first: an answer from a section the page
//     still has can only land in that section. Answers from sections the page
//     does not have (intake pre-fill, a renamed heading) place by label alone.
// rowsFromLabels: how many rows a table had, read from saved " — Row N"
// labels in the table's section — for pre-2026-08-19 keys cut before their
// "-r{N}-" part, which table expansion could not read (review 2026-09-16).
// labelRowCount: the same for table #index of the page, but 0 when another
// table in that section carries every column of this one (the rows could
// belong to either, and a wrong guess moves answers between tables).
// Returns an array aligned with domFields: the value to set, or null.
// Plain string (no backticks, no ${}, no backslashes) interpolated into both
// template literals.
const RESTORE_MATCH_JS = `
  function planRestoreValues(domFields, savedFields, normLabel) {
    var norm = normLabel || function (x) { return String(x == null ? '' : x).trim().toLowerCase(); };
    function hasText(v) { return typeof v === 'string' ? v.trim() !== '' : (v != null && String(v).trim() !== ''); }
    function sectionOf(x) { return 's:' + String(x.section == null ? '' : x.section); }
    var saved = Array.isArray(savedFields) ? savedFields : [];
    var dom = Array.isArray(domFields) ? domFields : [];
    var keyCount = {}, byKey = {};
    for (var i = 0; i < saved.length; i++) {
      var s = saved[i];
      if (!s || !s.key) continue;
      keyCount[s.key] = (keyCount[s.key] || 0) + 1;
      byKey[s.key] = s;
    }
    var claimed = {}, domSections = {};
    for (var d = 0; d < dom.length; d++) {
      if (!dom[d]) continue;
      domSections[sectionOf(dom[d])] = true;
      var dk = dom[d].key;
      if (dk && keyCount[dk] === 1) claimed[dk] = true;
    }
    var bySpot = {}, byLabel = {};
    for (var j = 0; j < saved.length; j++) {
      var e = saved[j];
      if (!e) continue;
      if (e.key && claimed[e.key]) continue;
      var l = 'l:' + norm(e.label);
      var es = sectionOf(e);
      if (domSections[es] === true) {
        if (!bySpot[es]) bySpot[es] = {};
        if (!bySpot[es][l]) bySpot[es][l] = [];
        bySpot[es][l].push(e);
      } else {
        if (!byLabel[l]) byLabel[l] = [];
        byLabel[l].push(e);
      }
    }
    var out = [], spotOcc = {}, labelOcc = {};
    for (var k = 0; k < dom.length; k++) {
      var f = dom[k];
      if (!f) { out.push(null); continue; }
      if (f.key && claimed[f.key]) {
        var own = byKey[f.key];
        out.push(hasText(own.value) ? own.value : null);
        continue;
      }
      var fl = 'l:' + norm(f.label);
      var fsec = sectionOf(f);
      var list = null, n = 0;
      if (bySpot[fsec] && bySpot[fsec][fl]) {
        if (!spotOcc[fsec]) spotOcc[fsec] = {};
        n = spotOcc[fsec][fl] || 0;
        spotOcc[fsec][fl] = n + 1;
        list = bySpot[fsec][fl];
      } else {
        n = labelOcc[fl] || 0;
        labelOcc[fl] = n + 1;
        list = byLabel[fl] || null;
      }
      var cand = list ? list[n] : null;
      out.push(cand && hasText(cand.value) ? cand.value : null);
    }
    return out;
  }

  /* tableSlugs: the id(s) of the table being filled. A saved cell's key carries
     "-tbl-<id>" even when an older engine truncated the row/column tail off the
     end, so the key still says WHICH table a row belongs to while the label says
     which row and column. Rows named that way are accepted even if they do not
     cover every column of today's table — forms gain columns over time (the
     August 2026 Express Entry form added "NOC Code (if known)"), and demanding
     full coverage rejected every row a client had saved against the older
     column set, so their table opened EMPTY. Rows with no such key still need
     full coverage, which is what keeps one table's rows out of another's. */
  function rowsFromLabels(savedFields, section, headers, normLabel, tableSlugs) {
    var norm = normLabel || function (x) { return String(x == null ? '' : x).trim().toLowerCase(); };
    var want = {}, wantCount = 0;
    var hs = Array.isArray(headers) ? headers : [];
    for (var h = 0; h < hs.length; h++) {
      var hn = norm(hs[h]);
      if (hn && want['h:' + hn] !== true) { want['h:' + hn] = true; wantCount++; }
    }
    if (!wantCount) return 0;
    var marks = [];
    var slugList = Array.isArray(tableSlugs) ? tableSlugs : (tableSlugs ? [tableSlugs] : []);
    for (var sl = 0; sl < slugList.length; sl++) if (slugList[sl]) marks.push('-tbl-' + slugList[sl]);
    var list = Array.isArray(savedFields) ? savedFields : [];
    var rows = {}, max = 0;
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (!e || String(e.section == null ? '' : e.section) !== section) continue;
      var lbl = String(e.label == null ? '' : e.label);
      var at = lbl.lastIndexOf(' — Row ');
      if (at < 0) continue;
      var numText = lbl.slice(at + 7);
      var n = parseInt(numText, 10);
      if (!(n > 0) || n > 200 || String(n) !== numText) continue;
      var hk = 'h:' + norm(lbl.slice(0, at));
      if (want[hk] !== true) continue;
      var rk = 'r:' + n;
      if (!rows[rk]) rows[rk] = { count: 0, seen: {}, named: false };
      if (rows[rk].seen[hk] !== true) { rows[rk].seen[hk] = true; rows[rk].count++; }
      if (marks.length && rows[rk].named !== true) {
        var ekey = String(e.key == null ? '' : e.key);
        for (var mk = 0; mk < marks.length; mk++) {
          if (ekey.indexOf(marks[mk]) !== -1) { rows[rk].named = true; break; }
        }
      }
      if ((rows[rk].count === wantCount || rows[rk].named === true) && n > max) max = n;
    }
    return max;
  }

  function labelRowCount(looseRows, tables, index, normLabel) {
    var norm = normLabel || function (x) { return String(x == null ? '' : x).trim().toLowerCase(); };
    var me = tables && tables[index];
    if (!me) return 0;
    var mine = {}, mineCount = 0;
    var mh = Array.isArray(me.headers) ? me.headers : [];
    for (var h = 0; h < mh.length; h++) {
      var hn = norm(mh[h]);
      if (hn && mine['h:' + hn] !== true) { mine['h:' + hn] = true; mineCount++; }
    }
    if (!mineCount) return 0;
    for (var t = 0; t < tables.length; t++) {
      var other = tables[t];
      if (t === index || !other || other.section !== me.section) continue;
      var covered = 0, seen = {};
      var oh = Array.isArray(other.headers) ? other.headers : [];
      for (var k = 0; k < oh.length; k++) {
        var on = norm(oh[k]);
        if (mine['h:' + on] === true && seen['h:' + on] !== true) { seen['h:' + on] = true; covered++; }
      }
      if (covered === mineCount) return 0;
    }
    return rowsFromLabels(looseRows, me.section, mh, norm, me.slugs);
  }

  function tableHeadersOf(table) {
    var out = [];
    var ths = table.querySelectorAll('thead th');
    for (var i = 0; i < ths.length; i++) {
      var h = (ths[i].textContent || '').trim();
      if (h && h.toLowerCase() !== 'remove') out.push(h);
    }
    return out;
  }
`;

/**
 * Embed a JS value inside an emitted <script> block. Plain JSON.stringify is
 * NOT safe there: a "</script>" inside any string (a member label, a client's
 * ANSWER on the review page) terminates the HTML script element mid-string —
 * breaking the page at best, stored XSS at worst. Escaping "<" closes that
 * hole; U+2028/U+2029 are legal in JSON but were line terminators in older
 * JS parsers, so they get escaped too.
 */
/**
 * Full-width layout for the questionnaire pages (consultant feedback
 * 2026-08-28: "we need to scroll too much"). Every authored form wraps its
 * content in `.container { max-width: 960px; … padding: 0 16px }` on a
 * `body { padding: 16px }` — that 960px cap is what forces the wide tables
 * into horizontal scrolling. Injected at SERVE time by both the client and
 * the review engines, so every form — including era-pinned legacy files —
 * gets it without touching the 21 authored HTML files. The print/PDF page is
 * a separate builder and is deliberately NOT changed.
 */
const FULL_WIDTH_CSS = `
.container { max-width: none !important; width: auto !important; margin: 0 !important; padding: 0 10px 60px !important; }
body { padding: 6px 4px !important; }
`;

/**
 * Wrapping table cells (consultant feedback 2026-08-28): a long answer in a
 * table cell used to sit in a single-line <input> that scrolls INSIDE the box,
 * hiding most of the value. At runtime both engines swap every text <input>
 * inside a table cell for an auto-growing <textarea>, so the cell's text
 * wraps and the whole entry is visible. The TABLE itself may still scroll
 * sideways (accepted); the FIELDS never do. Keys are header/position-based,
 * so the tag swap leaves every stored key untouched; both collectors were
 * widened to 'input, select, textarea' so converted cells are still saved.
 * Pure strings (no backslashes) — safe inside the engines' template literals.
 */
const WRAP_CELLS_CSS = [
  'textarea.tdot-wrap-cell { display:block; width:100%; min-width:0; box-sizing:border-box; resize:none; overflow:hidden;',
  '  white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word; line-height:1.35; font:inherit; font-size:0.85rem;',
  '  padding:6px 8px; border:1px solid #cfcfcf; border-radius:3px; min-height:30px; }',
  'textarea.tdot-wrap-cell:focus { outline:none; border-color:#d97706; }',
].join('\n');

const WRAP_CELLS_JS = [
  '  /* ── Wrapping table cells: text <input> in a <td> → auto-growing <textarea> ── */',
  '  function convertTableCellInputs(root) {',
  '    var inputs = (root || document).querySelectorAll("table td > input");',
  '    var replaced = 0;',
  '    for (var i = 0; i < inputs.length; i++) {',
  '      var inp = inputs[i];',
  '      if ((inp.getAttribute("type") || "text").toLowerCase() !== "text") continue;',
  '      if (inp.classList.contains("tdot-no-wrap")) continue;',
  '      var ta = document.createElement("textarea");',
  '      for (var a = 0; a < inp.attributes.length; a++) {',
  '        var at = inp.attributes[a];',
  '        if (at.name === "type" || at.name === "value") continue;',
  '        ta.setAttribute(at.name, at.value);',
  '      }',
  '      ta.value = inp.value;',
  '      ta.rows = 1;',
  '      ta.className = (inp.className ? inp.className + " " : "") + "tdot-wrap-cell";',
  '      inp.parentNode.replaceChild(ta, inp);',
  '      autosizeCell(ta);',
  '      replaced++;',
  '    }',
  '    /* The engine caches its field list; a box this replaced is detached from',
  '       the page, and a detached box belongs to nobody (it would fall back to',
  '       the principal on a multi-member page). Refresh the list (client engine',
  '       only — the review page has no cache). */',
  '    if (replaced && typeof invalidateCache === "function") invalidateCache();',
  '  }',
  '  function autosizeCell(el) {',
  '    if (!el || !el.classList || !el.classList.contains("tdot-wrap-cell")) return;',
  '    el.style.height = "auto";',
  '    var h = el.scrollHeight;',
  '    if (h > 0) el.style.height = h + "px";',
  '  }',
  '  function autosizeAllCells(root) {',
  '    var els = (root || document).querySelectorAll("textarea.tdot-wrap-cell");',
  '    for (var i = 0; i < els.length; i++) autosizeCell(els[i]);',
  '  }',
  '  function watchTableCells() {',
  '    document.addEventListener("input", function (e) { autosizeCell(e.target); });',
  '    document.addEventListener("change", function () { setTimeout(function () { autosizeAllCells(); }, 0); });',
  '    /* A hidden textarea measures 0 — most forms open as collapsed accordions,',
  '       so size cells again whenever a section/tab is revealed: any click',
  '       (accordion headers, tabs, buttons) re-runs autosize after the toggle. */',
  '    document.addEventListener("click", function () { setTimeout(function () { autosizeAllCells(); }, 50); });',
  '    if (window.IntersectionObserver) {',
  '      var io = new IntersectionObserver(function (entries) {',
  '        for (var i = 0; i < entries.length; i++) if (entries[i].isIntersecting) autosizeCell(entries[i].target);',
  '      });',
  '      var watch = function () { document.querySelectorAll("textarea.tdot-wrap-cell:not([data-tdot-io])").forEach(function (t) { t.setAttribute("data-tdot-io", "1"); io.observe(t); }); };',
  '      watch();',
  '      document.addEventListener("click", function () { setTimeout(watch, 60); });',
  '    }',
  '    if (!window.MutationObserver) return;',
  '    var pending = false;',
  '    var mo = new MutationObserver(function () {',
  '      if (pending) return;',
  '      pending = true;',
  '      setTimeout(function () { pending = false; convertTableCellInputs(document); }, 0);',
  '    });',
  '    mo.observe(document.body, { childList: true, subtree: true });',
  '  }',
].join('\n');

function jsEmbed(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
const prefillMap       = require('../../config/questionnairePrefillMap');
const { LOGO_URL } = require('../branding');  // self-hosted logo on the CURRENT public domain

// ─── Column IDs — Client Master Board ────────────────────────────────────────

const BASE_URL = process.env.RENDER_URL || 'https://tdot-automations.onrender.com';

// Help-text shown beneath the form title on nav tabs and overview buttons (two-form cases only)
const PRIMARY_FORM_HELP_TEXT    = 'If you have not received the invitation to apply.';
const ADDITIONAL_FORM_HELP_TEXT = 'If you have received your invitation to apply.';

// ── Submission gate ─────────────────────────────────────────────────────────
// Clients can save progress at any percentage (no gate on save). Submission
// requires this minimum aggregate completion across ALL family members on the
// case. Set to 80 — high enough that the submitted package is workable for
// the case officer, low enough that clients aren't blocked on a handful of
// optional/conditional fields they legitimately can't fill.
//
// NOTE: keep this constant in sync between the server (this module) and the
// client (injected into the questionnaire script) — the latter pulls the
// value at template-build time via JSON.stringify below. Defense in depth:
// the server-side /submit and /submit-all routes also enforce the gate so a
// crafted request can't bypass the client check.
const SUBMIT_THRESHOLD_PCT = 80;

const CM = {
  caseRef:           'text_mm142s49',
  caseType:          'dropdown_mm0xd1qn',
  caseSubType:       'dropdown_mm0x4t91',
  accessToken:       'text_mm0x6haq',
  qReadiness:        'numeric_mm0x9dea',
  qCompletionStatus: 'color_mm0x9s08',   // labels: Done / Working on it
  // Extra columns read during stage-gate check (not written)
  caseStage:         'color_mm0x8faa',
  docReadiness:      'numeric_mm0x5g9x',
  blockingDocCount:  'numeric_mm0xje6p', // written by daily readiness scan
  automationLock:    'color_mm0x3x1x',
};

const QUESTIONNAIRE_SUBFOLDER = 'Questionnaire';

// ─── RFC 4180 CSV helpers ─────────────────────────────────────────────────────

// ─── JSON data helpers ────────────────────────────────────────────────────────
// Storing form data as JSON (same approach as officer flags) — simpler,
// more reliable, and easier to debug than CSV.

function toJson(fields, completionPct, formFile, setAside) {
  return JSON.stringify({ fields, completionPct: completionPct || 0, savedAt: new Date().toISOString(),
    // Which HTML form these answers were collected on — the anchor for form
    // versioning (Aug-2026 refresh): a case whose data carries (or predates)
    // the legacy file keeps being served that file, so mid-questionnaire
    // clients never see their form change underneath them.
    ...(formFile ? { formFile } : {}),
    // Answers this file held that a later save had no box for (computeSetAside).
    // Never restored into the form, never counted, never printed — kept so a
    // client's answer can not silently vanish.
    ...(Array.isArray(setAside) && setAside.length ? { setAside } : {}) }, null, 2);
}

// ─── Answers a save would silently drop are KEPT ASIDE (2026-09-16) ─────────
//
// A save rewrites the whole file from the boxes on the page. When the page has
// no box for an answer the file holds — the April form served over August
// answers (case 2026-CEC-EE-077, 2026-09-14: addresses, NOC codes, parents'
// names at birth erased), a table row the client removed, a sub-section
// hidden for a member type, a form edit — that answer used to vanish from the
// file. It now moves to `setAside` in the same file.
//
//   • only answers whose box is ABSENT from the save move aside; a box that is
//     present but empty is the client's own edit and is respected;
//   • intake pre-fill (source "prefill" — ours, rebuilt from the intake
//     archives) and the pre-2026-09-09 statutory placeholder pairs (never real
//     answers) are not kept;
//   • an entry leaves the list only when the same answer is back, word for
//     word, in its own box; the same answer dropped again is not duplicated;
//   • bounded (SET_ASIDE_CAP, oldest first) — OneDrive version history stays
//     the backstop.
const SET_ASIDE_CAP = 2000;
const _asideText = (v) => (v == null ? '' : String(v)).trim();
// Section + question label with any " — Row N" suffix removed: the same answer
// still on the page in the same table column (a row moved up when the client
// removed one above it) is not lost.
// The suffix is looked for only where its spaces BEGIN ("(?<!\s)": no space
// before them). Without that the pattern tried every space of a run as a start
// and the time grew with the SQUARE of the run: a label of 80,000 spaces and a
// dash — whatever a save request sent — held the whole app for 10 seconds, a
// 1 MB one for about 25 minutes, and again on every later save of that form
// (measured 2026-12-29). What is removed is the same for every label: the
// leftmost match always began at the first space of its run.
const _asideSpot = (f) => `${(f && f.section) || ''}\u0001${String((f && f.label) || '').replace(/(?<!\s)\s+\u2014\s+Row\s+\d+$/i, '').trim().toLowerCase()}`;
const _asideId   = (f) => ((f && f.key) ? `k:${f.key}` : `l:${(f && f.section) || ''}\u0001${(f && f.label) || ''}`);
/* What makes a kept-aside answer THAT answer. The key alone is not enough: an
   older engine truncated table keys at 90 characters, so every cell of a long
   table can share ONE key — identifying by key + value then collapsed dozens of
   real answers into one entry per distinct text and dropped the rest. The cell's
   own name distinguishes them. For a file with sound keys this changes nothing:
   the section and label are already implied by the key, and an entry carried
   twice still matches itself. */
const _asideSig  = (f) => `${_asideId(f)}\u0002${(f && f.section) || ''}\u0001${(f && f.label) || ''}\u0002${_asideText(f && f.value)}`;
/* The same spot without the top-level heading — but never a dependent's
   heading. When the questionnaire list gains a second member the page drops the
   principal's own top heading ("Main Applicant › …") from every section and
   key; his answers are still on the page, in the same boxes, and must not be
   kept aside as if they were gone. A dependent section embedded in his form
   ("Dependent Spouse / Common-Law Partner › …") is NOT his box. */
const _DEP_TOP = /^(dependent|accompanying)\b/i;
const _asideSpotSansTop = (f) => {
  const s = String((f && f.section) || '');
  const i = s.indexOf(' › ');
  if (i < 0 || _DEP_TOP.test(s.slice(0, i).trim())) return null;
  return _asideSpot({ section: s.slice(i + 3), label: f && f.label });
};
const _onPageSansTop = (onPage, f) => { const alt = _asideSpotSansTop(f); return !!alt && onPage.has(`${alt}\u0002${_asideText(f && f.value)}`); };
/* …and the other way round: the page now shows the top heading an older save
   dropped (a member of a whole-form questionnaire — Super Visa, Study Permit,
   PR Card, Visitor Record — saved before 2026-10-24 under "Personal Details"
   alone; the same box now reads "Section 1 – Profile Details › Personal
   Details"). onPageSansTop holds every page answer at its heading-less spot. */
const _onPageWithTop = (onPageSansTop, f) => onPageSansTop.has(`${_asideSpot(f)}\u0002${_asideText(f && f.value)}`);

function computeSetAside({ previousFields, previousSetAside, incomingFields, fromFormFile, now }) {
  const at = now || new Date().toISOString();
  const incoming = new Map();
  const onPage = new Set();                          // spot + value of every answer on the page
  const onPageSansTop = new Set();                   // the same, minus the top heading
  for (const f of (Array.isArray(incomingFields) ? incomingFields : [])) {
    if (!f) continue;
    incoming.set(_asideId(f), _asideText(f.value));
    if (_asideText(f.value)) {
      onPage.add(`${_asideSpot(f)}\u0002${_asideText(f.value)}`);
      const alt = _asideSpotSansTop(f);
      if (alt) onPageSansTop.add(`${alt}\u0002${_asideText(f.value)}`);
    }
  }
  const kept = [];
  const seen = new Set();
  for (const e of (Array.isArray(previousSetAside) ? previousSetAside : [])) {
    if (!e || typeof e !== 'object' || !_asideText(e.value)) continue;
    const id = _asideId(e);
    if (incoming.has(id) && incoming.get(id) === _asideText(e.value)) continue;   // the answer is back in its box
    if (onPage.has(`${_asideSpot(e)}\u0002${_asideText(e.value)}`)) continue;   // …or back in the same column
    if (_onPageSansTop(onPage, e)) continue;          // …or back after a single→multi flip dropped the principal's heading
    if (_onPageWithTop(onPageSansTop, e)) continue;   // …or back with the heading a whole-form page restored
    const sig = _asideSig(e);
    if (seen.has(sig)) continue;                     // carried twice (e.g. a restore merged two lists)
    seen.add(sig);
    kept.push(e);
  }
  let added = 0;
  for (const f of stripLegacyStatutoryPairs(Array.isArray(previousFields) ? previousFields : []).fields) {
    if (!f || typeof f !== 'object' || f.source === 'prefill') continue;
    if (!_asideText(f.value)) continue;
    const id = _asideId(f);
    if (incoming.has(id)) continue;                  // its box is on the page — kept, edited or cleared by the client
    if (onPage.has(`${_asideSpot(f)}\u0002${_asideText(f.value)}`)) continue;   // still on the page, in the same column
    if (_onPageSansTop(onPage, f)) continue;          // still on the page — a single→multi flip only dropped the principal's heading
    if (_onPageWithTop(onPageSansTop, f)) continue;   // still on the page — a whole-form page only restored the heading
    const sig = _asideSig(f);
    if (seen.has(sig)) continue;
    seen.add(sig);
    kept.push({ section: f.section || '', label: f.label || '', key: f.key || '', value: f.value, setAsideAt: at,
      ...(fromFormFile ? { fromFormFile } : {}) });
    added++;
  }
  let setAside = kept;
  if (setAside.length > SET_ASIDE_CAP) {
    console.warn(`[HtmlQ] kept-aside list over ${SET_ASIDE_CAP} entries — dropping the ${setAside.length - SET_ASIDE_CAP} oldest (version history still holds them)`);
    setAside = setAside.slice(setAside.length - SET_ASIDE_CAP);
  }
  return { setAside, added };
}

/**
 * Apply surgical field-level patches to a saved questionnaire fields array —
 * the repair path for the 2026-08 table-key smear class, where colliding keys
 * overwrote a handful of values while the rest of the file stayed good (a
 * wholesale version restore would throw away everything typed since).
 *
 * Each patch targets ONE field by exact (section, label) — keys are exactly
 * what is ambiguous in a smeared file, so they cannot address fields. A patch
 * whose (section, label) matches zero or multiple fields is REFUSED (returned
 * in `errors`) rather than guessed. Pure: returns new state, mutates nothing.
 *
 * @param {Array}  fields   [{ section, label, key, value }]
 * @param {Array}  patches  [{ section, label, value, expect? }] — when `expect`
 *   is given the patch only applies if the field's CURRENT value equals it
 *   (guards against racing a client save between dry-run and execute).
 * @returns {{ fields: Array, applied: Array, errors: Array }}
 */
function applyFieldPatches(fields, patches) {
  const out = fields.map((f) => ({ ...f }));
  const applied = [];
  const errors = [];
  for (const p of patches || []) {
    const sec = String(p.section || '').trim();
    const lbl = String(p.label || '').trim();
    let hits = out.filter((f) => String(f.section || '').trim() === sec && String(f.label || '').trim() === lbl);
    // Some form eras hold several tables in ONE section, so (section, label)
    // alone can be ambiguous ("Family Name — Row 1" in both the parents and
    // siblings tables). An optional `key` narrows to the stored field key.
    if (hits.length > 1 && p.key !== undefined) {
      hits = hits.filter((f) => String(f.key || '') === String(p.key));
    }
    if (hits.length === 0 && p.addIfMissing === true) {
      // A displaced/lost row: the cell no longer exists in the file at all.
      // Append it (explicit opt-in only) — the client engine restores by
      // label, so an appended field with the right label prefills correctly,
      // and the next client save re-keys the whole file anyway.
      const added = { section: sec, label: lbl, key: String(p.key || `repair__${lbl.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`), value: p.value == null ? '' : String(p.value) };
      out.push(added);
      applied.push({ section: sec, label: lbl, from: '<absent>', to: added.value, added: true });
      continue;
    }
    if (hits.length !== 1) {
      errors.push({ section: sec, label: lbl, reason: hits.length === 0 ? 'no field matches' : `${hits.length} fields match (ambiguous)` });
      continue;
    }
    const target = hits[0];
    if (p.expect !== undefined && String(target.value || '') !== String(p.expect)) {
      errors.push({ section: sec, label: lbl, reason: `current value ${JSON.stringify(String(target.value || '').slice(0, 60))} does not match expected` });
      continue;
    }
    applied.push({ section: sec, label: lbl, from: target.value || '', to: p.value == null ? '' : String(p.value) });
    target.value = p.value == null ? '' : String(p.value);
  }
  return { fields: out, applied, errors };
}

function parseJson(text) {
  try {
    const obj = JSON.parse(text);
    if (Array.isArray(obj)) return obj;           // legacy plain array
    if (Array.isArray(obj.fields)) return obj.fields;
    return [];
  } catch {
    return [];
  }
}

/**
 * Saved fields + the recorded form file (versioning anchor).
 *
 * TRANSIENT ERRORS THROW. Guessing here is what makes a Graph 429 catastrophic:
 * an "empty" answer on a blip resolves the era to CURRENT, serves the new form
 *   to a mid-April client, and their next autosave wholesale-replaces the saved
 * answers with the new form's field set — unrecoverable. A failed page load
 * ("please try again") is infinitely cheaper than that. The thrown message
 * deliberately avoids the words token/missing/not found so upstream error
 * classifiers treat it as a retryable backend failure, never an access denial.
 */
/** One retry after a short pause: a single Graph blip (429/5xx/socket) must not
 *  fail a page load when the very next read would have succeeded. A second
 *  failure still propagates — the fail-loud contract above is unchanged. */
async function readQFileWithRetry(args) {
  try {
    return await oneDrive.readFile(args);
  } catch (_) {
    await new Promise((r) => setTimeout(r, 350));
    return oneDrive.readFile(args);
  }
}

async function loadFormMeta({ clientName, caseRef, formKey }) {
  let buf;
  try {
    buf = await readQFileWithRetry({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: dataFilename(caseRef, formKey) });
  } catch (err) {
    const e = new Error(`questionnaire storage temporarily unavailable (${err.message})`);
    e.transient = true;
    throw e;
  }
  if (buf) {
    let obj; try { obj = JSON.parse(buf.toString('utf8')); } catch (_) { obj = null; }
    if (Array.isArray(obj)) return { fields: obj, formFile: '', setAside: [] };
    // setAside: the answers a later save had no box for (computeSetAside) —
    // the edition resolver reads where they came from; nobody else uses it.
    if (obj) return { fields: Array.isArray(obj.fields) ? obj.fields : [], formFile: String(obj.formFile || ''),
      setAside: Array.isArray(obj.setAside) ? obj.setAside : [] };
    // Not readable as JSON: nobody can say what this file holds. `unreadable`
    // tells the edition resolver's zero-answer rule so (it then never applies).
    return { fields: [], formFile: '', setAside: [], unreadable: true };
  }
  // Legacy CSV era — real pre-refresh answers with no JSON wrapper.
  try {
    const csvBuf = await readQFileWithRetry({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: csvFilename(caseRef, formKey) });
    if (csvBuf) return { fields: parseCsvLegacy(csvBuf.toString('utf8')), formFile: '' };
  } catch (err) {
    const e = new Error(`questionnaire storage temporarily unavailable (${err.message})`);
    e.transient = true;
    throw e;
  }
  return { fields: [], formFile: '', missing: true };
}

// ─── Legacy CSV fallback (read-only — for any existing .csv files) ────────────

function parseCsvLegacy(text) {
  const lines = text.split(/\r?\n/);
  const result = [];
  for (let i = 1; i < lines.length; i++) {       // skip header row
    const line = lines[i].trim();
    if (!line) continue;
    // Simple split on comma — values were always quoted so strip outer quotes
    const parts = line.match(/("(?:[^"]|"")*"|[^,]*),?/g) || [];
    const unquote = s => s.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"');
    const [section, label, key, value] = parts.map(unquote);
    if (key) result.push({ section: section || '', label: label || '', key, value: value || '' });
  }
  return result;
}

// ─── Monday.com helpers ───────────────────────────────────────────────────────

/**
 * Look up a Client Master item by case reference number.
 * Returns { itemId, clientName, caseType, caseSubType, accessToken, sharedCaseRef } or null.
 *
 * Two rows can carry the same case number (2026-HC-001, 12-24: a cancelled case
 * was given a number already in use, before the reuse fix). Up to 10 rows are
 * read and sorted oldest first, and the OLDEST row — the first holder of the
 * number — is always the one used, whatever order Monday sends:
 *  - a client link (opts.token) opens only that row. A link of a later row is
 *    refused on purpose: the portal's document and questionnaire reads still go
 *    by case number alone, so letting it in would show it the first holder's
 *    documents. That client's case needs its own number first;
 *  - staff get the same row, and `sharedCaseRef` says how many rows share the
 *    number, so the staff case page can warn instead of hiding it.
 */
const SHARED_CASE_REF_READ = 10;
async function lookupCase(caseRef, opts = {}) {
  const data = await mondayApi.query(
    `query($boardId: ID!, $colId: String!, $val: String!) {
       items_page_by_column_values(
         limit: ${SHARED_CASE_REF_READ}, board_id: $boardId,
         columns: [{ column_id: $colId, column_values: [$val] }]
       ) {
         items {
           id
           name
           column_values(ids: [
             "${CM.caseRef}", "${CM.caseType}", "${CM.caseSubType}",
             "${CM.accessToken}"
           ]) { id text }
         }
       }
     }`,
    { boardId: String(clientMasterBoardId), colId: CM.caseRef, val: caseRef }
  );

  const all = data?.items_page_by_column_values?.items || [];
  if (!all.length) return null;
  const colOf = (item, id) => (item.column_values || []).find(c => c.id === id)?.text?.trim() || '';
  // Only rows whose number is exactly this one; oldest (lowest id) first.
  const want = String(caseRef == null ? '' : caseRef).trim();
  const exact = all.filter(it => colOf(it, CM.caseRef) === want);
  const rows = (exact.length ? exact : all).slice().sort((a, b) => {
    const x = Number(a.id), y = Number(b.id);
    return (Number.isFinite(x) && Number.isFinite(y)) ? x - y : String(a.id).localeCompare(String(b.id));
  });
  const token = opts && opts.token ? String(opts.token) : '';
  const item = rows[0];
  if (rows.length > 1) {
    const later = token && rows.slice(1).some(it => colOf(it, CM.accessToken) === token);
    console.warn(`[HtmlQ] case number ${want} is on ${rows.length} Client Master rows (${rows.map(r => r.id).join(', ')}) — using the oldest, ${item.id}${later ? '; a later row\'s client link was refused' : ''}`);
  }

  return {
    itemId:      item.id,
    /* Use the item's display name (same source as the document-upload service)
     * so that questionnaire CSVs land in the same OneDrive folder as documents. */
    clientName:  (item.name || '').trim() || 'Unknown Client',
    caseType:    colOf(item, CM.caseType),
    caseSubType: colOf(item, CM.caseSubType) || null,
    accessToken: colOf(item, CM.accessToken),
    // how many Client Master rows carry this number (1 = only this case)
    sharedCaseRef: rows.length,
  };
}

// ─── Access validation ────────────────────────────────────────────────────────

/**
 * Validate that caseRef exists and the provided token matches the stored token.
 *
 * @returns {{ itemId, clientName, caseType, caseSubType, formFiles }}
 * @throws  Error with a user-safe message on invalid access
 */
/**
 * Form versioning (Aug-2026 refresh): a case is pinned to ONE era of its form
 * set, anchored on the primary form's saved data. Recorded formFile wins;
 * unrecorded-but-started data means the case began on the pre-refresh form;
 * untouched cases get the current files. Non-versioned forms pass through.
 */
// ─── The edition tables — ONE reading point (2026-11-30) ────────────────────
// Every edition decision in this file reads the form map's tables through
// _editionTables(). In production that is the config module itself, nothing
// else. A test of a rule that only bites once a form has two editions swaps in
// a two-edition copy for the length of that test — the real tables are never
// edited. The swap refuses to work outside the node test runner.
let _editionTablesOverride = null;
function _editionTables() {
  return _editionTablesOverride || require('../../config/questionnaireFormMap');
}
function _setEditionTablesForTest(tables) {
  if (!process.env.NODE_TEST_CONTEXT) throw new Error('the edition tables can only be replaced inside the test runner');
  _editionTablesOverride = tables || null;
  _eraCache.clear();
  _eraInFlight.clear();
}

async function versionFormFilesForCase({ clientName, caseRef, formFiles }) {
  if (!formFiles) return formFiles;
  let LEGACY;
  try { ({ LEGACY_FORM_FILES: LEGACY } = _editionTables()); } catch (_) { return formFiles; }
  const versionedCurrent = [formFiles.primary, formFiles.additional].filter((f) => f && LEGACY[f]);
  if (!versionedCurrent.length) return formFiles;

  // Era resolution is a few OneDrive reads; page loads fire many validateAccess
  // calls (page + /data + /flags + /members + per-member saves). A short cache
  // keeps that to one resolution per case per minute — the era only moves via
  // our own saves, which record it explicitly (and clear this cache when the
  // record is new or changes — clearEraCache).
  // The key names the form files being asked about (2026-11-30): the cached
  // answer is a whole form set, so an answer worked out for one set of forms
  // must never be handed to a question about another — a case whose type or
  // sub-type was just corrected is asked about different files.
  const cacheKey = _eraCacheKey(clientName, caseRef, formFiles);
  const hit = _eraCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 60_000) return hit.result;

  // A page load fires the page GET plus /data and /flags concurrently, each
  // hitting a cold cache — collapse them into ONE resolution per case (and
  // per form set: the same key as the cache).
  const inflight = _eraInFlight.get(cacheKey);
  if (inflight) return inflight.promise;
  // `stale` is set by clearEraCache when a save changes the record while this
  // resolution is still reading: its answer is then returned to the callers
  // already waiting for it, but never stored.
  const flight = { caseRef: String(caseRef), stale: false, promise: null };
  flight.promise = _resolveEra({ clientName, caseRef, formFiles, LEGACY, cacheKey, flight });
  _eraInFlight.set(cacheKey, flight);
  try {
    return await flight.promise;
  } finally {
    if (_eraInFlight.get(cacheKey) === flight) _eraInFlight.delete(cacheKey);
  }
}

/** Cache key of one era resolution: the case AND the form files asked about. */
function _eraCacheKey(clientName, caseRef, formFiles) {
  return [clientName, caseRef, (formFiles && formFiles.primary) || '', (formFiles && formFiles.additional) || ''].join('::');
}

/**
 * Forget every cached era answer of one case (all form sets), and stop any
 * resolution of that case still in flight from storing its answer. Called when
 * a questionnaire file of the case is written NEW or with a CHANGED form
 * record, and after an admin restore — the two moments the era can move. The
 * next question about the case reads storage again.
 * @returns {number} cached answers removed
 */
function clearEraCache(caseRef) {
  const ref = String(caseRef == null ? '' : caseRef);
  if (!ref) return 0;
  let removed = 0;
  for (const [key, entry] of _eraCache) {
    if (entry && entry.caseRef === ref) { _eraCache.delete(key); removed++; }
  }
  for (const [key, flight] of _eraInFlight) {
    if (flight && flight.caseRef === ref) { flight.stale = true; _eraInFlight.delete(key); }
  }
  return removed;
}

/**
 * Which edition of a refreshed form a saved file was typed on, judged by its
 * own labels (config FORM_EDITION_MARKERS — labels that exist on one edition
 * and appear nowhere in the other). 'current' only when August markers are
 * present and no April marker is; 'legacy' for the reverse; else 'unknown'.
 * Table cells are matched without their " — Row N" suffix.
 */
function _editionLabel(label) {
  return String(label == null ? '' : label)
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/ \u2014 Row \d+$/i, '')
    .toLowerCase();
}
function editionFromLabels(fields, currentFile) {
  let MARKERS;
  try { ({ FORM_EDITION_MARKERS: MARKERS } = _editionTables()); } catch (_) { return 'unknown'; }
  const m = MARKERS && MARKERS[currentFile];
  if (!m) return 'unknown';
  const cur = new Set((m.current || []).map(_editionLabel));
  const leg = new Set((m.legacy || []).map(_editionLabel));
  let hasCur = false, hasLeg = false;
  for (const f of (Array.isArray(fields) ? fields : [])) {
    const l = _editionLabel(f && f.label);
    if (cur.has(l)) hasCur = true;
    if (leg.has(l)) hasLeg = true;
  }
  if (hasCur && !hasLeg) return 'current';
  if (hasLeg && !hasCur) return 'legacy';
  return 'unknown';
}

async function _resolveEra({ clientName, caseRef, formFiles, LEGACY, cacheKey, flight }) {
  const versionedCurrent = [formFiles.primary, formFiles.additional].filter((f) => f && LEGACY[f]);
  const legacyOf = (f) => LEGACY[f];
  const currentSet = new Set(versionedCurrent);
  const legacySet  = new Set(versionedCurrent.map(legacyOf));
  const mapToLegacy = () => ({ ...formFiles,
    primary:    legacyOf(formFiles.primary)    || formFiles.primary,
    additional: formFiles.additional ? (legacyOf(formFiles.additional) || formFiles.additional) : formFiles.additional });
  // The extra rules of config EDITION_RULES_FORMS (the Workforce Priority
  // forms) apply only when EVERY refreshed form of this form set is in that
  // list. Forms 1 and 2 are not: for them `rulesSet` is false and every line
  // below that tests it does nothing.
  const rulesSet = _isEditionRulesSet(versionedCurrent);

  // Scan EVERY slot real answers can live in — anchoring on one slot misses
  // legacy cases whose only answers sit on a spouse/child form (multi-member
  // autosave skips empty members) or under the old 'additional' key.
  // The member enumeration is STRICT here (unlike loadMembers, which swallows
  // errors): a transient failure that silently read as "no members" would
  // decide the era on the base slots alone — and a legacy case whose only
  // answers live on a spouse/child form would be served the Aug form, the
  // exact destruction this resolver exists to prevent.
  // For a rules form EVERY listed member is read (`allMembers`), not only the
  // first five: see _scanCaseSlots.
  const scan = await _scanCaseSlots({ clientName, caseRef, allMembers: rulesSet });   // throws err.transient when the members list cannot be read
  const { slots, listOnly, membersListUnclear, anySubmitted } = scan;
  let firstFailure = scan.listFailure;   // a failed folder listing is a failed read like any other
  let listing = scan.listing;            // every answer file of the case, once the folder has been listed

  // ANY legacy signal pins the case to the legacy era: an explicit legacy
  // record, OR unrecorded client answers (which can only predate the refresh —
  // every post-refresh save records its era). When signals conflict, serving
  // the April form can only under-show a few relabeled fields; serving the Aug
  // form can DESTROY April answers on the next wholesale save. Asymmetric
  // harm → asymmetric rule.
  // All slots read in PARALLEL — a cold resolution costs one Graph round-trip,
  // not one per slot. allSettled applies the asymmetric-harm rule to failures
  // too: a legacy signal in ANY readable slot pins legacy immediately (a
  // failed slot can never un-pin it), while a failure with NO legacy signal
  // found still THROWS — the unread slot might hold the only April answers,
  // and guessing "current" is the one unrecoverable outcome.
  // Evidence is gathered per refreshed form file across ALL its slots, then
  // decided (review 2026-09-16): a family member's form can hide the very
  // sections that carry the edition markers (a Dependent Child on F2 keeps no
  // education/employment table), so a slot whose labels say nothing must not
  // pin April when another slot's CLIENT answers prove August.
  //   legacy  — an explicit April record, or unrecorded client answers whose
  //             labels say April (or a slot with no form of its own);
  //   proof   — client answers under an August record, or unrecorded client
  //             answers whose labels say August;
  //   unknown — unrecorded client answers whose labels say nothing.
  // April when legacy, or unknown without proof. Asymmetric harm still holds:
  // any legacy evidence wins, and a failed read with no April verdict throws.
  const evidence = new Map();
  const evidenceFor = (file) => {
    if (!evidence.has(file)) evidence.set(file, { legacy: false, proof: false, unknown: false });
    return evidence.get(file);
  };
  // What the pre-fill rule (below, rules forms only) needs to know about the
  // files read here. Gathered for every form; used only when `rulesSet`.
  //   anySoft          — a file that records this form's OLDER name and holds
  //                      nothing the client typed (pre-fill only);
  //   asideOutsideProof — something is kept aside in a file that does not
  //                      itself prove the current edition.
  let anyClientAnswers = false, anyUnreadable = false, anySoft = false, asideOutsideProof = false;
  const settled = await Promise.allSettled(slots.map((slot) => loadFormMeta({ clientName, caseRef, formKey: slot })));
  for (let i = 0; i < settled.length; i++) {
    const s = settled[i];
    // The form this slot is saved against. A slot that belongs to a form with
    // NO April/August editions — the Express Entry profile form (F6) that the
    // PNP / Federal PR / CEC-profile case types fill alongside F1 — says
    // nothing about F1's era: until 2026-09-16 its answers pinned F1 to April,
    // so F1 answers typed on the August form were wiped by the next save.
    const slotFile = formFileForKey(formFiles, slots[i]);
    if (slotFile && !LEGACY[slotFile]) continue;
    if (s.status === 'rejected') { if (!firstFailure) firstFailure = s.reason; continue; }
    const meta = s.value;
    const ev = evidenceFor(slotFile || '');
    const answered = _hasClientAnswers(meta.fields);
    const hasAside = Array.isArray(meta.setAside) && meta.setAside.length > 0;
    // A file found ONLY by the folder listing (no members list names it) may
    // add an older-edition sign, never proof of the current edition.
    const mayProve = !listOnly.has(slots[i]);
    // A case MOVED here from another form (rules forms only — owner's rule
    // 2026-11-30, "a moved case gets the newer edition of the form it was
    // moved onto"): the client's answers in a file that records a KNOWN file
    // of a DIFFERENT form were typed on that other form. For the pre-fill rule
    // below they are not "the client typed on THIS form" — the same reading
    // the sub-type rule gives the file further down (no evidence either way).
    // Only the answers are left out. Everything else about such a file still
    // counts as doubt and keeps the older edition: anything kept aside in it,
    // a questionnaire marked submitted, a file that cannot be read. A file
    // with NO record, or one that records a name this build does not know, is
    // not "another form" and counts as before.
    const answeredOnAnotherForm = answered && rulesSet && _recordsAnotherForm(meta.formFile, currentSet, legacySet);
    if (answered && !answeredOnAnotherForm) anyClientAnswers = true;
    if (meta.unreadable) anyUnreadable = true;
    const kind = (() => {
      // This form's OWN older name, first and case-wide. For a rules form a
      // file that records it but holds NOTHING the client typed — pre-fill
      // only, nothing kept aside, readable — is a "soft" sign: the name is
      // what pre-fill wrote at case set-up, not something the client did
      // (decided below). For every other form, and for a file with any client
      // answer or kept-aside answer, it is the older edition, as always.
      if (meta.formFile && legacySet.has(meta.formFile)) {
        return (rulesSet && !answered && !hasAside && !meta.unreadable) ? 'soft' : 'legacy';
      }
      // Client answers only (`answered`, above) — prefill-seeded values are OURS,
      // present on brand-new cases, and must not pin an untouched case to the
      // legacy era (nor prove one).
      // Client answers recorded under the CURRENT edition are proof.
      if (meta.formFile && currentSet.has(meta.formFile) && answered) return mayProve ? 'proof' : 'none';
      // Kept-aside evidence (2026-11-30, every refreshed form): an answer this
      // file once held and a later save had no box for is kept aside WITH the
      // name of the form it was typed on (computeSetAside, fromFormFile). One
      // that came from this form's OLDER edition means the client typed on the
      // older edition — so the file is older-edition evidence even though its
      // own record now names something else (a case moved to another form and
      // back: its older-edition answers sit aside, and an admin restore of them
      // must land on the page they were typed on).
      // It only ever ADDS an "older" verdict, and only for a file that does not
      // itself PROVE the current edition: client answers under a current record
      // (above) or with current-edition labels (below) stay proof, so a client
      // who is filling in the current form is never moved back by a kept-aside
      // answer from long ago (the files repaired after 2026-CEC-EE-077 hold
      // exactly that: August answers, April answers kept aside).
      const asideOlder = _keptAsideFromOlderEdition(meta.setAside, legacySet);
      if (meta.formFile && currentSet.has(meta.formFile)) return asideOlder ? 'legacy' : 'none';
      // The sub-type rule (rules forms only, owner 2026-11-30): a file that
      // records a KNOWN file of a DIFFERENT form — the case was moved here from
      // another case type or sub-type — was typed on that other form. Its own
      // answers and labels say nothing about which edition of THIS form the
      // case is on, so they are no evidence either way (before: its labels were
      // read as if they were this form's, which always came out "older
      // edition"). The check above for this form's OWN older name has already
      // run, case-wide, and still wins.
      if (rulesSet && _recordsAnotherForm(meta.formFile, currentSet, legacySet)) return asideOlder ? 'legacy' : 'none';
      if (!answered) return asideOlder ? 'legacy' : 'none';
      // Unrecorded answers (Submit sent no era before 2026-09-16; anything saved
      // before the refresh) are placed by their own labels. A slot with no form of
      // its own (the old standalone 'additional' key) keeps the conservative rule.
      const verdict = slotFile ? editionFromLabels(meta.fields, slotFile) : 'legacy';
      if (verdict === 'current') return mayProve ? 'proof' : 'none';
      return (verdict === 'legacy' || asideOlder) ? 'legacy' : 'unknown';
    })();
    if (kind === 'proof') ev.proof = true;
    else if (kind === 'legacy') ev.legacy = true;
    else if (kind === 'unknown') ev.unknown = true;
    else if (kind === 'soft') anySoft = true;
    if (hasAside && kind !== 'proof') asideOutsideProof = true;
  }
  let legacySignal = false, anyProof = false;
  for (const ev of evidence.values()) {
    if (ev.legacy || (ev.unknown && !ev.proof)) legacySignal = true;
    if (ev.proof) anyProof = true;
  }
  if (!legacySignal && firstFailure) throw firstFailure;

  // The pre-fill rule (rules forms only — owner's decision 2026-11-30): the
  // form name PRE-FILL wrote at case set-up does not by itself hold a case on
  // the older edition. It covers two states, and in both there is no answer
  // typed on the older edition that a newer page could displace:
  //   (a) the client has typed NOTHING anywhere — the case is served the
  //       newer edition;
  //   (b) the client's answers PROVE the newer edition (typed on the newer
  //       page), and another file of the case — a family member's pre-fill
  //       file the page has not saved yet — still records the older name.
  //       Without (b) the first save from the newer page moved the case back
  //       to the older edition (review 2026-11-30).
  // It applies only when there is NO hard older-edition sign (`legacySignal`:
  // a client answer under the older name, an answer kept aside from the older
  // edition, unrecorded answers that prove nothing) and ALL of these hold,
  // judged with the resolver's own "client answers" test (pre-fill is not an
  // answer):
  //   • every file could be read and understood — a file or a members list
  //     that is not readable JSON is doubt, and doubt keeps the older edition;
  //   • nothing is kept aside in a file that does not itself prove the newer
  //     edition (a kept-aside answer IS something the client typed);
  //   • without proof of the newer edition: no file holds a client answer
  //     typed on THIS form (answers in a file that records another form — a
  //     case moved here — are not counted, see above) and no questionnaire of
  //     the case is marked submitted;
  //   • without proof of the newer edition: every answer file in the case's
  //     folder is one that was read here (a file the members list does not
  //     name, or one with a name the app never writes, is doubt too). With
  //     proof this one check does not decide — see below.
  // Any other state → the older edition, exactly as before.
  // A read that FAILED is neither: the unread file is what decides between
  // the two editions, so the resolution has already thrown above
  // ("temporarily unavailable") rather than serve either one on a guess.
  let heldByPrefillOnly = false;
  if (!legacySignal && rulesSet && anySoft) {
    let clear = !anyUnreadable && !membersListUnclear && !asideOutsideProof
      && (anyProof || (!anyClientAnswers && !anySubmitted));
    let folderUnclear = false;
    if (clear) {
      if (!listing) listing = await _listQuestionnaireDataKeys({ clientName, caseRef });   // throws err.transient — never guessed
      folderUnclear = !(listing.odd.length === 0 && listing.keys.every((key) => slots.includes(key)));
      // The folder check alone does not move a case back whose answers PROVE
      // the newer edition (review 2026-11-30). A file the members list does
      // not name, or a copy with a name the app never writes, is a file NO
      // page reads or writes — and with proof there is no answer typed on the
      // older edition in any file that was read (`legacySignal` is false). So
      // the newer page can displace nothing, while the older page has no box
      // for the client's answers: it would hide them from the client, the
      // review page and the PDF, and the next save from it would keep them
      // aside and hold the case on the older edition for good. That is what
      // happened when the client removed a family member on the page —
      // removeMember takes the member off the list and leaves the member's
      // file in the folder. It is also what the very same folder gives when
      // no pre-fill file records the older name. Every OTHER doubt (above)
      // still keeps the older edition, with or without proof; and without
      // proof the folder check keeps it too.
      if (folderUnclear && !anyProof) clear = false;
    }
    if (clear) {
      console.log(anyProof
        ? `[HtmlQ] ${caseRef}: the client's answers are on the newer edition ("${_logName(versionedCurrent[0])}") — a pre-fill file that still records the older one does not move the case back${folderUnclear ? ' (nor does a file in the folder that no page reads)' : ''}`
        : `[HtmlQ] ${caseRef}: no client answer in any questionnaire file — serving the newer edition ("${_logName(versionedCurrent[0])}"); pre-fill had recorded the older one`);
    } else {
      heldByPrefillOnly = true;   // doubt → the older edition
    }
  }
  const result = (legacySignal || heldByPrefillOnly) ? mapToLegacy() : formFiles;
  // Not stored when a save changed this case's record while we were reading
  // (clearEraCache marked this resolution stale) — the answer may predate it.
  if (!flight || !flight.stale) {
    _eraCache.set(cacheKey, { at: Date.now(), result, caseRef: String(caseRef) });
    if (_eraCache.size > 500) _eraCache.delete(_eraCache.keys().next().value);
  }
  return result;
}
/**
 * The questionnaire ANSWER files in the case's Questionnaire folder:
 * `questionnaire-<caseRef>-<key>.json` (or the legacy `.csv`).
 *   keys — the file keys the app itself writes ('primary', 'spouse',
 *          'child-1-additional', …): a lower-case letter, then letters,
 *          digits and hyphens (the member-key rule of addMember);
 *   odd  — the file names of answer files with any OTHER key: a copy made by
 *          hand ("…-primary - Copy.json"), a sync conflict copy
 *          ("…-primary 1.json"). The app never wrote them and never reads
 *          them (as before 2026-11-30); the pre-fill rule treats their
 *          presence as doubt.
 * The members list, the staff flags files (`…-flags.json`), PDFs and anything
 * else are not answer files. An absent folder is two empty lists. A failed
 * listing THROWS err.transient (one retry first, like the file reads) — never
 * "no files".
 */
const _APP_WRITTEN_KEY = /^[a-z][a-z0-9-]{0,60}$/;
async function _listQuestionnaireDataKeys({ clientName, caseRef }) {
  const args = { clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER };
  let files;
  try {
    try { files = await oneDrive.listFiles(args); }
    catch (_) {
      await new Promise((r) => setTimeout(r, 350));
      files = await oneDrive.listFiles(args);
    }
    if (!Array.isArray(files)) throw new Error('the folder listing did not come back as a list');
  } catch (err) {
    const e = new Error(`questionnaire storage temporarily unavailable (${err.message})`);
    e.transient = true;
    throw e;
  }
  const prefix = `questionnaire-${caseRef}-`;
  const keys = [], odd = [];
  for (const f of files) {
    const name = String((f && f.name) || '');
    const ext = /\.(json|csv)$/i.exec(name);
    if (!ext || !name.startsWith(prefix)) continue;
    const key = name.slice(prefix.length, name.length - ext[0].length);
    if (!key || /-flags$/i.test(key)) continue;
    if (!_APP_WRITTEN_KEY.test(key)) { if (!odd.includes(name)) odd.push(name); continue; }
    if (!keys.includes(key)) keys.push(key);
  }
  return { keys, odd };
}
/**
 * Every slot of a case real answers can live in — ONE enumeration, used by the
 * edition resolver, by the stale-page check of a save and by the era audit.
 *   • the three base slots;
 *   • every member the members list file names (STRICT: a failed read of the
 *     list THROWS err.transient — never "no members");
 *   • when there is NO members list file: the member answer files found in
 *     the case's Questionnaire folder (see below). A failed listing is handed
 *     back as `listFailure` — the caller decides (the resolver lets an
 *     older-edition verdict from a readable file stand, and throws otherwise).
 * `listOnly` = the slots found ONLY by the folder listing. The resolver lets
 * such a file ADD an older-edition sign but never count as proof of the
 * current edition (review 2026-11-30): the live code never read a file the
 * members list does not name, and a leftover or copied file must not move a
 * case toward the newer edition.
 */
async function _scanCaseSlots({ clientName, caseRef, allMembers = false }) {
  // How many slots are read. 12 = the three base slots + the first five
  // family members — the long-standing limit, unchanged for every form
  // outside config EDITION_RULES_FORMS. For a rules form (`allMembers`) the
  // sixth and later members are read too (review 2026-11-30): forms 19 and 20
  // now have two real editions, and an answer typed on the older one in the
  // sixth member's file was never read — the case was served the newer
  // edition, which has no box for some of those answers. 40 = nineteen family
  // members; a longer list is still cut there.
  const ceiling = allMembers ? 40 : 12;
  const slots = ['primary', 'primary-additional', 'additional'];
  const listOnly = new Set();
  let membersListExists = false;
  let membersListUnclear = false;   // the list file is there but cannot be read as a list
  let anySubmitted = false;         // the list marks a questionnaire of the case as submitted
  try {
    const buf = await readQFileWithRetry({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: membersFilename(caseRef) });
    if (buf) {
      membersListExists = true;
      let data = null; try { data = JSON.parse(buf.toString('utf8')); } catch (_) { /* corrupt file = no members */ }
      const listed = (data && Array.isArray(data.members)) ? data.members : null;
      if (!listed) membersListUnclear = true;
      else anySubmitted = listed.some((m) => m && m.submittedAt);
      for (const m of listed || []) {
        if (m && m.key && m.key !== 'primary') { slots.push(m.key, `${m.key}-additional`); }
        if (slots.length >= ceiling) break;
      }
    }
  } catch (err) {
    const e = new Error(`questionnaire storage temporarily unavailable (${err.message})`);
    e.transient = true;
    throw e;
  }
  // No members list file yet (2026-11-30, every refreshed form). The list is
  // written the first time the questionnaire page is opened with family on
  // the board — but pre-fill writes each member's OWN file at case set-up,
  // before that. Deciding on the three base slots alone then served the
  // current edition first and the older one a page-load later, once the list
  // existed and the member's file (older name recorded) was finally read. So
  // when there is no list, the member files are found where they are: in the
  // case's Questionnaire folder. A failed listing is a failed read like any
  // other here: an older-edition verdict from a file that CAN be read still
  // stands, and without one the resolution THROWS — "no member files" is
  // never guessed.
  let listing = null, listFailure = null;
  if (!membersListExists) {
    try { listing = await _listQuestionnaireDataKeys({ clientName, caseRef }); }
    catch (err) { listFailure = err; }
    for (const key of (listing ? listing.keys : [])) {
      const memberKey = key.replace(/-additional$/, '');
      if (!memberKey || memberKey === 'primary' || memberKey === 'additional' || slots.includes(memberKey)) continue;
      if (slots.length >= ceiling) break;               // the same ceiling as the list above
      slots.push(memberKey, `${memberKey}-additional`);
      listOnly.add(memberKey); listOnly.add(`${memberKey}-additional`);
    }
  }
  return { slots, listOnly, membersListExists, membersListUnclear, anySubmitted, listing, listFailure };
}
/**
 * The edition resolver's test for "the client typed something": any non-empty
 * value that is not intake pre-fill (source "prefill" — ours, present on a
 * brand-new case). ONE definition, used by the resolver and by the stale-page
 * check of a save.
 */
function _hasClientAnswers(fields) {
  return (Array.isArray(fields) ? fields : []).some((f) => f && f.value && String(f.value).trim() && f.source !== 'prefill');
}
/** Does a kept-aside list hold an answer that was typed on one of these older-edition files? */
function _keptAsideFromOlderEdition(setAside, legacySet) {
  if (!Array.isArray(setAside) || !legacySet || !legacySet.size) return false;
  return setAside.some((e) => e && typeof e === 'object' && _asideText(e.value) !== ''
    && typeof e.fromFormFile === 'string' && legacySet.has(e.fromFormFile));
}
/**
 * Do the extra edition rules (config EDITION_RULES_FORMS) apply to this form
 * set? Only when the set has a refreshed form at all and EVERY refreshed form
 * of the set is in the list. `versionedCurrent` = the set's current files that
 * have an older edition.
 */
function _isEditionRulesSet(versionedCurrent) {
  const list = Array.isArray(versionedCurrent) ? versionedCurrent : [];
  if (!list.length) return false;
  let RULES;
  try { ({ EDITION_RULES_FORMS: RULES } = _editionTables()); } catch (_) { return false; }
  if (!Array.isArray(RULES) || !RULES.length) return false;
  return list.every((f) => RULES.includes(f));
}
/** Is any of these names the current or the older file of a rules form that HAS two editions? */
function _isEditionRulesFile(...names) {
  let RULES, LEGACY;
  try { ({ EDITION_RULES_FORMS: RULES, LEGACY_FORM_FILES: LEGACY } = _editionTables()); } catch (_) { return false; }
  if (!Array.isArray(RULES) || !LEGACY) return false;
  return RULES.some((f) => LEGACY[f] && names.some((n) => n && (n === f || n === LEGACY[f])));
}
/**
 * Does a recorded form name belong to a DIFFERENT form than the ones asked
 * about? True only for a name this build knows (any form's current or older
 * file) that is neither edition of the forms asked about. No record, or a
 * name this build does not know, is NOT "another form" — those keep the
 * cautious rules.
 */
function _recordsAnotherForm(recorded, currentSet, legacySet) {
  const name = String(recorded == null ? '' : recorded).trim();
  if (!name || currentSet.has(name) || legacySet.has(name)) return false;
  let isKnown;
  try { ({ isKnownFormFile: isKnown } = _editionTables()); } catch (_) { return false; }
  return typeof isKnown === 'function' && isKnown(name) === true;
}
const _eraCache = new Map();      // key (_eraCacheKey) → { at, result, caseRef }
const _eraInFlight = new Map();   // key (_eraCacheKey) → { caseRef, stale, promise }

// ─── A recorded form name this build does not know (2026-11-30) ─────────────
//
// Every saved questionnaire file records the form file its answers were typed
// on. A name that is in none of this build's tables can only come from a NEWER
// build — the app was stepped back after a newer edition of a form went live.
// This build has no page for those answers: showing an older page over them
// and saving would move them out of the form. So the save and the client's
// data load refuse — "temporarily unavailable", nothing written — until the
// newer build is back. "Known" is deliberately wide (config isKnownFormFile:
// any form's current or older file), so a file this build serves today is
// never refused; a file with NO recorded name is not checked at all.
function _isUnknownRecordedFormFile(recorded) {
  const name = String(recorded == null ? '' : recorded).trim();
  if (!name) return false;                      // no record ≠ unknown
  let isKnown;
  try { ({ isKnownFormFile: isKnown } = _editionTables()); } catch (_) { return false; }
  if (typeof isKnown !== 'function') return false;
  return !isKnown(name);
}
/** A form file name made safe for one log line (it is a file name of ours, never an answer). */
function _logName(name) {
  return String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 160);
}
function _unknownFormFileError({ caseRef, formKey, recorded, during }) {
  console.error(`[HtmlQ] ${caseRef}/${formKey}: ${during} REFUSED — the saved file records a form this build does not know ("${_logName(recorded)}"); nothing was written`);
  // Same shape as a storage outage: the routes answer 503 "temporarily
  // unavailable — try again", and the client page keeps what was typed. The
  // message avoids the words token / missing / not found (see loadFormMeta).
  const e = new Error('questionnaire temporarily unavailable (the saved answers were recorded on a form edition this version of the app does not have)');
  e.transient = true;
  e.unknownFormFile = true;
  return e;
}
// ─── A save from a page showing the OTHER edition (2026-11-30) ──────────────
//
// A page left open in a second tab or on a second device can show an edition
// of the form the case is no longer on. Its save used to be accepted: it
// rewrote the file from ITS boxes, recorded ITS edition, and so moved the case
// to that edition — the answers typed meanwhile on the edition the case is
// really on lost their boxes (kept aside) or, for boxes both editions have,
// were replaced by whatever the stale page held (often nothing).
// Refused now — 409, nothing written — when ALL of these hold:
//   • the page's edition (the validated echo) and the edition the case is
//     served NOW are the two editions of one form, and differ;
//   • the file this save would replace records the SERVED edition;
//   • and that file holds client answers (the resolver's own test).
// Deliberately NOT "the echo differs from the file's record": a case held on
// the older edition by ANOTHER file is served the older page over a file that
// records the newer one — comparing with the record alone would refuse every
// save of that case for good. And a file with no client answers, or recorded
// under the page's own edition, is saved exactly as before (that is how a
// page of the older edition, left open on a case that has no answers yet,
// keeps the case on the older edition).
//
// Case-wide (review 2026-11-30): the same refusal when ANOTHER file of the
// case holds client answers recorded under the served edition. A stale page
// saving into a slot whose own file is absent or pre-fill only was accepted,
// recorded its edition WITH answers, and so moved the whole case — the
// answers typed on the served edition in the other file lost their boxes on
// the next save. The other files are read fresh inside the save (never from
// the remembered resolution), only when the page's edition is not the served
// one; a failed read there THROWS "temporarily unavailable" — never accepted
// on a guess. When no file of the case holds client answers under the served
// edition the save goes through as before.
const STALE_EDITION_MESSAGE = 'This form was updated \u2014 please reload the page. Your answers on this device are kept.';
/** Are the page's edition and the served edition the two editions of ONE form, and different? */
function _isOtherEditionPage(echoed, served) {
  const page = String(echoed || '');
  const now  = String(served || '');
  if (!page || !now || page === now) return false;
  let LEGACY;
  try { ({ LEGACY_FORM_FILES: LEGACY } = _editionTables()); } catch (_) { return false; }
  return !!LEGACY && (LEGACY[page] === now || LEGACY[now] === page);
}
function _isStaleEditionSave({ echoed, served, previous }) {
  if (!_isOtherEditionPage(echoed, served)) return false;
  if (!previous || String(previous.formFile || '') !== String(served || '')) return false;
  return _hasClientAnswers(previous.fields);
}
/**
 * Does any file of the case (every slot the resolver scans; `exceptKey` left
 * out) hold client answers recorded under this edition? Read fresh. A failed
 * read or listing THROWS err.transient.
 */
async function _caseHoldsAnswersOnEdition({ clientName, caseRef, edition, exceptKey }) {
  const scan = await _scanCaseSlots({ clientName, caseRef, allMembers: _isEditionRulesFile(edition) });
  if (scan.listFailure) throw scan.listFailure;
  const keys = scan.slots.filter((k) => k !== exceptKey);
  const metas = await Promise.all(keys.map((k) => loadFormMeta({ clientName, caseRef, formKey: k })));
  return metas.some((m) => m && String(m.formFile || '') === String(edition) && _hasClientAnswers(m.fields));
}
/**
 * The stale-page check on its own, with nothing written: throws
 * err.staleEdition when a save of this slot from this page would be refused.
 * The submit-all route asks for every member BEFORE it saves the first one,
 * so a refused family submit writes no file at all.
 */
async function assertSaveNotStale({ clientName, caseRef, formKey, formFile, servedFormFile }) {
  if (!_isOtherEditionPage(formFile, servedFormFile)) return;
  if (await _caseHoldsAnswersOnEdition({ clientName, caseRef, edition: servedFormFile })) {
    throw _staleEditionError({ caseRef, formKey, echoed: formFile, served: servedFormFile });
  }
}
function _staleEditionError({ caseRef, formKey, echoed, served }) {
  console.warn(`[HtmlQ] ${caseRef}/${formKey}: save REFUSED — the page shows "${_logName(echoed)}" but the case is now on "${_logName(served)}" and its file holds answers typed there; nothing was written`);
  const e = new Error(STALE_EDITION_MESSAGE);
  e.staleEdition = true;
  return e;
}
/** The form file name a saved questionnaire file records ('' when none, or when the text is not such a file). */
function recordedFormFileOf(text) {
  let obj = null;
  try { obj = JSON.parse(String(text == null ? '' : text)); } catch (_) { return ''; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  return String(obj.formFile || '');
}

/**
 * Bookkeeping after a questionnaire file has been WRITTEN (a save, an admin
 * restore). `before` = the form name the replaced file recorded ('' = it
 * recorded none; null = there was no file); `after` = the name the written
 * file records ('' = none).
 *  - new file, or the record changed → the case's cached era is forgotten;
 *  - the record changed (a first record on a new file included) → ONE log
 *    line: case reference, file key and the two form file names. Never an
 *    answer, never a client name, never a link key.
 * @returns {{ isNew: boolean, changed: boolean }}
 */
function noteFormFileWritten({ caseRef, formKey, before, after, clearAlways = false }) {
  const isNew = before == null;
  const was = isNew ? '' : String(before || '');
  const now = String(after || '');
  const changed = was !== now;
  if (isNew || changed || clearAlways) clearEraCache(caseRef);
  if (changed) {
    const show = (n) => (n ? `"${_logName(n)}"` : '(none)');
    console.log(`[HtmlQ] form record changed for ${caseRef}/${formKey}: ${isNew ? '(new file)' : show(was)} -> ${show(now)}`);
  }
  return { isNew, changed };
}

/**
 * The WRITE of an admin restore, with its bookkeeping (src/server.js, the
 * questionnaire version restore). A restore can change which form edition the
 * case is on — the old version carries its own form record, or none — and it
 * changes the answers even when the record is the same, so the case's cached
 * era is ALWAYS forgotten: after the write, and also when the write reports a
 * failure (it may have landed all the same). A changed record is logged (case
 * reference, file key and form file names only).
 *  - `buffer` = exactly what is written; `currentText` = the text of the file
 *    being replaced (null = there was none).
 * @returns {{ isNew: boolean, changed: boolean }}
 */
async function writeRestoredFile({ clientName, caseRef, formKey, filename, buffer, currentText }) {
  try {
    await oneDrive.uploadFile({ clientName, caseRef, category: QUESTIONNAIRE_SUBFOLDER, filename, buffer, mimeType: 'application/json' });
  } catch (uploadErr) {
    clearEraCache(caseRef);
    throw uploadErr;
  }
  return noteFormFileWritten({
    caseRef, formKey, clearAlways: true,
    before: currentText == null ? null : recordedFormFileOf(currentText),
    after:  recordedFormFileOf(buffer.toString('utf8')),
  });
}

/**
 * The save routes record the era the CLIENT actually had on screen: the served
 * file is embedded in the page and echoed back with each save. Only the exact
 * current or legacy filename for that slot is ever accepted — anything else
 * (stale tab from before versioning existed, tampering) records NOTHING, which
 * leaves the era to the data-presence rule. Recording a guessed era was the
 * bug: a save-time inference can differ from what the client was looking at.
 */
function validSaveFormFile(formFiles, formKey, echoed) {
  const e = String(echoed || '').trim();
  if (!e) return '';
  let LEGACY;
  try { ({ LEGACY_FORM_FILES: LEGACY } = _editionTables()); } catch (_) { return ''; }
  const slot = formFileForKey(formFiles, formKey);
  const allowed = new Set([slot]);
  if (LEGACY[slot]) allowed.add(LEGACY[slot]);
  for (const [cur, leg] of Object.entries(LEGACY)) if (leg === slot) allowed.add(cur);
  return allowed.has(e) ? e : '';
}

/** The form FILE a given formKey saves against (member keys use the primary
 *  file; '-additional' keys the additional). Used to record the era on save. */
function formFileForKey(formFiles, formKey) {
  const k = String(formKey || 'primary');
  return (k === 'additional' || k.endsWith('-additional'))
    ? (formFiles && formFiles.additional) || ''
    : (formFiles && formFiles.primary) || '';
}

/**
 * opts.skipFormVersioning — for AUTH-ONLY callers (the client portal page and
 * its upload endpoint) that never render or save a questionnaire form: token
 * validation stays identical but the era resolution (and its OneDrive reads)
 * is skipped entirely, so a storage blip can't fail a page that doesn't need
 * storage. Any caller that serves a form or records a save MUST NOT skip.
 */
async function validateAccess(caseRef, token, opts = {}) {
  if (!caseRef || !token) throw new Error('Missing case reference or access token.');

  const entry = await lookupCase(caseRef, { token });
  if (!entry) throw new Error('Case not found.');

  if (!entry.accessToken || entry.accessToken !== token) {
    throw new Error('Invalid or expired access token.');
  }

  const baseForms = resolveForm(entry.caseType, entry.caseSubType);
  const formFiles = opts.skipFormVersioning ? baseForms : await versionFormFilesForCase({
    clientName: entry.clientName || entry.name, caseRef,
    formFiles: baseForms,
  });

  return { ...entry, formFiles };
}

/**
 * Same shape as validateAccess but resolves the case by caseRef alone — used
 * by routes already gated by staff auth (e.g. the staff portal view), where
 * the access token is irrelevant. Returns the same shape (itemId, clientName,
 * caseType, caseSubType, accessToken, formFiles) so call sites are
 * interchangeable.
 */
async function validateAccessForStaff(caseRef, opts = {}) {
  if (!caseRef) throw new Error('Missing case reference.');
  const entry = await lookupCase(caseRef);
  if (!entry) throw new Error('Case not found.');
  const baseForms = resolveForm(entry.caseType, entry.caseSubType);
  const formFiles = opts.skipFormVersioning ? baseForms : await versionFormFilesForCase({
    clientName: entry.clientName || entry.name, caseRef,
    formFiles: baseForms,
  });
  return { ...entry, formFiles };
}

// ─── OneDrive data operations ─────────────────────────────────────────────────

function dataFilename(caseRef, formKey) {
  return `questionnaire-${caseRef}-${formKey}.json`;
}

/** @deprecated Only used for backward-compat fallback read of old .csv files. */
function csvFilename(caseRef, formKey) {
  return `questionnaire-${caseRef}-${formKey}.csv`;
}

/**
 * Load a saved form file WITH its timestamp — the client-profile reuse layer
 * needs `savedAt` for latest-wins merging (parseJson/loadFormData discard it).
 * Legacy CSV files carry no timestamp → savedAt null.
 * @returns {Promise<{ fields: Array, savedAt: string|null }>}
 */
async function loadFormFile({ clientName, caseRef, formKey }) {
  try {
    const buf = await oneDrive.readFile({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: dataFilename(caseRef, formKey) });
    if (buf) {
      const obj = JSON.parse(buf.toString('utf8'));
      if (Array.isArray(obj)) return { fields: obj, savedAt: null };
      return { fields: Array.isArray(obj.fields) ? obj.fields : [], savedAt: obj.savedAt || null };
    }
    const csvBuf = await oneDrive.readFile({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: csvFilename(caseRef, formKey) });
    if (csvBuf) return { fields: parseCsvLegacy(csvBuf.toString('utf8')), savedAt: null };
    return { fields: [], savedAt: null };
  } catch (err) {
    console.warn(`[HtmlQ] loadFormFile failed for ${caseRef}/${formKey}: ${err.message}`);
    return { fields: [], savedAt: null };
  }
}

// ─── A client save goes only into a form the case has ───────────────────────
//
// The form name in a save comes from the request, and until 2026-12-29 any name
// was taken: each made-up one left a stray answers file in the client's folder,
// and "primary-flags" replaced the officer's notes on the answers. A form the
// case has is one of:
//   - the principal's own ("primary", "additional", "primary-additional");
//   - a person on the case's members list, with or without "-additional" (the
//     page writes that list before it shows anybody's form but the principal's);
//   - one that already HAS an answers file: whatever was saved before can always
//     be saved again, so no client is ever locked out of answers they typed.
// Anything else is a made-up name, or a page still open on a person who was
// taken off the case before anything was saved for them. It gets the "form was
// updated — please reload the page" answer (409), and nothing is written.
// If the members list cannot be read the save goes through, as it always did: a
// storage blip never costs a client their answers.
const OWN_FORMS = new Set(['primary', 'additional', 'primary-additional']);
/**
 * Can this name never be one of the app's own? "…-flags" is the officer's notes
 * file, and storage does not tell "Primary" from "primary": either would write
 * over a real file under another name.
 */
const _isForeignName = (formKey) => !formKey || /-flags$/i.test(formKey) || formKey !== String(formKey).toLowerCase();
async function _hasAnswersFile({ clientName, caseRef, formKey }) {
  try {
    for (const filename of [dataFilename(caseRef, formKey), csvFilename(caseRef, formKey)]) {
      if (await readQFileWithRetry({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename })) return true;
    }
    return false;
  } catch (err) {
    const e = new Error(`questionnaire storage temporarily unavailable (${err.message})`);
    e.transient = true;
    throw e;
  }
}
/**
 * Throws err.staleEdition (→ 409) unless the case has every one of these forms.
 * submit-all asks for all its members BEFORE it saves the first one.
 */
async function assertFormsOfCase({ clientName, caseRef, formKeys }) {
  const others = [...new Set(formKeys)].filter((k) => !OWN_FORMS.has(k));
  if (!others.length) return;
  const refuse = (formKey) => {
    console.warn(`[HtmlQ] ${caseRef}/${formKey}: save REFUSED — the case has no such form; nothing was written`);
    const e = new Error(STALE_EDITION_MESSAGE);
    e.staleEdition = true;
    throw e;
  };
  const foreign = others.find(_isForeignName);
  if (foreign !== undefined) refuse(foreign);
  let listed;
  try {
    listed = new Set((await readMembersManifest({ clientName, caseRef }) || []).map((m) => m && m.key));
  } catch (err) {
    console.warn(`[HtmlQ] ${caseRef}: members list not readable (${err.message}) — the form name of this save was not checked`);
    return;
  }
  for (const formKey of others) {
    if (listed.has(formKey) || listed.has(formKey.replace(/-additional$/, ''))) continue;
    if (!await _hasAnswersFile({ clientName, caseRef, formKey })) refuse(formKey);
  }
}

/**
 * Load previously saved questionnaire data for a given form.
 * Reads the JSON file first; falls back to the legacy CSV if JSON is not found.
 * Returns an array of { section, label, key, value } objects, or [] if none saved.
 * opts.refuseUnknownFormFile (the client's data load only): a file that records
 * a form name this build does not know throws err.transient instead of loading.
 */
async function loadFormData({ clientName, caseRef, formKey, refuseUnknownFormFile = false }) {
  try {
    // ── Primary: JSON file ──────────────────────────────────────────────────
    const jsonBuf = await oneDrive.readFile({
      clientName,
      caseRef,
      subfolder: QUESTIONNAIRE_SUBFOLDER,
      filename:  dataFilename(caseRef, formKey),
    });
    if (jsonBuf) {
      const text = jsonBuf.toString('utf8');
      // The client's page asks with refuseUnknownFormFile: answers recorded on
      // a form this build does not know are not handed to an older page (the
      // file is already in hand — no extra read). Thrown inside this try, so
      // it leaves as a transient failure like any storage error.
      if (refuseUnknownFormFile) {
        const recorded = recordedFormFileOf(text);
        if (_isUnknownRecordedFormFile(recorded)) throw _unknownFormFileError({ caseRef, formKey, recorded, during: 'load' });
      }
      const fields = parseJson(text);
      console.log(`[HtmlQ] Loaded ${fields.length} fields (JSON) for ${caseRef}/${formKey}`);
      return fields;
    }

    // ── Fallback: legacy CSV file ────────────────────────────────────────────
    const csvBuf = await oneDrive.readFile({
      clientName,
      caseRef,
      subfolder: QUESTIONNAIRE_SUBFOLDER,
      filename:  csvFilename(caseRef, formKey),
    });
    if (csvBuf) {
      const fields = parseCsvLegacy(csvBuf.toString('utf8'));
      console.log(`[HtmlQ] Loaded ${fields.length} fields (CSV legacy) for ${caseRef}/${formKey}`);
      return fields;
    }

    return [];
  } catch (err) {
    // Do NOT swallow: returning [] here presented the 2026-08-21 Graph token
    // outage as "empty questionnaire" to every caller — /data served blank
    // pre-fills (an autosave would then REPLACE the real file), review pages
    // said "no submitted data", and seedFormFileIfEmpty saw an "empty" form it
    // was allowed to overwrite. A read failure must look like a failure.
    console.error(`[HtmlQ] loadFormData failed for ${caseRef}/${formKey}:`, err.message);
    err.transient = true;
    throw err;
  }
}

/**
 * Save questionnaire data to OneDrive as JSON, replacing any previous file.
 *
 * @param {{ clientName, caseRef, itemId, formKey, fields, completionPct }} params
 *   fields: [{ section, label, key, value }]
 *   formFile: the edition the saving page showed (validated echo) — recorded.
 *   servedFormFile: the edition this slot is served NOW (the client save
 *     routes pass it). With it, a save from a page showing the other edition
 *     over answers typed on the served one throws err.staleEdition (→ 409).
 *   checkForm: the form name came from a client's request — refuse one the
 *     case does not have (see assertFormsOfCase). The app's own writers (the
 *     pre-fill, the carry-over) name their forms themselves and do not ask.
 */
async function saveFormData({ clientName, caseRef, itemId, formKey, fields, completionPct, formFile, servedFormFile, checkForm = false }) {
  const filename = dataFilename(caseRef, formKey);
  // One save per file at a time (in this process): each save reads the file
  // it replaces, so two overlapping saves must not both build on the same copy.
  return _serialiseSave(`${caseRef}::${formKey}`, async () => {
    const previous = await _readFileForSave({ clientName, caseRef, formKey });

    // The file this save would replace records a form this build does not
    // know (see _isUnknownRecordedFormFile): refuse BEFORE anything is built
    // or written. Checked on the read this save already makes.
    if (previous && _isUnknownRecordedFormFile(previous.formFile)) {
      throw _unknownFormFileError({ caseRef, formKey, recorded: previous.formFile, during: 'save' });
    }

    // A page showing the OTHER edition of the form than the case is served
    // now, over a file that holds answers typed on the served edition: refuse
    // (see _isStaleEditionSave). Only the client save routes pass
    // servedFormFile; checked on the read this save already makes, inside the
    // one-save-at-a-time queue, before anything is built or written.
    if (_isStaleEditionSave({ echoed: formFile, served: servedFormFile, previous })) {
      throw _staleEditionError({ caseRef, formKey, echoed: formFile, served: servedFormFile });
    }
    // The same page over answers typed on the served edition in ANOTHER file
    // of the case (see above). Extra reads only on this rare path.
    if (_isOtherEditionPage(formFile, servedFormFile)
        && await _caseHoldsAnswersOnEdition({ clientName, caseRef, edition: servedFormFile, exceptKey: formKey })) {
      throw _staleEditionError({ caseRef, formKey, echoed: formFile, served: servedFormFile });
    }

    // A form with an answers file needs no look at the members list: the extra
    // read happens only on the first save of a family member's form.
    if (checkForm && (!previous || _isForeignName(formKey))) await assertFormsOfCase({ clientName, caseRef, formKeys: [formKey] });

    // Era record: the validated echo wins. An ABSENT echo — a page opened
    // before 2026-09-16, when Submit sent none — keeps the file's existing
    // record instead of erasing it: an erased record reopened 2026-CEC-EE-077
    // on the April form and the next save wiped its August-only answers.
    const recorded = formFile || _recordWithoutEcho(previous && previous.formFile, fields);
    const { setAside, added } = previous
      ? computeSetAside({ previousFields: previous.fields, previousSetAside: previous.setAside,
          incomingFields: fields, fromFormFile: previous.formFile })
      : { setAside: [], added: 0 };

    const buffer = Buffer.from(toJson(fields, completionPct, recorded, setAside), 'utf8');

    // Counted, and the log line put together, BEFORE anything is written: both throw for answers
    // (or a percentage) they cannot read, and such a save is refused with nothing written.
    const filled = fields.filter(f => f.value && f.value.trim()).length;
    const savedLine = `[HtmlQ] Saved ${fields.length} fields (${filled} non-empty) as JSON for ${caseRef}/${formKey} (${completionPct}%)`;

    // Ensure the client folder exists (safe to call even if it was already created)
    await oneDrive.ensureClientFolder({ clientName, caseRef });

    try {
      await oneDrive.uploadFile({
        clientName,
        caseRef,
        category: QUESTIONNAIRE_SUBFOLDER,
        filename,
        buffer,
        mimeType: 'application/json',
      });
    } catch (uploadErr) {
      // A write that reports a failure may still have LANDED (a gateway error
      // or a dropped connection after storage took the file). The retry would
      // then find the record already in place — "not new, not changed" — and
      // clear nothing, leaving a stale cached era. So a failed write always
      // forgets the case's cached era; the next question reads storage again.
      // No "record changed" line: this save does not know that it changed.
      clearEraCache(caseRef);
      throw uploadErr;
    }

    // The file is written: forget the case's cached era when the file is new
    // or its form record changed, and log a changed record (names only).
    // For a form under the zero-answer rule the era also depends on WHETHER
    // the file holds client answers (or kept-aside ones), which a save changes
    // without touching the record — the first answers typed on a pre-filled
    // file. So such a save forgets the cached era as well. (No rules form has
    // two editions today: this never fires yet. Forms 1 and 2: never.)
    const eraInputsChanged = !!previous && _isEditionRulesFile(previous.formFile, recorded)
      && (_hasClientAnswers(previous.fields) !== _hasClientAnswers(fields)
        || (previous.setAside.length > 0) !== (setAside.length > 0));
    noteFormFileWritten({ caseRef, formKey, before: previous ? previous.formFile : null, after: recorded, clearAlways: eraInputsChanged });

    console.log(savedLine);
    if (added) console.warn(`[HtmlQ] ${caseRef}/${formKey}: kept ${added} answer(s) aside that this save had no box for (${setAside.length} held aside in total)`);
  });
}

/**
 * The slots the era audit shows for one case — gathered the way the edition
 * resolver gathers them, so the audit can always show the file that explains
 * the edition served. Read-only (one folder listing at most; never seeds a
 * members list).
 *   memberKeys       — the member keys the members list file names;
 *   membersListExists — is there a members list file at all.
 * The folder is listed when there is NO members list file (the resolver then
 * reads the member files it finds there) and always for a form set under the
 * extra rules (config EDITION_RULES_FORMS: a file the list does not name keeps
 * such a case on the older edition).
 * @returns {{ slotKeys: string[], notInMembersList: string[], oddFiles: string[], listError: string|null }}
 *   notInMembersList — slot keys found only in the folder;
 *   oddFiles — answer-file names the app never writes (copies), never read;
 *   listError — the listing failed (the shorter list is then NOT the whole story).
 */
async function eraAuditSlotKeys({ clientName, caseRef, forms, memberKeys, membersListExists }) {
  const slotKeys = ['primary', 'primary-additional', 'additional'];
  for (const k of (Array.isArray(memberKeys) ? memberKeys : [])) {
    if (k && !slotKeys.includes(k)) slotKeys.push(k, `${k}-additional`);
  }
  let LEGACY = {};
  try { ({ LEGACY_FORM_FILES: LEGACY } = _editionTables()); } catch (_) { /* no table = no versioned form */ }
  const versionedCurrent = [forms && forms.primary, forms && forms.additional].filter((f) => f && LEGACY[f]);
  const out = { slotKeys, notInMembersList: [], oddFiles: [], listError: null };
  if (membersListExists && !_isEditionRulesSet(versionedCurrent)) return out;
  try {
    const listing = await _listQuestionnaireDataKeys({ clientName, caseRef });
    out.oddFiles = listing.odd.slice(0, 20);
    for (const key of listing.keys) {
      if (slotKeys.includes(key) || slotKeys.length >= 40) continue;
      slotKeys.push(key);
      out.notInMembersList.push(key);
    }
  } catch (err) { out.listError = err.message; }
  return out;
}

/**
 * Read-only audit of one case's questionnaire era (src/server.js, step 2 of the
 * 2026-CEC-EE-077 work): turn the facts gathered per slot into plain flags, so
 * a sweep can say WHICH cases the April/August flip touched and how badly.
 * Pure — the endpoint does the reading.
 *
 * @param {{ forms: {primary, additional}, resolved: {primary, additional},
 *           slots: Array<{ formKey, formFile, recorded, verdict, clientAnswers, keptAside }> }} p
 * @returns {{ servedEdition, flipped, unrecordedAnswers, keptAside, slotsWithAnswers, severity }}
 */
function eraAuditFlags({ forms, resolved, slots }) {
  let LEGACY;
  try { ({ LEGACY_FORM_FILES: LEGACY } = _editionTables()); } catch (_) { LEGACY = {}; }
  const list = Array.isArray(slots) ? slots : [];
  const versioned = list.filter((s) => s && s.formFile && LEGACY[s.formFile]);
  const withAnswers = versioned.filter((s) => s.clientAnswers > 0);
  // Serving the April file for a form whose current edition is August.
  const flipped = ['primary', 'additional'].some((k) => forms && resolved && forms[k] && LEGACY[forms[k]] && resolved[k] === LEGACY[forms[k]]);
  const unrecordedAnswers = withAnswers.filter((s) => !s.recorded).length;
  const keptAside = versioned.reduce((n, s) => n + (Number(s.keptAside) || 0), 0);
  // How much attention the case needs: answers already parked (the April form
  // saved over August answers) > serving April while its own labels say August
  // > merely unrecorded answers (the next save will record them).
  let severity = 'none';
  if (unrecordedAnswers) severity = 'watch';
  if (flipped) severity = 'flipped';
  if (flipped && withAnswers.some((s) => s.verdict === 'current')) severity = 'flipped-wrongly';
  if (keptAside > 0) severity = 'answers-parked';
  return { servedEdition: (resolved && resolved.primary) || null, flipped, unrecordedAnswers, keptAside,
    slotsWithAnswers: withAnswers.map((s) => s.formKey), severity };
}

/**
 * The file an admin RESTORE writes (src/server.js). Restore used to write the
 * old version byte for byte, discarding the current kept-aside list and every
 * answer typed since that the old version has no box for. Now: the version's
 * fields are restored exactly, and the kept-aside list carries forward the
 * current file's list, the version's own list, and any current answer whose
 * box the restored version lacks. With nothing to keep, the version is written
 * byte for byte, as before.
 * @returns {{ text: string, rewritten: boolean, keptAside: number }}
 * @throws  err.badVersion when the version is not JSON
 */
function buildRestoreContent({ versionText, currentText, now }) {
  const parse = (t) => { try { return JSON.parse(t); } catch (_) { return undefined; } };
  const ver = parse(versionText);
  if (ver === undefined || ver === null || (typeof ver !== 'object')) {
    const e = new Error('version content is not valid JSON'); e.badVersion = true; throw e;
  }
  const verObj = Array.isArray(ver) ? { fields: ver } : ver;
  const cur = currentText == null ? undefined : parse(currentText);
  const curObj = Array.isArray(cur) ? { fields: cur } : ((cur && typeof cur === 'object') ? cur : null);
  const { setAside } = computeSetAside({
    previousFields:   curObj && Array.isArray(curObj.fields) ? curObj.fields : [],
    previousSetAside: [
      ...(curObj && Array.isArray(curObj.setAside) ? curObj.setAside : []),
      ...(Array.isArray(verObj.setAside) ? verObj.setAside : []),
    ],
    incomingFields: Array.isArray(verObj.fields) ? verObj.fields : [],
    fromFormFile:   curObj ? String(curObj.formFile || '') : '',
    now,
  });
  if (!setAside.length && !Array.isArray(verObj.setAside)) return { text: versionText, rewritten: false, keptAside: 0 };
  const { setAside: _old, ...rest } = verObj;
  const out = setAside.length ? { ...rest, setAside } : rest;
  return { text: JSON.stringify(out, null, 2), rewritten: true, keptAside: setAside.length };
}

/**
 * The era record for a save whose page sent none (an engine older than
 * 2026-09-16). The existing record is kept — unless the answers being saved
 * prove the other edition of the same refreshed form by their own labels
 * (a pre-deploy April tab submitting over a file that was since recorded
 * August, review 2026-09-16): then the record follows the labels, so the next
 * open serves the edition those answers were typed on. An unclear verdict or a
 * form without editions keeps the existing record.
 */
function _recordWithoutEcho(previousFormFile, incomingFields) {
  const prev = String(previousFormFile || '');
  if (!prev) return '';
  let LEGACY;
  try { ({ LEGACY_FORM_FILES: LEGACY } = _editionTables()); } catch (_) { return prev; }
  const current = LEGACY[prev] ? prev : Object.keys(LEGACY).find((cur) => LEGACY[cur] === prev);
  if (!current) return prev;
  const verdict = editionFromLabels(incomingFields, current);
  if (verdict === 'current') return current;
  if (verdict === 'legacy') return LEGACY[current];
  return prev;
}

/**
 * Read the file a save is about to replace. A storage failure FAILS the save
 * (transient → the route answers 503 and the client engine keeps its changes
 * and retries): writing blind would drop the kept-aside answers and the era
 * record. An absent file → null. An unreadable file does not block the client
 * — version history holds the old copy.
 */
async function _readFileForSave({ clientName, caseRef, formKey }) {
  let buf;
  try {
    buf = await readQFileWithRetry({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: dataFilename(caseRef, formKey) });
  } catch (err) {
    const e = new Error(`questionnaire storage temporarily unavailable (${err.message})`);
    e.transient = true;
    throw e;
  }
  if (!buf) return null;
  let obj = null;
  try { obj = JSON.parse(buf.toString('utf8')); } catch (_) { obj = null; }
  if (Array.isArray(obj)) return { fields: obj, formFile: '', setAside: [], savedAt: '' };
  if (obj && typeof obj === 'object') {
    return { fields: Array.isArray(obj.fields) ? obj.fields : [], formFile: String(obj.formFile || ''),
      setAside: Array.isArray(obj.setAside) ? obj.setAside : [], savedAt: String(obj.savedAt || '') };
  }
  console.warn(`[HtmlQ] ${caseRef}/${formKey}: the saved file is not readable JSON — saving without carrying answers aside (version history keeps the old copy)`);
  return null;
}

// A save waits for the previous save to the same file — but only so long:
// storage requests carry no timeout, and one that never answers must not hold
// every later save (autosave, Save, Submit) hostage until the process restarts
// (review 2026-09-16). After the wait the save proceeds, as saves did before
// this queue existed.
const _saveChains = new Map();
function _serialiseSave(id, fn) {
  const prior = _saveChains.get(id);
  const waitMs = Number(process.env.Q_SAVE_QUEUE_WAIT_MS) || 45_000;
  let timer = null;
  const gate = prior
    ? Promise.race([prior, new Promise((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[HtmlQ] ${id}: the previous save has not finished after ${waitMs} ms — saving anyway`);
          resolve();
        }, waitMs);
      })]).then(() => { if (timer) clearTimeout(timer); })
    : Promise.resolve();
  const run = gate.then(fn);
  const tail = run.then(() => {}, () => {});
  _saveChains.set(id, tail);
  tail.then(() => { if (_saveChains.get(id) === tail) _saveChains.delete(id); });
  return run;
}

// ─── Progress → Monday (on every save) ───────────────────────────────────────
//
// Until 2026-09-08 the Client Master "Q Readiness" % and "Q Completion Status"
// were written ONLY when the client clicked Submit, so every in-progress
// questionnaire read 0% / Not Started on the board, the cockpit and the portal
// (Gauri, 2026-09-04 meeting, point 01). Now every client save also syncs:
//   • Q Readiness   = the case-level completion the client engine computed
//   • Q Completion  = "Working on it" — unless it is already "Done" (a
//     submitted case is never downgraded; its % keeps following the answers)
// Throttle: a manual "Save Progress" syncs at once; the 60s autosave is
// coalesced to one write per Q_PROGRESS_SYNC_MS per case (latest % wins), so
// a typing client does not cost a Monday mutation a minute. Fire-and-forget:
// never throws, never blocks the JSON save (the truth).
//
// Stage gates are NOT driven by this number alone any more: caseReadiness /
// checkStageGate additionally require the questionnaire to be submitted.

const Q_PROGRESS_SYNC_MS = (() => {
  const n = Number(process.env.Q_PROGRESS_SYNC_MS);
  return Number.isFinite(n) && n >= 0 ? n : 5 * 60 * 1000;
})();
// A manual "Save Progress" in a family case posts one /save per member in
// quick succession; a short debounce turns that burst into ONE board write
// that sees every member file already saved.
const Q_PROGRESS_MANUAL_DEBOUNCE_MS = (() => {
  const n = Number(process.env.Q_PROGRESS_MANUAL_DEBOUNCE_MS);
  return Number.isFinite(n) && n >= 0 ? n : 1500;
})();
const _progressPending = new Map();   // itemId → { timer, params }
const _submissionStamp = new Map();   // itemId → count of submissions seen this process
const _itemWriteLocks  = new Map();   // itemId → tail of the per-case write chain

/**
 * Serialise the Client Master questionnaire-column writes of one case: the
 * progress sync and the two submit paths all go through here, so a sync can
 * never interleave with a submission (its status read happens AFTER any
 * submission write that was ahead of it, and a submission always lands
 * after any sync that was ahead of it — retries included).
 */
function withItemWriteLock(itemId, fn) {
  const key  = String(itemId);
  const prev = _itemWriteLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  _itemWriteLocks.set(key, next);
  next.finally(() => { if (_itemWriteLocks.get(key) === next) _itemWriteLocks.delete(key); }).catch(() => {});
  return next;
}

function clampPct(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/**
 * ONE formula for the case-level % — the board, the portal, the cockpit and
 * the reconcile all use it: read every member's saved file(s) and derive
 * (deriveQuestionnaireProgress). The number a single page's engine computed
 * is only the fallback when the files cannot be read: a dual-form case
 * (F6 + F1) renders each form on its own page, so a page-local % would make
 * the board sawtooth between the two forms.
 */
async function resolveCasePct({ clientName, caseRef, formFiles, fallbackPct }) {
  const fallback = { pct: clampPct(fallbackPct), submitted: null, derived: false };
  if (!clientName) return fallback;
  try {
    const members  = await loadMembers({ clientName, caseRef });
    const qMembers = await getMemberStatuses({ clientName, caseRef, members, formFiles });
    const d = deriveQuestionnaireProgress({ members: qMembers, mondayPct: fallbackPct });
    return { pct: d.pct, submitted: d.submitted, derived: true };
  } catch (err) {
    console.warn(`[HtmlQ] case-level progress derivation failed for ${caseRef} (using the page's %): ${err.message}`);
    return fallback;
  }
}

async function writeProgressToMonday({ itemId, caseRef, clientName, formFiles, pct }) {
  const key   = String(itemId);
  const stamp = _submissionStamp.get(key) || 0;
  // Everything — derive, read, write — runs under the case's write lock, so
  // a submission cannot interleave: if one was ahead of us its Done is already
  // on the board when we read the status; if one arrives behind us it waits
  // for our write (retries included) and lands last.
  return withItemWriteLock(key, async () => {
    // A submission was recorded while we waited for the lock: our % predates
    // it — never write over the submission's Done / aggregate.
    if ((_submissionStamp.get(key) || 0) !== stamp) {
      console.log(`[HtmlQ] Progress sync skipped for ${caseRef} — a submission was recorded meanwhile`);
      return;
    }
    const { pct: value } = await module.exports.resolveCasePct({ clientName, caseRef, formFiles, fallbackPct: pct });
    const data = await mondayApi.query(
      `query($itemId: ID!) {
         items(ids: [$itemId]) { column_values(ids: ["${CM.qCompletionStatus}"]) { id text } }
       }`,
      { itemId: String(itemId) }
    );
    // A submission was recorded during our reads: it is queued behind this
    // lock and will write the final numbers — ours are already stale.
    if ((_submissionStamp.get(key) || 0) !== stamp) {
      console.log(`[HtmlQ] Progress sync skipped for ${caseRef} — a submission was recorded meanwhile`);
      return;
    }
    const status = (data?.items?.[0]?.column_values?.[0]?.text || '').trim();
    const cols = { [CM.qReadiness]: value };
    if (status !== 'Done') cols[CM.qCompletionStatus] = { label: 'Working on it' };
    // Best-effort: one retry only — the next save re-syncs anyway, and a long
    // retry ladder would hold the lock (and a waiting submission) for a minute.
    await mondayApi.query(
      `mutation($boardId: ID!, $itemId: ID!, $cols: JSON!) {
         change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $cols) { id }
       }`,
      { boardId: String(clientMasterBoardId), itemId: String(itemId), cols: JSON.stringify(cols) },
      1
    );
    console.log(`[HtmlQ] Progress synced to Monday — ${caseRef}: ${value}%${status === 'Done' ? ' (status stays Done)' : ' (Working on it)'}`);
  });
}

/**
 * Sync questionnaire progress to the Client Master row. Safe to call on every
 * save; returns a promise that never rejects.
 *   immediate (manual save) → debounced Q_PROGRESS_MANUAL_DEBOUNCE_MS (a burst of
 *                             member saves becomes one write)
 *   autosave               → one write per Q_PROGRESS_SYNC_MS window per case
 * A pending autosave window is promoted to the short debounce by a manual save.
 * `pct` is the page's own number — only the fallback for the derivation.
 * @param {{ itemId, caseRef, clientName?, formFiles?, pct, immediate?: boolean }} p
 */
function syncProgressToMonday({ itemId, caseRef, clientName, formFiles, pct, immediate = false }) {
  if (!itemId) return Promise.resolve();
  const key    = String(itemId);
  const params = { itemId, caseRef, clientName, formFiles, pct: clampPct(pct) };
  const run    = (p) => module.exports.writeProgressToMonday(p)
    .catch((err) => console.warn(`[HtmlQ] progress sync failed for ${caseRef}: ${err.message}`));
  const delay  = immediate ? Q_PROGRESS_MANUAL_DEBOUNCE_MS : Q_PROGRESS_SYNC_MS;
  const pending = _progressPending.get(key);
  if (pending) {
    pending.params = params;                          // latest state wins
    if (!immediate) return Promise.resolve();         // keep the open window
    clearTimeout(pending.timer);                      // promote to the short debounce
    _progressPending.delete(key);
  }
  if (delay === 0) return run(params);
  const timer = setTimeout(() => {
    const p = _progressPending.get(key);
    _progressPending.delete(key);
    if (p) run(p.params);
  }, delay);
  if (timer.unref) timer.unref();
  _progressPending.set(key, { timer, params });
  return Promise.resolve();
}

/**
 * Drop a pending sync for one case — the submit paths call this so a stale
 * pre-submit % can never land on the board AFTER the submission's write.
 */
function cancelProgressSync(itemId) {
  const p = _progressPending.get(String(itemId));
  if (!p) return false;
  clearTimeout(p.timer);
  _progressPending.delete(String(itemId));
  return true;
}

/** Record a submission: cancels any pending sync and invalidates in-flight ones. */
function noteSubmission(itemId) {
  const key = String(itemId);
  cancelProgressSync(key);
  _submissionStamp.set(key, (_submissionStamp.get(key) || 0) + 1);
}

/** Write every pending sync now (process shutdown). Never throws. */
async function flushProgressSync() {
  const pending = [..._progressPending.entries()];
  _progressPending.clear();
  await Promise.all(pending.map(([, p]) => {
    clearTimeout(p.timer);
    return module.exports.writeProgressToMonday(p.params).catch((err) => console.warn(`[HtmlQ] flush failed: ${err.message}`));
  }));
  return pending.length;
}

/**
 * Shutdown: flush the coalesced writes, then save the Monday call counts (MONDAY_CALL_METER=count only — after the
 * flush, so its own Monday writes are in them), together bounded at 4 s. With the meter off its part is an
 * already-settled promise: the flush and its answer are as before. → the flush's write count, or 'timeout'.
 */
function _shutdownFlush() {
  const meterSaved = (n) => require('./mondayCallMeter').saveOnStop().then(() => n, () => n);
  return Promise.race([flushProgressSync().then(meterSaved), new Promise((r) => setTimeout(r, 4000, 'timeout'))]);
}

// A Render deploy sends SIGTERM: flush the coalesced writes (bounded) so a
// client whose last autosave fell inside the window still reaches the board.
// Registered only when running as the server — never for scripts or tests.
// This handler ends the process, so it also saves the Monday call counts (shareStop: the meter's own hook stands down).
if (require.main && /[\\/]src[\\/]server\.js$/.test(require.main.filename || '')) {
  require('./mondayCallMeter').shareStop();
  process.once('SIGTERM', async () => {
    const n = await _shutdownFlush();
    console.log(`[HtmlQ] SIGTERM — progress sync flush: ${n === 'timeout' ? 'timed out' : `${n} write(s)`}`);
    process.exit(0);
  });
}

/** Test hook: drop every pending sync and every submission stamp. */
function _resetProgressSync() {
  for (const p of _progressPending.values()) clearTimeout(p.timer);
  _progressPending.clear();
  _submissionStamp.clear();
}

// ─── Case-level questionnaire progress (what the portal + cockpit show) ──────
//
// Pure. The saved answers are the truth; the Monday number is the fallback for
// a case whose files cannot be read (or a legacy case with none).
//   pct       — average of the members' stored completion when any member has
//               client data, else the Monday value
//   submitted — every member carries submittedAt
//   label     — 'Submitted' | 'In Progress' | 'Not Started'
// "Submitted" is decided by submission, NOT by 100% — the 80% gate is the
// authoritative threshold (a client who cleared it and clicked Submit is done).

function deriveQuestionnaireProgress({ members, mondayPct }) {
  const list      = Array.isArray(members) ? members : [];
  const fallback  = clampPct(mondayPct);
  const anyData   = list.some((m) => m && (m.hasData || m.hasAdditionalData));
  const submitted = list.length > 0 && list.every((m) => m && m.submittedAt);
  let pct = fallback;
  if (anyData) {
    const sum = list.reduce((n, m) => n + clampPct(m && m.completionPct), 0);
    pct = Math.round(sum / list.length);
  }
  const label = submitted ? 'Submitted' : ((anyData || pct > 0) ? 'In Progress' : 'Not Started');
  return { pct, submitted, label, anyData };
}

// ─── Pre-fill: seed questionnaire answers from intake + pre-consult data ───────
//
// Called once per case at Document-Collection-Started (see checklistService),
// the first point where a caseRef exists. Best-effort and NON-blocking: any
// failure logs and returns without touching the questionnaire.
//
// Safety contract:
//   • NEVER overwrite — a form file is seeded only when it is currently empty,
//     so a client who already started (or a re-fired trigger) is never clobbered.
//   • completionPct stays 0 — pre-filled answers must NOT count toward the
//     submit threshold; the client reviews and the form recomputes % live.
//   • Every seeded field carries source:'prefill' so the client shows a
//     "please review" banner and staff can tell it was auto-filled.

/** Read an Intake-subfolder JSON archive by caseRef (post-handoff renamed path). */
async function readIntakeSubfolderArchive({ clientName, caseRef, filename }) {
  try {
    const buf = await oneDrive.readFile({ clientName, caseRef, subfolder: 'Intake', filename });
    if (!buf) return null;
    const obj = JSON.parse(buf.toString('utf8'));
    // Unwrap BOTH archive shapes: intake-submission.json nests under `fields`,
    // pre-consult-submission.json under `answers` — the latter was previously
    // returned as its wrapper, so every pc_* prefill rule silently never fired.
    return (obj && (obj.fields || obj.answers)) || obj || null;
  } catch (err) {
    console.warn(`[Prefill] archive "${filename}" unavailable for ${caseRef}: ${err.message}`);
    return null;
  }
}

/** Turn a {label,value[,section]} pair into a persisted, prefill-tagged field record. */
function toPrefillField(pair) {
  const slug = String(pair.label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return {
    section: pair.section || 'Pre-filled from intake',
    label:   pair.label,
    key:     'prefill__' + slug,   // synthetic, namespaced — never collides with a real DOM key
    value:   pair.value,
    source:  'prefill',
  };
}

/** Seed one form file, but ONLY when it has no data yet. Returns fields written. */
async function seedFormFileIfEmpty({ clientName, caseRef, itemId, formKey, pairs, formFile }) {
  if (!pairs || !pairs.length) return 0;
  const existing = await loadFormData({ clientName, caseRef, formKey });
  if (existing && existing.length) {
    console.log(`[Prefill] ${caseRef}/${formKey} already has data — skipping to avoid overwrite.`);
    return 0;
  }
  const fields = pairs.map(toPrefillField);
  // Record the era: prefill only ever writes into an EMPTY case, so it pins
  // the case to the CURRENT form version explicitly (form versioning).
  await saveFormData({ clientName, caseRef, itemId, formKey, fields, completionPct: 0, formFile });
  return fields.length;
}

/** Best-effort staff note on the Client Master item's Updates tab. */
async function postPrefillNote(itemId, count) {
  try {
    const body = `${count} questionnaire field${count === 1 ? '' : 's'} were pre-filled from the client's intake & pre-consult answers. The client has been asked to review and confirm them.`;
    await mondayApi.query(
      `mutation($itemId: ID!, $body: String!) { create_update(item_id: $itemId, body: $body) { id } }`,
      { itemId: String(itemId), body }
    );
  } catch (err) {
    console.warn(`[Prefill] staff note failed for item ${itemId}: ${err.message}`);
  }
}

/**
 * Seed the questionnaire(s) for a freshly-provisioned case from the client data
 * we already hold. Idempotent and best-effort.
 *
 * @param {{ clientName, caseRef, caseType, caseSubType?, clientMasterItemId? }} p
 * @returns {Promise<{ ok:boolean, seeded?:number, reason?:string }>}
 */
async function seedQuestionnairePrefill({ clientName, caseRef, caseType, caseSubType, clientMasterItemId }) {
  try {
    if (!clientName || !caseRef) return { ok: false, reason: 'missing-args' };

    const formFiles = resolveForm(caseType, caseSubType);
    if (!formFiles) {
      console.log(`[Prefill] No questionnaire form for "${caseType}/${caseSubType || ''}" — skipping ${caseRef}.`);
      return { ok: false, reason: 'no-form' };
    }

    // clientMasterItemId → leadId (one-directional link on the Lead Board), for the lead columns.
    let lead = null;
    if (clientMasterItemId) {
      try { lead = await require('./leadService').findByColumnValue('clientMasterItemId', String(clientMasterItemId)); }
      catch (err) { console.warn(`[Prefill] lead lookup failed for CM ${clientMasterItemId}: ${err.message}`); }
    }

    // Source archives — read by the REAL caseRef (the intake folder was renamed at handoff).
    const intake     = await readIntakeSubfolderArchive({ clientName, caseRef, filename: 'intake-submission.json' });
    const preConsult = await readIntakeSubfolderArchive({ clientName, caseRef, filename: 'pre-consult-submission.json' });

    if (!intake && !preConsult && !lead) {
      console.log(`[Prefill] No source data (intake/pre-consult/lead) for ${caseRef} — nothing to seed.`);
      return { ok: false, reason: 'no-source' };
    }

    // Family members drive embedded-spouse fields + their own per-member forms.
    let members = [];
    try {
      const comp = await require('./compositionAdapter').readForCase(caseRef);
      members = (comp && comp.members) || [];
    } catch (err) {
      console.warn(`[Prefill] composition read failed for ${caseRef}: ${err.message}`);
    }
    const spouse = members.find(m => /spouse/i.test(m.role || '')) || null;

    const ctx = { intake: intake || {}, preConsult: preConsult || {}, lead: lead || {}, spouse };

    let seeded = 0;
    // Principal applicant form. Fresh intake/pre-consult answers win; identity
    // and slow-circumstance values from the client's PREVIOUS application fill
    // only the labels the current sources left empty, in their own clearly
    // marked section (client accounts Phase 4 — best-effort, never blocks).
    let primaryPairs = prefillMap.buildPrimaryFields(ctx);
    const previousCaseRef = String((lead && lead.previousCaseRef) || '').trim();
    if (previousCaseRef && previousCaseRef !== caseRef) {
      try {
        const profile = await require('./clientProfileService').gatherReusableProfile({ sourceCaseRef: previousCaseRef });
        if (profile) {
          const have = new Set(primaryPairs.map((p) => p.label.trim().toLowerCase()));
          const prev = prefillMap.buildPrimaryFieldsFromProfile(profile.identity)
            .filter((p) => !have.has(p.label.trim().toLowerCase()));
          if (prev.length) {
            primaryPairs = [...primaryPairs, ...prev];
            console.log(`[Prefill] ${prev.length} field(s) carried from previous application ${previousCaseRef} for ${caseRef}.`);
          }
        }
      } catch (err) {
        console.warn(`[Prefill] previous-application source failed for ${caseRef} (from ${previousCaseRef}): ${err.message}`);
      }
    }
    seeded += await seedFormFileIfEmpty({
      clientName, caseRef, itemId: clientMasterItemId, formKey: 'primary',
      pairs: primaryPairs, formFile: formFiles.primary,
    });
    // Each accompanying member's own form (thin today; harmless when empty).
    // Derive each member's form key from the CURRENT board — mirroring the key
    // the manifest will use (a generated spouse/child-1 when the board key is
    // blank/malformed) — via the PURE builder, so prefill lands on the section
    // that actually renders. Critically we do NOT persist a manifest here: doing
    // so at DCS would freeze it and drop family added to the board later (the
    // manifest is created lazily from the then-current board on first /q open).
    // manifestExtras and boardExtras come from the SAME board array, same order,
    // so the index join can't misalign.
    const manifest = buildManifestFromBoard(members) || [];
    const manifestExtras = manifest.filter((m) => m.key && m.key !== 'primary');
    const boardExtras = members.filter((m) => ROLE_TO_PORTAL_TYPE[m.role]);
    for (let i = 0; i < boardExtras.length; i++) {
      const m = boardExtras[i];
      const key = (manifestExtras[i] && manifestExtras[i].key) || (m.memberKey || '').trim();
      if (!key || key === 'primary') continue;
      seeded += await seedFormFileIfEmpty({
        clientName, caseRef, itemId: clientMasterItemId, formKey: key,
        pairs: prefillMap.buildMemberFields(m), formFile: formFiles.primary,
      });
    }

    if (seeded > 0 && clientMasterItemId) await postPrefillNote(clientMasterItemId, seeded);
    console.log(`[Prefill] Seeded ${seeded} field(s) across ${1 + boardExtras.length} form(s) for ${caseRef}.`);
    return { ok: true, seeded };
  } catch (err) {
    console.warn(`[Prefill] seed failed for ${caseRef}: ${err.message}`);
    return { ok: false, reason: 'error' };
  }
}

// ─── Member manifest operations ──────────────────────────────────────────────
// Stores the list of members (PA + spouse/child/parent/sibling) for a case.
// File: questionnaire-{caseRef}-members.json in the Questionnaire subfolder.
//
// The manifest is created lazily — if it doesn't exist, the system assumes
// a single "primary" member (the Principal Applicant). When a client adds
// a member via the overview page, the manifest is created/updated.

const MEMBERS_FILENAME_PREFIX = 'questionnaire-members-';

function membersFilename(caseRef) {
  return `${MEMBERS_FILENAME_PREFIX}${caseRef}.json`;
}

/** Default member list when no manifest exists — just the primary applicant. */
function defaultMembers() {
  return [
    { key: 'primary', type: 'Principal Applicant', label: 'Primary Applicant', addedAt: new Date().toISOString() },
  ];
}

/**
 * Human-friendly label for a member type + index.
 * E.g., ('Dependent Child', 2) → 'Child 2', ('Parent', 1) → 'Parent 1'
 */
function memberLabel(memberType, index) {
  const LABEL_MAP = {
    'Spouse / Common-Law Partner': 'Spouse',
    'Dependent Child':             'Child',
    'Sponsor':                     'Sponsor',
    'Worker Spouse':               'Worker Spouse',
    'Parent':                      'Parent',
    'Sibling':                     'Sibling',
  };
  const base = LABEL_MAP[memberType] || memberType;
  return index > 1 ? `${base} ${index}` : base;
}

/**
 * Generate a unique member key from the type + count of existing members of that type.
 * E.g., first child → 'child-1', second child → 'child-2', spouse → 'spouse'
 */
function generateMemberKey(memberType, existingMembers) {
  const KEY_BASE = {
    'Spouse / Common-Law Partner': 'spouse',
    'Dependent Child':             'child',
    'Sponsor':                     'sponsor',
    'Worker Spouse':               'worker-spouse',
    'Parent':                      'parent',
    'Sibling':                     'sibling',
  };
  const base = KEY_BASE[memberType] || memberType.toLowerCase().replace(/[^a-z0-9]+/g, '-');

  // Count how many of this type already exist
  const sameType = existingMembers.filter(m => m.type === memberType);
  const index = sameType.length + 1;

  // For types that typically have only one (spouse, worker-spouse, sponsor), use plain key for the first
  const singletonTypes = ['Spouse / Common-Law Partner', 'Worker Spouse', 'Sponsor'];
  if (singletonTypes.includes(memberType) && index === 1) {
    return base;
  }

  return `${base}-${index}`;
}

// Family Members board role → portal member type (inverse of the adapter's
// MEMBER_TYPE_TO_ROLE). PrincipalApplicant is intentionally absent — the
// manifest always carries its own 'primary' entry.
const ROLE_TO_PORTAL_TYPE = {
  Spouse:         'Spouse / Common-Law Partner',
  DependentChild: 'Dependent Child',
  Sponsor:        'Sponsor',
  WorkerSpouse:   'Worker Spouse',
  Parent:         'Parent',
  Sibling:        'Sibling',
};

// Short-lived cache around board seeding so a single page load (loadMembers +
// getMemberStatuses + per-member reads, all before the manifest write is
// readable back) doesn't hit Monday once per call. Entries: caseRef → { members|null, exp }.
const seedCache = new Map();
const SEED_CACHE_TTL_MS = 60 * 1000;

/**
 * Seed the member manifest from the Family Members board (one-shot).
 *
 * Runs only when a case has NO manifest yet. Intake/staff record the family on
 * the Family Members board (which already drives checklist seeding); this
 * carries that composition over so the client's first questionnaire visit
 * shows every member — not just the Principal Applicant. Board memberKeys
 * ('spouse', 'child-1', …) follow the same convention as generateMemberKey,
 * so keys are reused verbatim when valid. The client can still add/remove
 * members afterwards; the saved manifest remains the working copy.
 *
 * The board outranks resolveMemberTypes here: that list only gates the
 * client-facing "+ Add" menu, while board rows are staff-curated truth.
 *
 * Returns the seeded member list, or null when the board has no extra members
 * (or the read/save failed) — callers then fall back to primary-only.
 */
/**
 * PURE: build the member manifest ([primary, …accompanying]) from a board
 * composition, WITHOUT persisting. The non-primary entries are in board order.
 * Reused by seedMembersFromBoard (which persists) AND by prefill (which must NOT
 * persist — persisting at DCS would freeze the manifest and drop family added to
 * the board later). Returns null when the board has no accompanying members.
 */
const { isPlaceholderName } = require('../utils/memberNames');

function buildManifestFromBoard(boardMembers) {
  const extras = (boardMembers || []).filter((m) => ROLE_TO_PORTAL_TYPE[m.role]);
  if (extras.length === 0) return null;
  const members = defaultMembers();
  const wellFormed = (k) => /^[a-z][a-z0-9-]{0,40}$/.test(k) && k !== 'primary';
  // Every board key is spoken for before any key is generated, so a row
  // without a key never takes a later row's own key (and no two members
  // ever share one).
  const reserved = new Set(extras.map((bm) => (bm.memberKey || '').trim()).filter(wellFormed));
  for (const bm of extras) {
    const type  = ROLE_TO_PORTAL_TYPE[bm.role];
    const count = members.filter((m) => m.type === type).length + 1;
    // Reuse the board's memberKey when it's well-formed and free — it
    // matches generateMemberKey's convention by construction at intake.
    const boardKey = (bm.memberKey || '').trim();
    const keyOk    = wellFormed(boardKey) && !members.some((m) => m.key === boardKey);
    let key = keyOk ? boardKey : generateMemberKey(type, members);
    if (!keyOk) {
      const base = key.replace(/-\d+$/, '');
      for (let n = 1; members.some((m) => m.key === key) || reserved.has(key); n++) key = (n === 1 && base === key) ? `${base}-2` : `${base}-${n}`;
    }
    // Placeholder row names ("Spouse (from intake)", "Child 2 (added by staff)") stay out of labels.
    const name  = (bm.name || '').trim();
    const label = name && !isPlaceholderName(name) ? name : memberLabel(type, count);
    members.push({ key, type, label, addedAt: new Date().toISOString(), source: 'family-board' });
  }
  return members;
}

/**
 * Create the manifest from board rows the CALLER already holds —
 * familyMemberService uses this when no manifest exists yet, BEFORE it picks
 * the new member's key, so a board search that lags Monday by seconds can
 * never persist a list without a member, and every board member has its key
 * first. Writes only when no manifest file exists.
 * @returns {{ members: object[], created: boolean }} created = false when a
 *   list was already there (another writer got in first) — it is returned as is.
 */
async function createManifestFromBoard({ clientName, caseRef, boardMembers }) {
  const existing = await readMembersManifest({ clientName, caseRef });
  if (existing) return { members: existing, created: false };
  const members = buildManifestFromBoard(boardMembers) || defaultMembers();
  await saveMembers({ clientName, caseRef, members });
  return { members, created: true };
}

async function seedMembersFromBoard({ clientName, caseRef }) {
  const cached = seedCache.get(caseRef);
  if (cached && cached.exp > Date.now()) return cached.members;

  let result = null;
  try {
    const compositionAdapter = require('./compositionAdapter'); // lazy: avoid require cycles
    const { members: boardMembers } = await compositionAdapter.readForCase(caseRef);
    const members = buildManifestFromBoard(boardMembers);
    if (members) {
      await saveMembers({ clientName, caseRef, members });
      console.log(`[HtmlQ] Seeded member manifest for ${caseRef} from Family Members board — ${members.length} members (${members.map((m) => m.key).join(', ')})`);
      result = members;
    }
    // Memoise only a real answer. A failed board read must NOT be remembered
    // as "no extra members" for the next minute: a writer that seeds through
    // loadMembers meanwhile (addMember, the sponsor's staff send) would
    // persist a primary-only manifest and drop every other family member.
    seedCache.set(caseRef, { members: result, exp: Date.now() + SEED_CACHE_TTL_MS });
  } catch (err) {
    console.warn(`[HtmlQ] Board seed failed for ${caseRef} (continuing primary-only): ${err.message}`);
  }

  return result;
}

/**
 * The READ half of loadMembers, for callers that must know whether a manifest
 * FILE exists (sponsor onboarding adds its section only to a manifest that is
 * already there — an absent one is seeded from the board later, row and all).
 * Returns the members array when the file exists and is non-empty, null when
 * absent. Never seeds, never writes. A read failure throws with
 * err.transient = true, exactly like loadMembers, so an outage is never
 * mistaken for "no manifest".
 */
async function readMembersManifest({ clientName, caseRef }) {
  let buf;
  try {
    buf = await oneDrive.readFile({
      clientName,
      caseRef,
      subfolder: QUESTIONNAIRE_SUBFOLDER,
      filename:  membersFilename(caseRef),
    });
  } catch (err) {
    console.error(`[HtmlQ] readMembersManifest read failed for ${caseRef}: ${err.message}`);
    err.transient = true;
    throw err;
  }
  if (!buf) return null;
  const data = JSON.parse(buf.toString('utf8'));
  return (Array.isArray(data.members) && data.members.length > 0) ? data.members : null;
}

/**
 * Load the member manifest for a case.
 * Returns an array of { key, type, label, addedAt, submittedAt? } objects.
 * If no manifest exists, it is seeded from the Family Members board; when the
 * board has no family rows either, returns the default single-member list.
 */
async function loadMembers({ clientName, caseRef }) {
  // Seed/default ONLY when the manifest file is genuinely absent (readFile
  // returns null on 404). A transient read failure must THROW: several
  // callers (addMember, removeMember, markMemberSubmitted, seedMembersFrom-
  // Board itself) follow loadMembers with saveMembers, so presenting an
  // outage as "no manifest" lets a board-derived rebuild wholesale-REPLACE
  // the real manifest — erasing portal-added members and every submittedAt
  // stamp. Same class as the loadFormData fix (2026-08-21 Graph outage).
  let buf;
  try {
    buf = await oneDrive.readFile({
      clientName,
      caseRef,
      subfolder: QUESTIONNAIRE_SUBFOLDER,
      filename:  membersFilename(caseRef),
    });
  } catch (err) {
    console.error(`[HtmlQ] loadMembers read failed for ${caseRef}: ${err.message}`);
    err.transient = true;
    throw err;
  }
  if (buf) {
    // Corrupt JSON also throws (recoverable via OneDrive versions) rather
    // than reading as "no manifest" and getting overwritten.
    const data = JSON.parse(buf.toString('utf8'));
    if (Array.isArray(data.members) && data.members.length > 0) {
      return data.members;
    }
  }

  const seeded = await seedMembersFromBoard({ clientName, caseRef });
  if (seeded) return seeded;

  return defaultMembers();
}

/**
 * Save the member manifest to OneDrive.
 */
async function saveMembers({ clientName, caseRef, members }) {
  seedCache.delete(caseRef); // manifest is changing — drop any cached seed result
  const content = JSON.stringify({ members, updatedAt: new Date().toISOString() }, null, 2);
  const buffer  = Buffer.from(content, 'utf8');

  await oneDrive.ensureClientFolder({ clientName, caseRef });
  await oneDrive.uploadFile({
    clientName,
    caseRef,
    category: QUESTIONNAIRE_SUBFOLDER,
    filename: membersFilename(caseRef),
    buffer,
    mimeType: 'application/json',
  });

  console.log(`[HtmlQ] Saved member manifest for ${caseRef} — ${members.length} members`);
}

/**
 * Add a new member to the case manifest.
 *
 * @param {{ clientName, caseRef, memberType, label? }} params
 *   memberType: one of the MEMBER_TYPE constants from questionnaireFormMap
 *   label:      optional section heading (the sponsor's real name); default
 *               is the generic "Spouse" / "Sponsor" / "Child 2" label
 * @returns {{ key, type, label }} The newly added member
 */
async function addMember({ clientName, caseRef, memberType, label: labelIn, key: keyIn }) {
  const members = await loadMembers({ clientName, caseRef });

  // Validate: don't allow duplicate singletons (spouse, worker-spouse, sponsor)
  const singletonTypes = ['Spouse / Common-Law Partner', 'Worker Spouse', 'Sponsor'];
  if (singletonTypes.includes(memberType)) {
    const existing = members.find(m => m.type === memberType);
    if (existing) {
      throw new Error(`A ${memberType.split(' / ')[0]} has already been added to this case.`);
    }
  }

  // An explicit key (the Family Members row's, chosen across board + manifest
  // by familyMemberService) keeps the two in step; it must be well-formed and free.
  const wanted = String(keyIn || '').trim();
  if (wanted && !(/^[a-z][a-z0-9-]{0,40}$/.test(wanted) && wanted !== 'primary')) throw new Error(`Invalid member key "${wanted}".`);
  if (wanted && members.some((m) => m.key === wanted)) throw new Error(`Member key "${wanted}" is already used on this case.`);
  const key   = wanted || generateMemberKey(memberType, members);
  const count = members.filter(m => m.type === memberType).length + 1;
  const label = (typeof labelIn === 'string' && labelIn.trim()) ? labelIn.trim() : memberLabel(memberType, count);

  const newMember = {
    key,
    type:    memberType,
    label,
    addedAt: new Date().toISOString(),
  };

  members.push(newMember);
  await saveMembers({ clientName, caseRef, members });

  console.log(`[HtmlQ] Added member "${label}" (${key}) for ${caseRef}`);
  return newMember;
}

/**
 * Remove a member from the case manifest.
 * Only allowed if the member hasn't submitted their questionnaire yet.
 *
 * @param {{ clientName, caseRef, memberKey }} params
 * @returns {boolean} true if removed, false if not found
 */
async function removeMember({ clientName, caseRef, memberKey }) {
  if (memberKey === 'primary') {
    throw new Error('The Primary Applicant cannot be removed.');
  }

  const members = await loadMembers({ clientName, caseRef });
  const idx     = members.findIndex(m => m.key === memberKey);

  if (idx === -1) {
    throw new Error('Member not found.');
  }

  const member = members[idx];

  // Check if the member has already submitted (check if form data file exists with submission flag)
  if (member.submittedAt) {
    throw new Error(`Cannot remove "${member.label}" — their questionnaire has already been submitted.`);
  }

  members.splice(idx, 1);
  await saveMembers({ clientName, caseRef, members });

  console.log(`[HtmlQ] Removed member "${member.label}" (${memberKey}) from ${caseRef}`);
  return true;
}

/**
 * Get the completion status for each member by checking if their form data files exist.
 * Returns the members array with added `status` and `completionPct` fields.
 *
 * @param {{ clientName, caseRef, members, formFiles }} params
 *   formFiles: { primary, additional? } from resolveForm()
 * @returns {Array} members with status info
 */
// A CLIENT answer — the DCS pre-fill seed (source:'prefill' / prefill__ keys)
// is not the client starting their questionnaire.
const isPrefillField  = (f) => Boolean(f) && (f.source === 'prefill' || String(f.key || '').startsWith('prefill__'));
const isClientAnswer  = (f) => Boolean(f) && !isPrefillField(f) && String(f.value == null ? '' : f.value).trim() !== '';

async function getMemberStatuses({ clientName, caseRef, members, formFiles }) {
  // Members are independent — read them in parallel (a portal load used to
  // pay N sequential round-trips here).
  return Promise.all((members || []).map(async (member) => {
    const addKey = `${member.key}-additional`;
    const [primaryFile, additionalFile] = await Promise.all([
      loadFormFileMeta({ clientName, caseRef, formKey: member.key }),
      formFiles?.additional ? loadFormFileMeta({ clientName, caseRef, formKey: addKey }) : Promise.resolve(null),
    ]);
    // Pre-fix statutory placeholder pairs are not client answers.
    const hasData           = stripLegacyStatutoryPairs(primaryFile.fields).fields.some(isClientAnswer);
    const hasAdditionalData = !!additionalFile && stripLegacyStatutoryPairs(additionalFile.fields).fields.some(isClientAnswer);

    let status = 'Not Started';
    if (member.submittedAt) status = 'Submitted';
    else if (hasData || hasAdditionalData) status = 'In Progress';

    // Member completion: the stored % of the primary form; a dual-form member
    // averages the two files once the client has STARTED the additional form
    // (each engine page computes its own %). An additional form with no
    // client answers is "not applicable yet" — the primary form's submission
    // is the questionnaire submission (the stage gate has always fired on it),
    // so it must not halve the number.
    let completionPct = primaryFile.completionPct;
    if (hasAdditionalData) completionPct = Math.round((completionPct + additionalFile.completionPct) / 2);

    return { ...member, status, hasData, hasAdditionalData, completionPct };
  }));
}

/**
 * Saved fields + stored completion % for one form file. Transient read errors
 * propagate (same contract as loadFormData — an outage must not look empty).
 */
async function loadFormFileMeta({ clientName, caseRef, formKey }) {
  let buf;
  try {
    buf = await oneDrive.readFile({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: dataFilename(caseRef, formKey) });
  } catch (err) {
    console.error(`[HtmlQ] loadFormFileMeta failed for ${caseRef}/${formKey}:`, err.message);
    err.transient = true;
    throw err;
  }
  if (buf) {
    let obj = null;
    try { obj = JSON.parse(buf.toString('utf8')); } catch (_) { obj = null; }
    if (Array.isArray(obj)) return { fields: obj, completionPct: 0 };          // legacy plain array
    if (obj) return { fields: Array.isArray(obj.fields) ? obj.fields : [], completionPct: clampPct(obj.completionPct) };
    return { fields: [], completionPct: 0 };
  }
  // No JSON yet — legacy CSV era, or nothing saved at all.
  let csvBuf;
  try {
    csvBuf = await oneDrive.readFile({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: csvFilename(caseRef, formKey) });
  } catch (err) {
    console.error(`[HtmlQ] loadFormFileMeta (csv) failed for ${caseRef}/${formKey}:`, err.message);
    err.transient = true;
    throw err;
  }
  return { fields: csvBuf ? parseCsvLegacy(csvBuf.toString('utf8')) : [], completionPct: 0 };
}

/**
 * Mark a member as submitted in the manifest (sets submittedAt timestamp).
 */
async function markMemberSubmitted({ clientName, caseRef, memberKey }) {
  const members = await loadMembers({ clientName, caseRef });
  const member  = members.find(m => m.key === memberKey);
  if (member) {
    member.submittedAt = new Date().toISOString();
    await saveMembers({ clientName, caseRef, members });
  }
}

/**
 * Mark a questionnaire form as submitted.
 * Updates Q readiness on Monday.com, posts an audit comment, and
 * triggers stage gates if the completion threshold has been crossed.
 *
 * @param {{ itemId, caseRef, caseType, formKey, formLabel, completionPct }} params
 *   caseType is required for threshold lookup and stage gate calls.
 */
async function markSubmitted({ itemId, caseRef, caseType, caseSubType = '', formKey, formLabel, completionPct, clientName, formFiles }) {
  const pct = Math.round(completionPct);

  // ── Step 0: Extract member key from formKey ───────────────────────────────
  // formKey can be 'primary', 'spouse', 'child-1', 'spouse-additional', etc.
  // The member key is the part before '-additional' (if present).
  const memberKey = formKey.replace(/-additional$/, '');

  // ── Step 1: Mark member as submitted in manifest (if multi-member) ────────
  let members = null;
  let memberLabel = '';
  if (clientName) {
    try {
      await markMemberSubmitted({ clientName, caseRef, memberKey });
      // named for the case in the note (a Super Visa's "Second parent")
      members = require('../utils/familyRoleLabels').decorateMembers(caseType, await loadMembers({ clientName, caseRef }), caseSubType);
      const member = members.find(m => m.key === memberKey);
      memberLabel = member?.label || '';
    } catch (err) {
      // A transient storage failure means the submission was NOT recorded
      // (no submittedAt stamp): surface it — the route answers 503 "try
      // again" and the client re-submits — instead of telling the client
      // "submitted" while nothing durable says so.
      if (err.transient) throw err;
      console.warn(`[HtmlQ] Could not update member manifest for ${caseRef}/${memberKey}: ${err.message}`);
    }
  }

  // ── Step 2: Calculate aggregate Q readiness across all members ─────────────
  // If there are multiple members, aggregate = average of all members' pct.
  // Each member's pct comes from their most recent submission.
  // For single-member cases, aggregate = this submission's pct (backward compatible).
  let aggregatePct = pct;
  let totalMembers = 1;
  let submittedCount = 1;
  // A single-member submission IS done: /submit already enforced the 80%
  // gate, and the gate — not 100% — is the authoritative threshold (the same
  // rule the multi-member branch below has used since 2a4a687; the single-
  // member initialiser was left at pct >= 100, which parked 87 submitted
  // questionnaires on "Working on it" — Gauri, 2026-09-04, point 01).
  // Only when the manifest could actually be read: a transient OneDrive
  // failure in Step 1 leaves `members` null, and claiming Done then would
  // let a family case advance on one member's submission.
  let allDone = members !== null;

  if (members && members.length > 1) {
    // Count submitted members and average their completion
    let totalPct = 0;
    submittedCount = 0;
    totalMembers = members.length;

    for (const m of members) {
      if (m.submittedAt) {
        submittedCount++;
        // For the member we just submitted, use the current pct
        if (m.key === memberKey) {
          totalPct += pct;
        } else {
          // For other submitted members, assume 100% (they were submitted previously)
          totalPct += 100;
        }
      }
      // Non-submitted members contribute 0%
    }

    aggregatePct = totalMembers > 0 ? Math.round(totalPct / totalMembers) : pct;
    // Q Completion Status flips to "Done" once every member has submitted.
    // We do NOT require 100% completion — the 80% submission gate is the
    // authoritative threshold. If a client passed the gate and clicked
    // Submit, they're done from their side; staff sees the actual % in the
    // Q Readiness column for further context. Previously this required
    // pct >= 100, which left cases stuck at "Working on it" even after
    // a legitimate partial submission (e.g. 2026-OSS-003 at 86%).
    allDone = submittedCount >= totalMembers;
  }

  // ── Step 3: Update Q Readiness and Q Completion Status on Monday.com ──────
  // The board % is the same case-level formula the portal/cockpit/save-sync
  // use (every member's saved file), falling back to this submission's
  // aggregate when the files cannot be read.
  noteSubmission(itemId);   // cancels a pending pre-submit sync; invalidates queued ones
  await withItemWriteLock(itemId, async () => {
    aggregatePct = (await module.exports.resolveCasePct({ clientName, caseRef, formFiles, fallbackPct: aggregatePct })).pct;
    await mondayApi.query(
      `mutation($boardId: ID!, $itemId: ID!, $cols: JSON!) {
         change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $cols) { id }
       }`,
      {
        boardId: String(clientMasterBoardId),
        itemId:  String(itemId),
        cols:    JSON.stringify({
          [CM.qReadiness]:        aggregatePct,
          [CM.qCompletionStatus]: { label: allDone ? 'Done' : 'Working on it' },
        }),
      }
    );
  });

  // ── Step 4: Audit comment with staff review link ───────────────────────────
  const label       = formLabel ? `"${formLabel}"` : `(${formKey})`;
  const submittedAt = new Date().toLocaleString('en-CA', { timeZone: 'America/Toronto', hour12: true });
  const reviewUrl   = `${BASE_URL}/q/${encodeURIComponent(caseRef)}/review?formKey=${encodeURIComponent(formKey)}`;

  const memberNote  = memberLabel && memberLabel !== 'Primary Applicant'
    ? `\nMember: ${memberLabel}`
    : '';
  const progressNote = totalMembers > 1
    ? `\nProgress: ${submittedCount} of ${totalMembers} members submitted (aggregate Q readiness: ${aggregatePct}%)`
    : '';

  const comment = `📋 Questionnaire Submitted\n\nForm: ${label}${memberNote}\nCase: ${caseRef}\nCompletion: ${pct}%${progressNote}\nSubmitted: ${submittedAt} (Toronto)\n\nData saved to client OneDrive folder.\n\n🔍 Staff Review Link:\n${reviewUrl}`;

  await mondayApi.query(
    `mutation($itemId: ID!, $body: String!) {
       create_update(item_id: $itemId, body: $body) { id }
     }`,
    { itemId: String(itemId), body: comment }
  );

  console.log(`[HtmlQ] Marked submitted — ${caseRef}/${formKey} at ${pct}% (aggregate: ${aggregatePct}%, ${submittedCount}/${totalMembers} members)`);

  // ── Step 5: Stage gate check ───────────────────────────────────────────────
  // Fire-and-forget: errors here must not block the submit response to the client.
  checkStageGate({ itemId, caseRef, caseType, qPct: aggregatePct, qSubmitted: allDone }).catch((err) =>
    console.error(`[HtmlQ] Stage gate check failed for ${caseRef}:`, err.message)
  );

  // ── Step 6: Generate submission PDF ───────────────────────────────────────
  // Fire-and-forget: PDF is a byproduct — JSON is the source of truth.
  if (clientName) {
    generateAndSaveSubmissionPdf({
      clientName,
      caseRef,
      formKey,
      formLabel,
      memberLabel,
      completionPct: pct,
      submittedAt:   new Date().toISOString(),
    }).catch((err) =>
      console.warn(`[HtmlQ] PDF generation failed for ${caseRef}/${formKey}: ${err.message}`)
    );
  }
}

/**
 * Batch-submit multiple members at once.
 * Saves each member's data, marks all submitted in the manifest, then posts
 * a SINGLE audit comment covering all members — so the case officer gets one
 * notification instead of N separate ones.
 *
 * @param {{ itemId, caseRef, caseType, formLabel, clientName, memberSubmissions }} params
 *   memberSubmissions: [{ formKey, fields, completionPct }]
 */
async function markAllSubmitted({ itemId, caseRef, caseType, caseSubType = '', formLabel, clientName, memberSubmissions, formFiles }) {
  // ── Step 1: Mark all members submitted in the manifest ────────────────────
  const perMember = [];
  for (const sub of memberSubmissions) {
    const memberKey = sub.formKey.replace(/-additional$/, '');
    const pct = Math.round(sub.completionPct);
    try {
      await markMemberSubmitted({ clientName, caseRef, memberKey });
    } catch (err) {
      console.warn(`[HtmlQ] Could not mark member ${memberKey} submitted: ${err.message}`);
    }
    perMember.push({ memberKey, formKey: sub.formKey, pct });
  }

  // ── Step 2: Re-load manifest and calculate aggregate readiness ────────────
  let members = [];
  try {
    members = require('../utils/familyRoleLabels').decorateMembers(caseType, await loadMembers({ clientName, caseRef }), caseSubType);   // named for the case in the note
  } catch (err) {
    console.warn(`[HtmlQ] Could not load members for ${caseRef}: ${err.message}`);
  }

  const totalMembers = members.length || perMember.length;
  let submittedCount = 0;
  let totalPct = 0;

  // Build a pct lookup from current submissions
  const pctMap = {};
  for (const pm of perMember) pctMap[pm.memberKey] = pm.pct;

  for (const m of members) {
    if (m.submittedAt) {
      submittedCount++;
      totalPct += pctMap[m.key] !== undefined ? pctMap[m.key] : 100;
    }
  }

  const aggregatePct = totalMembers > 0 ? Math.round(totalPct / totalMembers) : 0;
  // Q Completion Status flips to "Done" when every member has submitted.
  // We don't require pm.pct >= 100 -- the 80% gate is the authoritative
  // submission threshold; once they've cleared it and clicked Submit,
  // they're done. The Q Readiness column still shows the actual %.
  const allDone = submittedCount >= totalMembers;

  // ── Step 3: Update Monday.com Q readiness (one write) ─────────────────────
  // Same case-level formula as the portal/cockpit/save-sync; this batch's
  // aggregate is the fallback when the files cannot be read.
  noteSubmission(itemId);   // cancels a pending pre-submit sync; invalidates queued ones
  let boardPct = aggregatePct;
  await withItemWriteLock(itemId, async () => {
    boardPct = (await module.exports.resolveCasePct({ clientName, caseRef, formFiles, fallbackPct: aggregatePct })).pct;
    await mondayApi.query(
      `mutation($boardId: ID!, $itemId: ID!, $cols: JSON!) {
         change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $cols) { id }
       }`,
      {
        boardId: String(clientMasterBoardId),
        itemId:  String(itemId),
        cols:    JSON.stringify({
          [CM.qReadiness]:        boardPct,
          [CM.qCompletionStatus]: { label: allDone ? 'Done' : 'Working on it' },
        }),
      }
    );
  });

  // ── Step 4: Post ONE audit comment covering all members ───────────────────
  const submittedAt = new Date().toLocaleString('en-CA', { timeZone: 'America/Toronto', hour12: true });
  const label       = formLabel ? `"${formLabel}"` : 'Questionnaire';
  const reviewUrl   = `${BASE_URL}/q/${encodeURIComponent(caseRef)}/review?formKey=primary`;

  const memberLines = perMember.map(pm => {
    const member = members.find(m => m.key === pm.memberKey);
    const memberLabel = member?.label || pm.memberKey;
    return `  • ${memberLabel}: ${pm.pct}%`;
  }).join('\n');

  const comment = `📋 Questionnaire Submitted (${perMember.length} member${perMember.length > 1 ? 's' : ''})\n\nForm: ${label}\nCase: ${caseRef}\n\nMembers submitted:\n${memberLines}\n\nAggregate Q readiness: ${aggregatePct}% (${submittedCount} of ${totalMembers} members)\nSubmitted: ${submittedAt} (Toronto)\n\nData saved to client OneDrive folder.\n\n🔍 Staff Review Link:\n${reviewUrl}`;

  await mondayApi.query(
    `mutation($itemId: ID!, $body: String!) {
       create_update(item_id: $itemId, body: $body) { id }
     }`,
    { itemId: String(itemId), body: comment }
  );

  console.log(`[HtmlQ] Batch submitted — ${caseRef} — ${perMember.length} member(s) (aggregate: ${aggregatePct}%, board: ${boardPct}%, ${submittedCount}/${totalMembers})`);

  // ── Step 5: Stage gate check — on the number the board holds ─────────────
  checkStageGate({ itemId, caseRef, caseType, qPct: boardPct, qSubmitted: allDone }).catch((err) =>
    console.error(`[HtmlQ] Stage gate check failed for ${caseRef}:`, err.message)
  );

  // ── Step 6: Generate one PDF per submitted member (fire-and-forget) ───────
  // Each member has its own JSON file → one PDF per member. Failures are
  // isolated so one member's PDF trouble doesn't affect the others.
  const submittedAtIso = new Date().toISOString();
  for (const pm of perMember) {
    const member       = members.find(m => m.key === pm.memberKey);
    const memberLabel2 = member?.label || pm.memberKey;
    generateAndSaveSubmissionPdf({
      clientName,
      caseRef,
      formKey:       pm.formKey,
      formLabel,
      memberLabel:   memberLabel2,
      completionPct: pm.pct,
      submittedAt:   submittedAtIso,
    }).catch((err) =>
      console.warn(`[HtmlQ] PDF generation failed for ${caseRef}/${pm.formKey}: ${err.message}`)
    );
  }
}

/**
 * Check whether the form submission has crossed the readiness threshold
 * and fire the appropriate stage gate if so.
 *
 * Reads the current case stage, doc readiness, and automation lock from Monday
 * so it can make the same decision the daily readiness scan would make.
 */
async function checkStageGate({ itemId, caseRef, caseType, qPct, qSubmitted = false }) {
  // Q Readiness now moves on every client SAVE (progress sync), so the % alone
  // no longer proves the questionnaire is finished — a gate needs a submitted
  // questionnaire as well (same rule as caseReadinessService.writeToCaseMaster).
  if (!qSubmitted) {
    console.log(`[HtmlQ] Stage gate skipped — questionnaire not fully submitted for ${caseRef} (Q:${qPct}%)`);
    return;
  }
  // Fetch current case state — we need stage, doc readiness, and automation lock
  const data = await mondayApi.query(
    `query($itemId: ID!) {
       items(ids: [$itemId]) {
         column_values(ids: [
           "${CM.caseStage}", "${CM.docReadiness}",
           "${CM.blockingDocCount}", "${CM.automationLock}"
         ]) { id text }
       }
     }`,
    { itemId: String(itemId) }
  );

  const cols        = data?.items?.[0]?.column_values || [];
  const col         = (id) => cols.find(c => c.id === id)?.text?.trim() || '';
  const stage       = col(CM.caseStage);
  const docPct      = parseFloat(col(CM.docReadiness)) || 0;
  const blockingDoc = parseInt(col(CM.blockingDocCount), 10) || 0;
  const locked      = col(CM.automationLock) === 'Yes';

  if (locked) {
    console.log(`[HtmlQ] Stage gate skipped — automation locked for ${caseRef}`);
    return;
  }

  // Only eligible stages can advance via stage gates
  const eligibleStages = new Set(['Document Collection Started', 'Internal Review']);
  if (!eligibleStages.has(stage)) {
    console.log(`[HtmlQ] Stage gate skipped — stage "${stage}" not eligible for ${caseRef}`);
    return;
  }

  // Load the SLA threshold for this case type (cached, ~30-min TTL)
  const thresholds    = await loadThresholds();
  const minThreshold  = thresholds[caseType] || 80;

  // Mirror the daily scan logic exactly: blocking docs prevent gate advancement
  const thresholdMet  = qPct >= minThreshold && docPct >= minThreshold && blockingDoc === 0;
  const fullyComplete = qPct >= 100 && docPct >= 100 && blockingDoc === 0;

  console.log(
    `[HtmlQ] Stage gate check — ${caseRef} | Q:${qPct}% Doc:${docPct}% ` +
    `BlockingDocs:${blockingDoc} Threshold:${minThreshold}% Stage:"${stage}" | ` +
    (fullyComplete ? 'FULLY COMPLETE' : thresholdMet ? 'THRESHOLD MET' : 'below threshold / blocking')
  );

  if (fullyComplete && stage === 'Internal Review') {
    stageGateService.onFullyComplete({ masterItemId: itemId, caseRef, caseType })
      .catch(err => console.error(`[HtmlQ] onFullyComplete failed for ${caseRef}:`, err.message));
    return;
  }

  if (thresholdMet && stage === 'Document Collection Started') {
    stageGateService.onThresholdMet({ masterItemId: itemId, caseRef, caseType })
      .catch(err => console.error(`[HtmlQ] onThresholdMet failed for ${caseRef}:`, err.message));
  }
}

/**
 * The bottom bar on narrow screens (phones, small tablets) — 2026-12-01.
 *
 * The bar (#tdot-toolbar) was one unbreakable row that needs about 890 px:
 * on a phone "Save Progress" and "Submit Questionnaire" sat off the right
 * edge and could not be reached. Below TOOLBAR_NARROW_MAX_PX the bar wraps:
 * progress on top, then the saved/failed message and the lock hint, then the
 * two buttons — always together, in the #tdot-btns group (at least 44 px
 * tall; side by side on a phone, their words may wrap). The page's bottom padding follows the bar's REAL height through the
 * --tdot-bar-h variable, which TOOLBAR_SPACE_JS keeps up to date.
 *
 * Everything sits inside "screen and (max-width …)" media queries, so from
 * 1000 px up — and on paper (Ctrl+P), whatever the window width — the bar is
 * byte-for-byte the old one. On a phone-width window that is also very short
 * (the on-screen keyboard shrank the page, or split screen) the two yellow
 * top bars stop sticking and scroll with the page, so their Reload / Refresh
 * button can always be scrolled clear of the bottom bar. Injected at serve time — no form file is
 * touched. Pure strings (no backslashes, no backticks): safe inside the
 * engine's template literal.
 */
const TOOLBAR_NARROW_MAX_PX = 999;
const TOOLBAR_NARROW_CSS = [
  '@media screen and (max-width: ' + TOOLBAR_NARROW_MAX_PX + 'px) {',
  '  #tdot-toolbar {',
  '    flex-wrap: wrap; gap: 6px 12px; box-sizing: border-box; max-width: 100vw;',
  '    padding: 8px 12px;',
  '    padding-left: max(12px, env(safe-area-inset-left, 0px));',
  '    padding-right: max(12px, env(safe-area-inset-right, 0px));',
  '    padding-bottom: calc(8px + env(safe-area-inset-bottom, 0px));',
  '  }',
  '  #tdot-toolbar > div:first-child { flex: 1 1 auto; min-width: 0; }',
  '  #tdot-progress { white-space: normal; overflow-wrap: anywhere; }',
  '  #tdot-actions { flex: 1 1 auto; flex-wrap: wrap; justify-content: flex-end; gap: 6px 10px; min-width: 0; max-width: 100%; }',
  '  #tdot-saved-msg { min-width: 0; flex: 0 1 auto; overflow-wrap: anywhere; line-height: 1.35; }',
  '  #tdot-saved-msg:empty, #tdot-gate-hint:empty { display: none; }',
  '  .tdot-gate-hint { white-space: normal; flex: 0 1 auto; padding-right: 0; overflow-wrap: anywhere; line-height: 1.35; }',
  '  #tdot-btns { display: flex; gap: 10px; align-items: center; flex: 0 0 auto; max-width: 100%; min-width: 0; }',
  '  #tdot-toolbar .tdot-btn { min-height: 44px; flex: 0 0 auto; box-sizing: border-box; }',
  '  body { padding-bottom: calc(var(--tdot-bar-h, 150px) + 16px) !important; }',
  '  html { scroll-padding-bottom: calc(var(--tdot-bar-h, 150px) + 16px); }',
  '  .mm-toast { bottom: calc(var(--tdot-bar-h, 150px) + 12px); max-width: calc(100vw - 32px); box-sizing: border-box; }',
  '  #tdot-stale-edition-banner, #tdot-load-failed-banner { flex-wrap: wrap !important; }',
  '  #tdot-stale-edition-banner > div:first-child, #tdot-load-failed-banner > div:nth-child(2) { flex: 1 1 200px; min-width: 0; }',
  '  #tdot-stale-edition-banner > button, #tdot-load-failed-banner > button { margin-left: 0 !important; min-height: 44px; }',
  '}',
  '@media screen and (max-width: 600px) {',
  '  #tdot-saved-msg, .tdot-gate-hint { flex: 1 1 100%; text-align: left; }',
  '  #tdot-btns { flex: 1 1 100%; }',
  '  #tdot-toolbar .tdot-btn { flex: 1 1 0; min-width: 0; white-space: normal; padding: 6px 10px; line-height: 1.2; }',
  '}',
  '@media screen and (max-width: 600px) and (max-height: 420px) {',
  '  #tdot-stale-edition-banner, #tdot-load-failed-banner { position: static !important; }',
  '}',
].join('\n');

/**
 * Keeps --tdot-bar-h (on <html>) equal to the bar's real height, so the page
 * padding in TOOLBAR_NARROW_CSS always clears the bar — also when the bar
 * grows or shrinks (the lock hint goes, a saved/failed message shows, the
 * phone is turned). The variable is only READ inside the narrow media query,
 * and on a wide screen it is not even set. Never throws: a page without the bar, or a
 * browser without ResizeObserver, simply keeps the CSS fallback / a slow poll.
 */
const TOOLBAR_SPACE_JS = [
  '  /* ── Narrow screens: the page padding follows the bar height ── */',
  '  function syncToolbarSpace() {',
  '    try {',
  '      var bar = document.getElementById("tdot-toolbar");',
  '      if (!bar || !bar.getBoundingClientRect) return;',
  '      var root = document.documentElement;',
  '      if (!root || !root.style || !root.style.setProperty) return;',
  '      /* Wide screen: leave nothing behind — the page is exactly the old one. */',
  '      if (typeof window !== "undefined" && window.matchMedia && !window.matchMedia("(max-width: ' + TOOLBAR_NARROW_MAX_PX + 'px)").matches) {',
  '        if (root.style.removeProperty) root.style.removeProperty("--tdot-bar-h");',
  '        return;',
  '      }',
  '      var h = Math.ceil(bar.getBoundingClientRect().height);',
  '      if (h > 0) root.style.setProperty("--tdot-bar-h", h + "px");',
  '    } catch (e) { /* layout not available — the CSS fallback stays */ }',
  '  }',
  '  function watchToolbarSpace() {',
  '    try {',
  '      syncToolbarSpace();',
  '      var bar = document.getElementById("tdot-toolbar");',
  '      if (bar && typeof ResizeObserver === "function") {',
  '        new ResizeObserver(syncToolbarSpace).observe(bar);',
  '      } else if (typeof setInterval === "function") {',
  '        setInterval(syncToolbarSpace, 1000);',
  '      }',
  '      if (typeof window !== "undefined" && window.addEventListener) {',
  '        window.addEventListener("resize", syncToolbarSpace);',
  '        window.addEventListener("orientationchange", syncToolbarSpace);',
  '      }',
  '    } catch (e) { /* the CSS fallback stays */ }',
  '  }',
].join('\n');

// ─── Injection script builder ─────────────────────────────────────────────────

/**
 * Build the <style> + <script> block that is injected before </body> in each HTML form.
 *
 * The injected script adds a floating toolbar (save / submit / progress) and
 * handles all data persistence via the /q/:caseRef API endpoints.
 *
 * @param {{ caseRef, token, formKey, formTitle, hasAdditionalForm, overviewUrl }} params
 * @returns {string}  HTML string ready to splice into the form HTML
 */
function buildInjectionScript({ caseRef, token, formKey, formTitle, hasAdditionalForm, overviewUrl, memberLabel, members, allowedMemberTypes, otherFormUrl, otherFormTitle, isAdditionalForm, formKeySuffix, formFile }) {
  // "isMultiMember" means the case ACTUALLY has 2+ members in the manifest,
  // not merely that the case-type supports adding family members. The
  // previous `length > 0` definition treated every member-capable case
  // (which is most case types) as multi-member, causing setupMultiMemberDOM
  // to run on every single-applicant case and destructively remove top-level
  // accordion sections that weren't actually family-member templates — the
  // VRE / F12 bug where sections 2–4 disappeared from the client form.
  const isMultiMember = Array.isArray(members) && members.length > 1;

  // Whether this case-type supports adding family members at all. Used to
  // (1) include the multi-member CSS bundle for the "+ Add Family Member"
  // button styles, and (2) render the standalone button on single-applicant
  // pages where setupMultiMemberDOM does NOT run but the client may still
  // want to upgrade the case to multi-applicant.
  const canHaveMembers = Array.isArray(allowedMemberTypes) && allowedMemberTypes.length > 0;
  return `
<!-- TDOT Dynamic Questionnaire — injected by server -->
<style>
${FULL_WIDTH_CSS}
${WRAP_CELLS_CSS}
#tdot-toolbar {
  position: fixed; bottom: 0; left: 0; right: 0;
  background: #0B1D32; color: #fff;
  display: flex; align-items: center; justify-content: space-between;
  padding: 10px 24px; z-index: 9999;
  box-shadow: 0 -3px 16px rgba(0,0,0,0.25);
  border-top: 3px solid #C9A84C;
  font-family: 'Segoe UI', Arial, sans-serif; font-size: 13px;
  gap: 12px;
}
#tdot-progress { color: rgba(255,255,255,0.75); white-space: nowrap; }
#tdot-actions  { display: flex; gap: 10px; align-items: center; flex-shrink: 0; }
#tdot-saved-msg { font-size: 12px; color: #C9A84C; min-width: 100px; text-align: right; }
.tdot-gate-hint { font-size: 11px; color: #FCD34D; font-weight: 500; white-space: nowrap; padding-right: 4px; letter-spacing: 0.01em; }
.tdot-btn {
  padding: 7px 16px; border: none; border-radius: 6px;
  font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap;
  transition: background 0.15s;
}
.tdot-btn-save   { background: #FFFFFF; color: #0B1D32; border: 1px solid rgba(255,255,255,0.3); }
.tdot-btn-save:hover   { background: #F4F0E6; }
.tdot-btn-submit { background: #8B0000; color: #fff; }
.tdot-btn-submit:hover { background: #6B0000; }
.tdot-btn:disabled { opacity: 0.45; cursor: not-allowed; }
#tdot-btns { display: contents; }
body { padding-bottom: 68px !important; background: #FAF8F4 !important; }
${(isMultiMember || canHaveMembers) ? `
/* ── Multi-member mode (and add-member button on single-applicant pages) ── */
.mm-section-badge {
  display: inline-flex; align-items: center; gap: 6px;
  background: rgba(255,255,255,0.18); padding: 4px 14px;
  border-radius: 6px; font-size: 13px; font-weight: 700;
  letter-spacing: 0.02em; color: #fff; margin-left: 6px;
}
.mm-remove-btn {
  position: absolute; top: 12px; right: 16px; z-index: 5;
  background: rgba(255,255,255,0.12); border: 1px solid rgba(255,255,255,0.25);
  border-radius: 6px; width: 30px; height: 30px; cursor: pointer;
  font-size: 16px; color: rgba(255,255,255,0.7);
  display: flex; align-items: center; justify-content: center;
  transition: all 0.15s;
}
.mm-remove-btn:hover { background: #dc2626; border-color: #dc2626; color: #fff; }
.mm-add-area {
  max-width: 900px; margin: 24px auto 80px; text-align: center;
}
.mm-add-btn {
  padding: 14px 32px; background: #fff; border: 2px dashed #cbd5e1;
  border-radius: 12px; font-size: 15px; font-weight: 600; color: #475569;
  cursor: pointer; transition: all 0.15s;
}
.mm-add-btn:hover { border-color: #8B0000; color: #8B0000; background: #FAF1F1; }
.mm-add-menu {
  margin-top: 12px; display: flex; flex-wrap: wrap; gap: 8px;
  justify-content: center;
}
.mm-add-option {
  padding: 10px 18px; background: #fff; border: 1px solid #e2e8f0;
  border-radius: 8px; font-size: 13px; font-weight: 500; color: #334155;
  cursor: pointer; transition: all 0.15s;
}
.mm-add-option:hover { background: #FAF1F1; border-color: #8B0000; color: #8B0000; }
.mm-toast {
  position: fixed; bottom: 80px; left: 50%; transform: translateX(-50%);
  background: #0B1D32; color: #fff; padding: 12px 24px; border-radius: 8px;
  font-size: 14px; font-weight: 500; z-index: 10000; display: none;
  box-shadow: 0 4px 16px rgba(0,0,0,0.25);
  border-left: 3px solid #C9A84C;
}
.mm-member-status {
  display: inline-block; padding: 2px 8px; border-radius: 4px;
  font-size: 11px; font-weight: 600; margin-left: 8px;
}
.mm-member-status.submitted { background: #dcfce7; color: #166534; }
.mm-member-status.in-progress { background: #fef9c3; color: #854d0e; }
/* One person's whole questionnaire (forms with several top sections and no
   dependent template): a banner with the member's name above their sections. */
.mm-member { margin: 0 0 28px; }
.mm-member-header {
  display: flex; align-items: center; flex-wrap: wrap; gap: 10px;
  background: #0B1D32; color: #fff; border-left: 4px solid #C9A84C;
  border-radius: 8px; padding: 12px 18px; margin: 18px 0 10px;
  font-size: 15px; font-weight: 700;
}
` : ''}
${hasAdditionalForm ? `
.tdot-nav-bar {
  display: flex; background: #0B1D32; border-bottom: 3px solid #C9A84C;
  padding: 0 20px; position: sticky; top: 0; z-index: 90;
}
.tdot-nav-tab {
  padding: 11px 22px; font-size: 14px; font-weight: 600;
  cursor: pointer; border-bottom: 3px solid transparent;
  color: rgba(255,255,255,0.65); text-decoration: none;
  display: flex; flex-direction: column; align-items: flex-start; gap: 1px;
}
.tdot-nav-tab:hover { color: #C9A84C; }
.tdot-nav-tab.active { color: #C9A84C; border-bottom-color: #C9A84C; }
.tdot-nav-help {
  font-size: 10px; font-weight: 400; line-height: 1.3; opacity: 0.72;
}
` : ''}
${TOOLBAR_NARROW_CSS}
/* ── TDOT brand override: neutralise the form's built-in orange/red palette ── */
.header {
  background: #0B1D32 !important;
  border-bottom: 4px solid #C9A84C !important;
}
.header h1, .header .subtitle { color: #FFFFFF !important; }
.top-accordion-header          { background: #8B0000 !important; }
.top-accordion-header:hover    { background: #6B0000 !important; }
</style>
<script>
(function () {
  'use strict';

  /* ── Config injected by server ── */
  var CASE_REF       = ${jsEmbed(String(caseRef))};
  var TOKEN          = ${jsEmbed(String(token))};
  var FORM_KEY       = ${jsEmbed(String(formKey))};
  /* The exact HTML form file this page rendered — echoed with every save so
     the server records the era the client was actually LOOKING at. */
  var FORM_FILE      = ${jsEmbed(String(formFile || ''))};
  var OVERVIEW_URL   = ${jsEmbed(overviewUrl || '')};
  var MEMBER_LABEL   = ${jsEmbed(memberLabel || '')};
  // MEMBERS and ALLOWED_TYPES are passed independently of IS_MULTI so a
  // single-applicant case on a member-capable type can still render the
  // "+ Add Family Member" button (via setupAddMemberButtonOnly) and turn
  // itself into a multi-applicant case via the manifest + page-reload flow.
  var MEMBERS        = ${jsEmbed(Array.isArray(members) ? members : [])};
  var ALLOWED_TYPES  = ${jsEmbed(Array.isArray(allowedMemberTypes) ? allowedMemberTypes : [])};
  // Family composition is set by the consultant in the retainer panel — clients
  // do not add/remove members here, so the add menu + per-member remove buttons
  // are suppressed. (Flip to false to re-enable client-side editing.)
  var MEMBER_EDITING_LOCKED = true;
  // IS_MULTI must match the server's isMultiMember (members.length > 1).
  // It controls whether setupMultiMemberDOM runs (destructive) and whether
  // save/submit/progress flows take their per-member or single-applicant
  // code paths.
  var IS_MULTI       = MEMBERS.length > 1;
  var OTHER_FORM_URL   = ${jsEmbed(otherFormUrl || '')};
  var OTHER_FORM_TITLE = ${jsEmbed(otherFormTitle || '')};
  var IS_ADDITIONAL    = ${jsEmbed(Boolean(isAdditionalForm))};
  var FORM_KEY_SUFFIX  = ${jsEmbed(formKeySuffix || '')};
  var SUBMIT_THRESHOLD_PCT = ${SUBMIT_THRESHOLD_PCT};

  /* ── Utilities ── */

  function slugify(s) {
    return String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/, '')
      .slice(0, 90);
  }

  /* Same slug WITHOUT the 90-char cap — used where a key's tail carries the
     meaning (table row/column) and must survive. */
  function slugifyFull(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/, '');
  }

  function getHeadingText(el) {
    return Array.from(el.childNodes)
      .filter(function (n) {
        return n.nodeType === 3 ||
               (n.nodeType === 1 && !n.classList.contains('chevron') && n.tagName !== 'SPAN');
      })
      .map(function (n) { return n.textContent.trim(); })
      .join(' ')
      .trim();
  }

  function getSectionContext(el) {
    var parts   = [];
    var current = el.parentElement;
    while (current && current !== document.body) {
      /* In multi-member mode, stop before the top-level member header
         so that field keys are identical across member sections */
      if (IS_MULTI && current.parentElement &&
          current.parentElement.hasAttribute('data-member-key')) break;
      var prev = current.previousElementSibling;
      if (prev) {
        var onclick = prev.getAttribute('onclick') || '';
        if (onclick.indexOf('toggleTop') !== -1 || onclick.indexOf('toggleSub') !== -1 || onclick.indexOf('toggleApplicant') !== -1 || onclick.indexOf('toggleAccordion') !== -1) {
          var text = getHeadingText(prev);
          if (text) parts.unshift(text);
        }
      }
      current = current.parentElement;
    }
    return parts.join(' › ');
  }

  function isVisible(el) {
    var node = el;
    while (node && node !== document.body) {
      var style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      node = node.parentElement;
    }
    return true;
  }

  /* ── Progress: which fields COUNT ──
     Completion is filled / applicable fields (Gauri, 2026-09-04 meeting).
     A field does NOT count when it sits inside:
       • a conditional wrapper that is hidden — by inline style (toggleConditional)
         OR by class (F12/F13 hide .conditional-block / .refusal-block via CSS);
       • a member sub-section trimmed for that member type (data-mm-hidden);
       • an OPTIONAL section — a "(If Accompanying)" accordion (F19 / F6,
         single-member pages only: in multi-member mode that accordion is the
         member blueprint and every clone's header is the member's name, so
         membership is decided by the manifest instead) — that does not apply:
         nothing typed in it and no "Accompany(ing) (to) the application? = Yes".
     No "required" notion exists in any form yet; when TDOT supplies one, it
     plugs in here. Cheap: the optional-section list is computed once per pass. */

  var CONDITIONAL_CLASSES = ['conditional', 'conditional-block', 'refusal-details', 'refusal-block'];

  function hasRealValue(el) {
    var type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'radio' || type === 'checkbox') return !!el.checked;
    var v = (el.value || '').trim();
    return !!v && v !== '-- Select --' && v !== 'Select...';
  }

  /* An accordion BODY is what a collapse toggles — F12/F13's toggleTop writes
     the same inline display:none when folding a section, and so does the
     engine's own handler on cloned member sections. Folding must never change
     the count, so bodies always keep counting. */
  var ACCORDION_BODY_RE = /(^|\s)(top-accordion-body|sub-accordion-body|accordion-body|applicant-body)(\s|$)/;

  /* A block the FORM itself hid because it does not apply to this client:
     toggleConditional() writes an inline display:none on the CONTAINER (F1's
     #spouse-section / #children-section for a client with no spouse and no
     children), while collapsing only toggles a CLASS on a body. Questions the
     client can never see must not count as missing — that is what kept
     finished single applicants below the 80% submit gate. */
  function isFormHiddenBlock(node) {
    if (!node.style || node.style.display !== 'none') return false;
    /* A member section belongs to a person the consultant put on the case, so
       it is never "not applicable". Whatever leaves it hidden is a bug to fix
       in the open, not a reason to drop that member's questions from the
       count — dropping them would unlock Submit on an empty family form. */
    if (node.getAttribute && node.getAttribute('data-member-key')) return false;
    var cls = node.className;
    if (cls && typeof cls !== 'string' && typeof cls.baseVal === 'string') cls = cls.baseVal;   /* SVG */
    return !ACCORDION_BODY_RE.test(String(cls || ''));
  }

  function isHiddenConditional(node) {
    if (isFormHiddenBlock(node)) return true;
    var i, isCond = false;
    for (i = 0; i < CONDITIONAL_CLASSES.length; i++) {
      if (node.classList.contains(CONDITIONAL_CLASSES[i])) { isCond = true; break; }
    }
    if (!isCond) return false;
    if (node.classList.contains('visible') || node.classList.contains('open')) return false;
    if (node.style.display === 'none') return true;
    /* The wrapper's OWN computed display — a collapsed parent accordion does
       not make the wrapper itself display:none, so folding sections never
       changes the count. */
    try { return window.getComputedStyle(node).display === 'none'; } catch (e) { return false; }
  }

  function optionalSectionHeaderText(sec) {
    var h = sec.querySelector('.top-accordion-header, .applicant-accordion-header, .accordion-header, .sub-accordion-header');
    return h ? (h.textContent || '') : '';
  }

  /* Every "(If Accompanying)" section in the document with whether it applies. */
  function findOptionalSections() {
    var out = [];
    var secs = document.querySelectorAll('.top-accordion, .applicant-accordion, .accordion, .sub-accordion');
    for (var i = 0; i < secs.length; i++) {
      var sec = secs[i];
      if (!/\\(\\s*if\\s+accompan/i.test(optionalSectionHeaderText(sec))) continue;
      var applicable = false;
      var inputs = sec.querySelectorAll('input, select, textarea');
      for (var j = 0; j < inputs.length; j++) {
        if (hasRealValue(inputs[j])) { applicable = true; break; }
      }
      if (!applicable) {
        /* "Accompanying the application?" answered Yes for the same member */
        var memberKey = (typeof getMemberKeyForEl === 'function') ? getMemberKeyForEl(sec) : null;
        var selects = document.querySelectorAll('select');
        for (var k = 0; k < selects.length; k++) {
          var sel = selects[k];
          if (!/^yes$/i.test((sel.value || '').trim())) continue;
          var grp = sel.closest ? sel.closest('.form-group, .field-group') : null;
          var lab = grp ? grp.querySelector('label') : null;
          /* F19: "Accompanying the application?"  F6: "Accompany to the Application?" */
          if (!lab || !/accompany(?:ing)?\\s+(?:to\\s+)?the\\s+application/i.test(lab.textContent || '')) continue;
          if (memberKey && typeof getMemberKeyForEl === 'function' && getMemberKeyForEl(sel) !== memberKey) continue;
          applicable = true; break;
        }
      }
      out.push({ el: sec, applicable: applicable });
    }
    return out;
  }

  function isExcludedFromProgress(el, optionalSections) {
    /* The statutory "If you answered Yes … please provide complete details"
       box (F12/F13 .explanation-block) applies only when some statutory
       answer IS Yes; for an all-No client it must not count as missing. */
    var expl = el.closest ? el.closest('.explanation-block') : null;
    if (expl) {
      var scope = (expl.closest && expl.closest('[data-member-key]')) || document;
      var tableRadios = scope.querySelectorAll('table input[type="radio"]');
      var anyYes = false;
      for (var ti = 0; ti < tableRadios.length; ti++) {
        if (tableRadios[ti].checked && String(tableRadios[ti].value || '').toLowerCase() === 'yes') { anyYes = true; break; }
      }
      if (!anyYes) return true;
    }
    var node = el.parentElement;
    while (node && node !== document.body) {
      if (isHiddenConditional(node)) return true;
      if (node.getAttribute('data-mm-hidden') === 'true') return true;
      node = node.parentElement;
    }
    if (optionalSections) {
      for (var i = 0; i < optionalSections.length; i++) {
        if (!optionalSections[i].applicable && optionalSections[i].el.contains(el)) return true;
      }
    }
    return false;
  }

  /* ── Dirty-tracking — only auto-save when the user has made changes ── */

  var _isDirty       = false;
  var _autoSaveTimer = null;
  /* True while pre-fill / localStorage re-hydration runs. Programmatic field
     writes fire change/input events; without this guard they would mark the form
     dirty and the 60s auto-save would overwrite the seeded file — stripping the
     source:"prefill" tag and computing a real % — before the client ever reviews. */
  var _hydrating           = false;
  var _localNewerThanServer = false;
  /* True when the server could NOT return saved answers (503/network). While
     set, ALL server writes are frozen: the page may be showing a blank or
     stale form, and a save would wholesale-REPLACE the real file on the
     server (the 2026-08-21 Graph outage would have let a single keystroke
     erase a client's completed questionnaire). localStorage backup still
     runs, so nothing typed is lost. */
  var _serverLoadFailed = false;
  /* True once the initial server load (loadAndPrefill) has completed. A
     manual Save clicked BEFORE the /data fetch settles could still replace
     the server file with a not-yet-hydrated page — block server writes until
     the load finished (localStorage backup runs regardless). */
  var _serverLoadSettled = false;

  /* True once the server refused a save because this page shows an edition
     of the form the case is no longer on (409). Nothing more is sent from
     this page: a save would put this page's boxes over the answers typed on
     the other edition. Everything typed stays on this device (local backup +
     the kept copy) and the client is asked to reload. */
  var _staleEdition     = false;
  var _staleEditionText = STALE_EDITION_TEXT;

  function showStaleEditionBanner() {
    if (document.getElementById('tdot-stale-edition-banner')) return;
    var b = document.createElement('div');
    b.id = 'tdot-stale-edition-banner';
    b.style.cssText = 'position:sticky;top:0;z-index:9999;background:#fef3cd;border-bottom:2px solid #d97706;color:#7c2d12;padding:12px 16px;font-size:14px;line-height:1.5;display:flex;gap:10px;align-items:flex-start;';
    var msg = document.createElement('div');
    var strong = document.createElement('strong');
    strong.textContent = _staleEditionText;
    msg.appendChild(strong);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Reload now';
    btn.style.cssText = 'margin-left:12px;flex-shrink:0;background:#d97706;color:#fff;border:none;border-radius:6px;padding:6px 14px;font-size:13px;font-weight:600;cursor:pointer;';
    btn.onclick = function(){ window.location.reload(); };
    b.appendChild(msg);
    b.appendChild(btn);
    if (document.body && document.body.firstChild) document.body.insertBefore(b, document.body.firstChild);
    else if (document.body) document.body.appendChild(b);
  }

  /* The second, never-overwritten copy of what this page holds (see STALE_EDITION_JS). */
  function keepRefusedCopies() {
    try {
      if (IS_MULTI) {
        var keptKeys = getActiveMemberKeys();
        for (var kk = 0; kk < keptKeys.length; kk++) {
          keepRefusedCopy(localStorage, CASE_REF, keptKeys[kk] + FORM_KEY_SUFFIX, FORM_FILE, withoutNoBackup(getSerializableFieldsForMember(keptKeys[kk]), noBackupBoxes(keptKeys[kk])), Date.now());
        }
      } else {
        keepRefusedCopy(localStorage, CASE_REF, FORM_KEY, FORM_FILE, withoutNoBackup(getSerializableFields(), noBackupBoxes(null)), Date.now());
      }
    } catch (e) { /* storage quota or private mode — the ordinary backup has already run */ }
  }

  /* The server answered 409 to a save or submit from this page. */
  async function noteStaleEdition(res) {
    var body = null;
    try { body = await res.json(); } catch (e) {}
    _staleEditionText = staleEditionText(body);
    _staleEdition = true;
    keepRefusedCopies();
    showStaleEditionBanner();
  }

  function showServerLoadFailedBanner() {
    if (document.getElementById('tdot-load-failed-banner')) return;
    var b = document.createElement('div');
    b.id = 'tdot-load-failed-banner';
    b.style.cssText = 'position:sticky;top:0;z-index:9999;background:#fef3cd;border-bottom:2px solid #d97706;color:#7c2d12;padding:12px 16px;font-size:14px;line-height:1.5;display:flex;gap:10px;align-items:flex-start;';
    var icon = document.createElement('div');
    icon.textContent = '\u26a0\ufe0f';
    icon.style.cssText = 'font-size:16px;flex-shrink:0;line-height:1.4;';
    var msg = document.createElement('div');
    var strong = document.createElement('strong');
    strong.textContent = 'We could not load your previously saved answers (temporary server issue).';
    msg.appendChild(strong);
    msg.appendChild(document.createTextNode(' To protect your saved work, saving and submitting are paused. Anything you type is kept safely on this device \u2014 please refresh this page in a few minutes to continue.'));
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Refresh now';
    btn.style.cssText = 'margin-left:12px;flex-shrink:0;background:#d97706;color:#fff;border:none;border-radius:6px;padding:6px 14px;font-size:13px;font-weight:600;cursor:pointer;';
    btn.onclick = function(){ window.location.reload(); };
    b.appendChild(icon);
    b.appendChild(msg);
    b.appendChild(btn);
    if (document.body && document.body.firstChild) document.body.insertBefore(b, document.body.firstChild);
    else if (document.body) document.body.appendChild(b);
  }

  /* localStorage key for local backup */
  var _LS_KEY = 'tdot_form_' + CASE_REF + '_' + FORM_KEY;

  function markDirty() { if (_hydrating) return; _isDirty = true; }

  /* Write current fields to localStorage (cheap, synchronous) */
  function backupToLocal() {
    try {
      if (IS_MULTI) {
        var memberKeys = getActiveMemberKeys();
        for (var i = 0; i < memberKeys.length; i++) {
          var mk = memberKeys[i];
          var data = withoutNoBackup(getSerializableFieldsForMember(mk), noBackupBoxes(mk));
          if (data && data.length) {
            localStorage.setItem('tdot_form_' + CASE_REF + '_' + mk + FORM_KEY_SUFFIX,
              JSON.stringify({ ts: Date.now(), formFile: FORM_FILE, fields: data }));
          }
        }
      } else {
        var data = getSerializableFields ? withoutNoBackup(getSerializableFields(), noBackupBoxes(null)) : null;
        if (data) localStorage.setItem(_LS_KEY, JSON.stringify({ ts: Date.now(), formFile: FORM_FILE, fields: data }));
      }
    } catch (e) { /* storage quota or private mode — ignore */ }
  }

  /* Boxes whose text is NEVER stored on this device and never taken from it: a
     box its form file marks data-no-backup — the OINP account login of form
     20 (review 2026-11-30). Before, the device backup held the login like
     any other answer, and a backup that held MORE answers than the saved file
     replaced it when the page opened: a login the client (or the firm) had
     removed came back by itself from an old copy on another device and was
     saved again a minute later. Such a box lives in the saved file only:
       - the device backup and the second copy made at a refused save store
         it empty;
       - when the page opens, anything a device copy holds for it is ignored,
         it does not count in the "which copy holds more answers" contest,
         and the box always shows what the saved file holds.
     No other form marks a box this way, so nothing changes for them.
     noBackupBoxes: { keys, labels } of the marked boxes (of one member on a
     family page), or null when the page has none. */
  function noBackupBoxes(memberKey) {
    var keys = {}, labels = {}, any = false;
    var all = collectFields();
    for (var i = 0; i < all.length; i++) {
      var f = all[i];
      if (!f || !f.el || !f.el.getAttribute || f.el.getAttribute('data-no-backup') === null) continue;
      if (memberKey != null && getMemberKeyForEl(f.el) !== memberKey) continue;
      if (f.key) keys['k:' + f.key] = true;
      labels['l:' + String(f.label || '').trim().toLowerCase()] = true;
      any = true;
    }
    return any ? { keys: keys, labels: labels } : null;
  }
  function isNoBackupAnswer(f, marked) {
    if (!marked || !f) return false;
    if (f.key && marked.keys['k:' + f.key] === true) return true;
    return marked.labels['l:' + String(f.label || '').trim().toLowerCase()] === true;
  }
  /* The same answers with every marked box EMPTY — what a device copy may hold. */
  function withoutNoBackup(data, marked) {
    if (!marked || !data) return data;
    var out = [];
    for (var i = 0; i < data.length; i++) {
      var d = data[i];
      out.push(isNoBackupAnswer(d, marked) ? { section: d.section, label: d.label, key: d.key, value: '' } : d);
    }
    return out;
  }

  /* Read back from localStorage. Returns [] if nothing stored. */
  function restoreFromLocal() {
    try {
      var raw = localStorage.getItem(_LS_KEY);
      if (!raw) return [];
      var obj = JSON.parse(raw);
      return Array.isArray(obj.fields) ? obj.fields : [];
    } catch (e) { return []; }
  }

  /* ── Field collection ── */

  var _fieldCache = null;
  var _cacheStale = true;

  function invalidateCache() { _cacheStale = true; }

  ${STATIC_TABLE_COLLECTOR_JS}
  ${STAT_Q_COLLECTOR_JS}
  ${LEGACY_STRIP_JS}
  ${STALE_EDITION_JS}
  ${RESTORE_MATCH_JS}

  function collectFields() {
    /* A cached box the page no longer holds (a table row the client removed,
       a cell the wrapper swapped) has no member: it would be saved as the
       principal's. Rebuild the list whenever one is gone. */
    if (!_cacheStale && _fieldCache) {
      for (var ck = 0; ck < _fieldCache.length; ck++) {
        if (_fieldCache[ck].el && !document.body.contains(_fieldCache[ck].el)) { _cacheStale = true; break; }
      }
    }
    if (!_cacheStale && _fieldCache) return _fieldCache;

    var fields  = [];
    var seen    = [];
    var keyMap  = {};

    function makeKey(section, label, el) {
      /* In multi-member mode, prefix the key counter with the member key
         so that identical sub-section fields in different member sections
         don't collide in the dedup map. */
      var mk = IS_MULTI ? getMemberKeyForEl(el) : '';
      var base = slugify(section + '__' + label);
      var counterKey = mk ? mk + '::' + base : base;
      if (keyMap[counterKey] === undefined) { keyMap[counterKey] = 1; return base; }
      keyMap[counterKey]++;
      return base + '-' + keyMap[counterKey];
    }

    /* Helper: check if element is inside a mm-hidden sub-section */
    function isInHiddenMmSection(el) {
      var n = el;
      while (n && n !== document.body) {
        if (n.getAttribute && n.getAttribute('data-mm-hidden') === 'true') return true;
        n = n.parentElement;
      }
      return false;
    }

    /* 1 — Standard form-group inputs */
    /* .explanation-block: the statutory "please provide complete details" label + textarea (F12/F13) —
       authored outside .form-group, so it was never collected (Gauri 2026-09-04, point 02). */
    var groups = document.querySelectorAll('.form-group, .field-group, .explanation-block');
    for (var gi = 0; gi < groups.length; gi++) {
      var group = groups[gi];
      var lbl   = group.querySelector('label');
      var inp   = group.querySelector('input, select, textarea');
      if (!lbl || !inp || seen.indexOf(inp) !== -1) continue;
      if (IS_MULTI && isInHiddenMmSection(group)) continue;
      seen.push(inp);
      var labelText = lbl.textContent.trim();
      var section   = getSectionContext(group);
      var entry = { section: section, label: labelText, key: makeKey(section, labelText, inp), el: inp };
      /* For radio buttons, store the group name so we can read/write the checked value */
      if (inp.type === 'radio' && inp.name) {
        entry._radioName = inp.name;
        /* Mark all radios in this group as seen so they aren't collected again */
        var allRadios = group.querySelectorAll('input[type="radio"][name="' + inp.name + '"]');
        for (var ri = 0; ri < allRadios.length; ri++) { if (seen.indexOf(allRadios[ri]) === -1) seen.push(allRadios[ri]); }
      }
      fields.push(entry);
    }

    /* 2 — Dynamic table rows */
    var tables = document.querySelectorAll('.dynamic-table');
    for (var ti = 0; ti < tables.length; ti++) {
      var table   = tables[ti];
      if (IS_MULTI && isInHiddenMmSection(table)) continue;
      var tableId = table.id || ('table-' + ti);
      var headers = [];
      var ths     = table.querySelectorAll('thead th');
      for (var hi = 0; hi < ths.length; hi++) {
        var h = ths[hi].textContent.trim();
        if (h && h.toLowerCase() !== 'remove' && h !== '') headers.push(h);
      }
      var tbody = table.querySelector('tbody');
      if (!tbody) continue;
      var rows = tbody.querySelectorAll('tr');
      for (var ri = 0; ri < rows.length; ri++) {
        var row       = rows[ri];
        var rowInputs = row.querySelectorAll('input, select, textarea');
        for (var ci = 0; ci < headers.length; ci++) {
          var cell = rowInputs[ci];
          if (!cell || seen.indexOf(cell) !== -1) continue;
          seen.push(cell);
          var section2 = getSectionContext(table);
          /* Embed tableId so pre-fill can identify and expand this table */
          var labelText2 = headers[ci] + ' — Row ' + (ri + 1);
          /* KEY COLLISION FIX (live bug 2026-08-19, case 2026-ISS-010): slugify
             caps at 90 chars, and on long section paths that cut fell BEFORE
             the "-r{N}-{header}" tail — so every cell of the table shared ONE
             key and a single value smeared across all columns on reload.
             Short keys keep their exact historical form; only keys that would
             truncate switch to a section-trimmed form that always keeps the
             discriminating tail. */
          var full2      = slugifyFull(section2 + '--tbl-' + slugify(tableId) + '--r' + (ri + 1) + '--' + headers[ci]);
          var key2;
          if (full2.length <= 90) { key2 = full2; }
          else {
            var tail2 = '-tbl-' + slugifyFull(tableId) + '-r' + (ri + 1) + '-' + slugifyFull(headers[ci]);
            key2 = slugifyFull(section2).slice(0, Math.max(0, 90 - tail2.length)) + tail2;
          }
          fields.push({ section: section2 + ' › Table', label: labelText2, key: key2, el: cell, _tableId: tableId, _col: ci });
        }
      }
    }

    /* 3 — Static label-value tables (Spousal .part-table / .edu-level-table,
       the statutory .stat-table). Shared collector: Yes/No radios in a row are
       ONE field with _radioName (see STATIC_TABLE_COLLECTOR_JS). */
    collectStaticTableFields({
      seen: seen, fields: fields, makeKey: makeKey, getSectionContext: getSectionContext,
      skipTable: function (t) { return IS_MULTI && isInHiddenMmSection(t); },
    });

    /* 4 — Statutory Yes/No questions authored as .stat-q blocks (see
       STAT_Q_COLLECTOR_JS): the questions passes 1-3 could not see. */
    collectStatQuestionFields({
      seen: seen, fields: fields, getSectionContext: getSectionContext, slugifyFull: slugifyFull,
      skipBlock: function (b) { return IS_MULTI && isInHiddenMmSection(b); },
    });

    _fieldCache = fields;
    _cacheStale = false;
    return fields;
  }

  /** Read the current value of a collected field (handles radio groups). */
  function getFieldValue(f) {
    if (f._radioName) {
      var checked = document.querySelector('input[type="radio"][name="' + f._radioName + '"]:checked');
      return checked ? checked.value : '';
    }
    return f.el.value || '';
  }

  /** Set the value on a collected field (handles radio groups). */
  function setFieldValue(f, val) {
    if (f._radioName) {
      var radios = document.querySelectorAll('input[type="radio"][name="' + f._radioName + '"]');
      for (var i = 0; i < radios.length; i++) {
        radios[i].checked = (radios[i].value === val);
      }
      return;
    }
    if (f.el.tagName === 'SELECT') {
      var opts = Array.prototype.slice.call(f.el.options);
      var opt  = opts.find(function(o){ return o.value === val; }) ||
                 opts.find(function(o){ return o.value.toLowerCase() === val.toLowerCase(); });
      if (opt) f.el.value = opt.value;
    } else {
      f.el.value = val;
    }
  }

  /* ── Progress ── */

  function getProgress() {
    if (IS_MULTI) {
      /* Aggregate progress across all members */
      var memberKeys = getActiveMemberKeys();
      var total = 0, filled = 0;
      for (var i = 0; i < memberKeys.length; i++) {
        var mp = getProgressForMember(memberKeys[i]);
        total  += mp.total;
        filled += mp.filled;
      }
      var pct = total > 0 ? Math.round(filled / total * 100) : 0;
      return { total: total, filled: filled, pct: pct };
    }

    var fields = collectFields();
    var total  = 0;
    var filled = 0;
    var optionalSections = findOptionalSections();
    for (var i = 0; i < fields.length; i++) {
      var f   = fields[i];
      var val = getFieldValue(f).trim();
      if (isExcludedFromProgress(f.el, optionalSections)) continue;
      total++;
      if (val && val !== '-- Select --' && val !== 'Select...' && val !== '') filled++;
    }
    var pct = total > 0 ? Math.round(filled / total * 100) : 0;
    return { total: total, filled: filled, pct: pct };
  }

  function getSerializableFields() {
    var fields = collectFields();
    var result = [];
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      result.push({ section: f.section, label: f.label, key: f.key, value: getFieldValue(f) });
    }
    return result;
  }

  function updateProgressUI() {
    var bar = document.getElementById('tdot-progress');
    if (!bar) return;
    var p = getProgress();
    bar.textContent = p.filled + ' / ' + p.total + ' fields completed (' + p.pct + '%)';
    var pctBar = document.getElementById('tdot-pct-fill');
    if (pctBar) pctBar.style.width = p.pct + '%';
    updateSubmitGate(p.pct);
  }

  /* ── Submit gate ──
     Submission stays locked until the aggregate completion across all
     family members hits SUBMIT_THRESHOLD_PCT. Save Progress is always
     available regardless of progress — clients can stop and resume. */

  function updateSubmitGate(pct) {
    var btn  = document.getElementById('tdot-submit-btn');
    var hint = document.getElementById('tdot-gate-hint');
    if (!btn) return;
    if (pct >= SUBMIT_THRESHOLD_PCT) {
      btn.disabled  = false;
      btn.removeAttribute('title');
      if (hint) hint.textContent = '';
    } else {
      btn.disabled  = true;
      btn.title     = 'You need at least ' + SUBMIT_THRESHOLD_PCT + '% completion to submit. Click Save Progress to come back later.';
      if (hint) {
        hint.textContent = '🔒 Submit unlocks at ' + SUBMIT_THRESHOLD_PCT + '% (currently ' + pct + '%)';
      }
    }
  }

  /* ── Save ── */

  var _saveTimeout = null;

  async function doSave(silent) {
    var saveBtn = document.getElementById('tdot-save-btn');
    var msg     = document.getElementById('tdot-saved-msg');
    if (!silent && saveBtn) saveBtn.disabled = true;

    /* ── Local backup first — always ── */
    backupToLocal();

    /* No server writes until the initial load settles — a save fired before
       hydration would REPLACE the server file with a half-empty page. */
    if (!_serverLoadSettled) {
      if (!silent) {
        if (saveBtn) saveBtn.disabled = false;
        alert('Your saved answers are still loading \u2014 please wait a moment and save again.');
      }
      return;
    }

    /* Server writes are frozen while saved answers could not be loaded —
       a save now would REPLACE the server file with what this (possibly
       blank) page shows. Local backup above already captured everything. */
    if (_serverLoadFailed) {
      showServerLoadFailedBanner();
      if (!silent) {
        if (saveBtn) saveBtn.disabled = false;
        alert('Saving to the server is paused: we could not load your previously saved answers (temporary server issue).\\n\\nYour work is kept safely on this device. Please refresh the page in a few minutes and save again.');
      }
      return;
    }

    /* This page shows an edition of the form the case is no longer on (the
       server said so, 409). Nothing more is sent from here; the local backup
       above has run, and the kept copy is refreshed with anything typed since. */
    if (_staleEdition) {
      keepRefusedCopies();
      showStaleEditionBanner();
      if (!silent) {
        if (saveBtn) saveBtn.disabled = false;
        alert(_staleEditionText);
      }
      return;
    }

    if (IS_MULTI) {
      /* ── Multi-member save: save each member separately ── */
      var memberKeys = getActiveMemberKeys();
      var anyFailed = false;
      var memberLabelMap = {};
      for (var mlmi = 0; mlmi < MEMBERS.length; mlmi++) memberLabelMap[MEMBERS[mlmi].key] = MEMBERS[mlmi].label || MEMBERS[mlmi].key;

      /* Aggregate missing fields across ALL members; attach only to the first
         /save request so the server emails once (avoids racing the throttle). */
      var aggregatedMissing = [];
      for (var aki = 0; aki < memberKeys.length; aki++) {
        var akMissing = collectMissingFieldsForMember(memberKeys[aki]);
        if (akMissing.sections.length) {
          aggregatedMissing.push({
            memberLabel: memberLabelMap[memberKeys[aki]] || memberKeys[aki],
            sections:    akMissing.sections,
          });
        }
      }
      var emailAttached = false;
      /* This page's own case-level completion. The server derives the board %
         from every member's saved file (one formula everywhere); this number
         is only its fallback when those files cannot be read. */
      var aggPct = getProgress().pct;

      for (var mi = 0; mi < memberKeys.length; mi++) {
        var mk = memberKeys[mi];
        var mFields = getSerializableFieldsForMember(mk);
        var mProg   = getProgressForMember(mk);
        if (mProg.pct === 0 && silent) continue; /* skip empty members on auto-save */

        /* Only the FIRST non-skipped save in this loop carries the missing-fields payload. */
        var attach = !emailAttached;
        if (attach) emailAttached = true;

        try {
          var body = {
            token: TOKEN, formKey: mk + FORM_KEY_SUFFIX, fields: mFields, completionPct: mProg.pct,
            aggregatePct: aggPct,
            /* Only the LAST member request asks for the immediate board sync —
               by then every member file is saved, so one write sees them all. */
            manualSync: mi === memberKeys.length - 1,
            manual: !silent,
            memberLabel: memberLabelMap[mk] || mk,
            formFile: FORM_FILE,
          };
          if (attach && aggregatedMissing.length) {
            body.missingByMember = aggregatedMissing;   /* full breakdown across members */
          }
          var res = await fetch('/q/' + encodeURIComponent(CASE_REF) + '/save', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify(body),
          });
          if (res.status === 409) { await noteStaleEdition(res); anyFailed = true; break; }
          if (!res.ok) throw new Error('Save failed for ' + mk);
        } catch (err) {
          console.error('[TDOT] Save error for ' + mk + ':', err);
          anyFailed = true;
        }
      }
      if (!anyFailed) _isDirty = false; /* keep dirty so auto-save retries the failed member(s) */
      if (msg) {
        if (anyFailed) {
          msg.textContent = _staleEdition ? _staleEditionText : '⚠ Some sections failed to save';
          msg.style.color = '#fca5a5';
        } else {
          msg.textContent = '✓ Saved at ' + new Date().toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit' });
          msg.style.color = '';
          setTimeout(function () { if (msg) msg.textContent = ''; }, 8000);
        }
      }
      if (!silent && saveBtn) saveBtn.disabled = false;
      return;
    }

    /* ── Single-member save (original logic) ── */
    var currentFields = getSerializableFields();
    var p             = getProgress();

    if (p.pct === 0 && silent) {
      console.log('[TDOT] Auto-save skipped — form is empty (pre-fill may still be loading).');
      if (!silent && saveBtn) saveBtn.disabled = false;
      return;
    }

    var sMissing = collectMissingFieldsForMember('primary');

    try {
      var res = await fetch('/q/' + encodeURIComponent(CASE_REF) + '/save', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          token:           TOKEN,
          formKey:         FORM_KEY,
          fields:          currentFields,
          completionPct:   p.pct,
          aggregatePct:    p.pct,
          manualSync:      true,
          manual:          !silent,
          memberLabel:     'Primary Applicant',
          missingSections: sMissing.sections,
          formFile:        FORM_FILE,
        }),
      });
      if (res.status === 409) {
        await noteStaleEdition(res);
        if (msg) { msg.textContent = _staleEditionText; msg.style.color = '#fca5a5'; }
        return;
      }
      if (!res.ok) throw new Error('Save failed (' + res.status + ')');
      _isDirty = false;
      if (msg) {
        msg.textContent = '✓ Saved at ' + new Date().toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit' });
        msg.style.color = '';
        setTimeout(function () { if (msg) msg.textContent = ''; }, 8000);
      }
    } catch (err) {
      console.error('[TDOT] Save error:', err);
      if (msg) { msg.textContent = '⚠ Save failed — your data is backed up locally'; msg.style.color = '#fca5a5'; }
    } finally {
      if (!silent && saveBtn) saveBtn.disabled = false;
    }
  }

  /* ── Submit ── */

  async function doSubmit() {
    var p = getProgress();

    if (!_serverLoadSettled) {
      alert('Your saved answers are still loading \u2014 please wait a moment and submit again.');
      return;
    }

    if (_serverLoadFailed) {
      showServerLoadFailedBanner();
      backupToLocal();
      alert('Submitting is paused: we could not load your previously saved answers (temporary server issue).\\n\\nYour work is kept safely on this device. Please refresh the page in a few minutes and submit again.');
      return;
    }

    if (_staleEdition) {
      backupToLocal();
      keepRefusedCopies();
      showStaleEditionBanner();
      alert(_staleEditionText);
      return;
    }

    /* Defense-in-depth gate. The submit button is disabled below the
       threshold via updateSubmitGate(), but if the button is somehow
       activated (dev tools, race condition, stale DOM), refuse here too. */
    if (p.pct < SUBMIT_THRESHOLD_PCT) {
      alert(
        'Almost there — but not quite ready to submit.\\n\\n' +
        'Your questionnaire is ' + p.pct + '% complete (' + p.filled + ' of ' + p.total + ' fields). ' +
        'You need at least ' + SUBMIT_THRESHOLD_PCT + '% to submit.\\n\\n' +
        'Use Save Progress at any time — your work is preserved and you can come back to finish.'
      );
      return;
    }

    var confirmed = confirm(
      'Submit your questionnaire?\\n\\n' +
      'Completion: ' + p.pct + '% (' + p.filled + ' of ' + p.total + ' fields)\\n\\n' +
      (p.pct < 100 ? 'Note: some fields are still empty. You can still submit — your consultant will follow up.\\n\\n' : '') +
      'Click OK to submit.'
    );
    if (!confirmed) return;

    var submitBtn = document.getElementById('tdot-submit-btn');
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Submitting…'; }

    try {
      if (IS_MULTI) {
        /* ── Multi-member submit: batch all members in one request ── */
        var memberKeys = getActiveMemberKeys();
        var memberSubs = [];
        var memLabels = {};
        for (var ml = 0; ml < MEMBERS.length; ml++) memLabels[MEMBERS[ml].key] = MEMBERS[ml].label || MEMBERS[ml].key;
        for (var mi = 0; mi < memberKeys.length; mi++) {
          var mk = memberKeys[mi];
          /* Compute progress once and send filled+total alongside the rounded
             percentage. The server then re-derives the aggregate as
             sum(filled)/sum(total), which matches the client-side
             getProgress() and avoids the precision loss of averaging
             rounded per-member percentages. */
          var mProg = getProgressForMember(mk);
          memberSubs.push({
            formKey:         mk + FORM_KEY_SUFFIX,
            fields:          getSerializableFieldsForMember(mk),
            completionPct:   mProg.pct,
            filled:          mProg.filled,
            total:           mProg.total,
            memberLabel:     memLabels[mk] || mk,
            missingSections: collectMissingFieldsForMember(mk).sections,
            /* The era this page was served — without it a submitted file lost
               its era record and reopened on the April form (2026-CEC-EE-077). */
            formFile:        FORM_FILE,
          });
        }
        var res = await fetch('/q/' + encodeURIComponent(CASE_REF) + '/submit-all', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ token: TOKEN, members: memberSubs, formFile: FORM_FILE }),
        });
        if (res.status === 409) { backupToLocal(); await noteStaleEdition(res); throw new Error(_staleEditionText); }
        if (!res.ok) {
          /* Surface the server's own message (e.g. the 503 'temporarily
             unavailable — try again shortly') instead of a bare status code. */
          var subErrMsg = 'Submit failed (' + res.status + ')';
          try { var subErrBody = await res.json(); if (subErrBody && subErrBody.error) subErrMsg = subErrBody.error; } catch (e) {}
          throw new Error(subErrMsg);
        }
      } else {
        /* ── Single-member submit ── */
        var sMissing = collectMissingFieldsForMember('primary');
        var res = await fetch('/q/' + encodeURIComponent(CASE_REF) + '/submit', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({
            token:           TOKEN,
            formKey:         FORM_KEY,
            fields:          getSerializableFields(),
            completionPct:   p.pct,
            memberLabel:     'Primary Applicant',
            missingSections: sMissing.sections,
            formFile:        FORM_FILE,
          }),
        });
        if (res.status === 409) { backupToLocal(); await noteStaleEdition(res); throw new Error(_staleEditionText); }
        if (!res.ok) {
          /* Surface the server's own message (e.g. the 503 'temporarily
             unavailable — try again shortly') instead of a bare status code. */
          var subErrMsg = 'Submit failed (' + res.status + ')';
          try { var subErrBody = await res.json(); if (subErrBody && subErrBody.error) subErrMsg = subErrBody.error; } catch (e) {}
          throw new Error(subErrMsg);
        }
      }

      /* Stop the auto-save timer */
      if (_autoSaveTimer) { clearInterval(_autoSaveTimer); _autoSaveTimer = null; }

      /* Clear local backup */
      try { localStorage.removeItem(_LS_KEY); } catch (e) {}
      /* ...and the copy kept after a refused save: submitted, it is no longer needed on this device */
      dropKeptCopy(localStorage, CASE_REF, FORM_KEY);
      if (IS_MULTI) {
        var mKeys = getActiveMemberKeys();
        for (var k = 0; k < mKeys.length; k++) {
          try { localStorage.removeItem('tdot_form_' + CASE_REF + '_' + mKeys[k] + FORM_KEY_SUFFIX); } catch (e) {}
          dropKeptCopy(localStorage, CASE_REF, mKeys[k] + FORM_KEY_SUFFIX);
        }
      }

      /* Show a success message */
      document.body.innerHTML =
        '<div style="font-family:Segoe UI,sans-serif;max-width:600px;margin:80px auto;text-align:center;padding:40px 24px">' +
        '<div style="font-size:56px;margin-bottom:20px">✅</div>' +
        '<h2 style="color:#0B1D32;margin-bottom:12px">Questionnaire Submitted</h2>' +
        '<p style="color:#6b7280;font-size:15px">Thank you! Your answers have been saved and your consultant has been notified.</p>' +
        '</div>';
    } catch (err) {
      console.error('[TDOT] Submit error:', err);
      if (_staleEdition) alert(_staleEditionText);
      else alert('Submission failed. Please try again or contact your consultant.\\n\\nError: ' + err.message);
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = '✅ Submit Questionnaire'; }
    }
  }

  /* ── Flags (correction notes from consultant) ── */

  /* ── Build a flag note + reply UI for one field ── */

  function buildFlagNote(flagKey, flag, parentEl, memberFormKey) {
    var container = document.createElement('div');
    container.setAttribute('data-tdot-flag', flagKey);
    container.setAttribute('data-tdot-comment', flag.comment || '');
    if (memberFormKey) container.setAttribute('data-tdot-formkey', memberFormKey);
    container.style.cssText =
      'margin-top:6px;border-radius:8px;overflow:hidden;border:1px solid #fca5a5;border-left:4px solid #dc2626;font-family:Segoe UI,sans-serif;';

    /* Officer comment */
    var commentDiv = document.createElement('div');
    commentDiv.style.cssText =
      'padding:10px 14px;background:#fef2f2;font-size:13px;color:#991b1b;line-height:1.5;';
    commentDiv.innerHTML = '<strong>\ud83d\udcac Consultant note:</strong> ' + escHtml(flag.comment);
    container.appendChild(commentDiv);

    /* Existing client reply (if any) */
    if (flag.clientReply) {
      var replyDiv = document.createElement('div');
      replyDiv.style.cssText =
        'padding:10px 14px;background:#eff6ff;border-top:1px solid #bfdbfe;font-size:13px;color:#1e40af;line-height:1.5;';
      replyDiv.innerHTML =
        '<strong>\u2709\ufe0f Your reply:</strong> ' + escHtml(flag.clientReply) +
        (flag.clientRepliedAt ? '<div style="font-size:11px;color:#6b7280;margin-top:4px;">' +
          new Date(flag.clientRepliedAt).toLocaleString('en-CA', { timeZone: 'America/Toronto', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) +
        '</div>' : '');
      container.appendChild(replyDiv);
    }

    /* Reply action area */
    var replyArea = document.createElement('div');
    replyArea.style.cssText =
      'padding:8px 14px;background:#fafafa;border-top:1px solid #f0f0f0;';

    if (flag.clientReply) {
      /* Already replied — show edit link */
      var editLink = document.createElement('button');
      editLink.type = 'button';
      editLink.style.cssText =
        'background:none;border:none;color:#8B0000;font-size:12px;font-weight:600;cursor:pointer;padding:0;font-family:inherit;';
      editLink.textContent = '\u270f\ufe0f Edit reply';
      editLink.onclick = function () { showReplyEditor(container, flagKey, flag.clientReply || ''); };
      replyArea.appendChild(editLink);
    } else {
      /* No reply yet — show reply button */
      var replyBtn = document.createElement('button');
      replyBtn.type = 'button';
      replyBtn.style.cssText =
        'display:inline-flex;align-items:center;gap:5px;padding:6px 14px;background:#8B0000;color:#fff;' +
        'border:none;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;transition:background .15s;';
      replyBtn.innerHTML = '\u21a9\ufe0f Reply to consultant';
      replyBtn.onmouseover = function () { this.style.background = '#6B0000'; };
      replyBtn.onmouseout  = function () { this.style.background = '#8B0000'; };
      replyBtn.onclick = function () { showReplyEditor(container, flagKey, ''); };
      replyArea.appendChild(replyBtn);
    }
    container.appendChild(replyArea);

    /* Remove old flag note if exists */
    if (parentEl) {
      var existing = parentEl.querySelector('[data-tdot-flag="' + flagKey + '"]');
      if (existing) existing.remove();
      parentEl.appendChild(container);
    }
    return container;
  }

  function showReplyEditor(container, flagKey, existingReply) {
    /* Remove any existing editor in this container */
    var old = container.querySelector('.tdot-reply-editor');
    if (old) old.remove();

    var editor = document.createElement('div');
    editor.className = 'tdot-reply-editor';
    editor.style.cssText =
      'padding:12px 14px;background:#f0f7ff;border-top:1px solid #bfdbfe;';

    var ta = document.createElement('textarea');
    ta.placeholder = 'Type your reply or question for your consultant...';
    ta.value = existingReply;
    ta.style.cssText =
      'width:100%;min-height:70px;border:1px solid #93c5fd;border-radius:6px;padding:8px 10px;' +
      'font-size:13px;font-family:inherit;line-height:1.5;resize:vertical;box-sizing:border-box;' +
      'color:#1e293b;background:#fff;';
    editor.appendChild(ta);

    var actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;margin-top:8px;justify-content:flex-end;';

    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.style.cssText =
      'padding:6px 16px;background:#e5e7eb;color:#374151;border:none;border-radius:6px;' +
      'font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;';
    cancelBtn.onclick = function () { editor.remove(); };

    var sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.textContent = 'Send Reply';
    sendBtn.style.cssText =
      'padding:6px 16px;background:#8B0000;color:#fff;border:none;border-radius:6px;' +
      'font-size:12px;font-weight:700;cursor:pointer;font-family:inherit;transition:background .15s;';
    sendBtn.onmouseover = function () { this.style.background = '#6B0000'; };
    sendBtn.onmouseout  = function () { this.style.background = '#8B0000'; };

    sendBtn.onclick = async function () {
      var reply = ta.value.trim();
      if (!reply) { alert('Please type a reply before sending.'); return; }

      sendBtn.disabled = true;
      sendBtn.textContent = 'Sending...';

      try {
        var formKey = container.getAttribute('data-tdot-formkey') || FORM_KEY;
        var fieldKey = flagKey;
        /* For multi-member, extract the real formKey from the flag key prefix */
        if (IS_MULTI) {
          var match = flagKey.match(/^__([^_]+(?:-[^_]+)*)__(.+)$/);
          if (match) {
            formKey = match[1] + FORM_KEY_SUFFIX;
            fieldKey = match[2];
          }
        }

        if (_serverLoadFailed || !_serverLoadSettled) {
          alert('Replies are paused: your saved answers could not be loaded (temporary server issue). Please refresh the page in a few minutes and try again.');
          return;
        }
        var res = await fetch('/q/' + encodeURIComponent(CASE_REF) + '/reply-flag', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ token: TOKEN, formKey: formKey, fieldKey: fieldKey, reply: reply }),
        });
        if (!res.ok) throw new Error('Server error ' + res.status);

        /* Rebuild the flag note to show the saved reply */
        var parentEl = container.parentElement;
        var flag = { comment: container.getAttribute('data-tdot-comment') || '', clientReply: reply, clientRepliedAt: new Date().toISOString() };
        var memberFk = container.getAttribute('data-tdot-formkey') || '';
        container.remove();
        buildFlagNote(flagKey, flag, parentEl, memberFk || undefined);
      } catch (err) {
        alert('Could not send reply: ' + err.message);
        sendBtn.disabled = false;
        sendBtn.textContent = 'Send Reply';
      }
    };

    actions.appendChild(cancelBtn);
    actions.appendChild(sendBtn);
    editor.appendChild(actions);
    container.appendChild(editor);
    ta.focus();
  }

  async function loadAndApplyFlags() {
    try {
      var res = await fetch(
        '/q/' + encodeURIComponent(CASE_REF) + '/flags' +
        '?t=' + encodeURIComponent(TOKEN) + '&formKey=' + encodeURIComponent(FORM_KEY),
        { method: 'GET' }
      );
      if (!res.ok) return;
      var data = await res.json();
      if (!data.flags || !Object.keys(data.flags).length) return;

      var fields = collectFields();
      for (var fi = 0; fi < fields.length; fi++) {
        var f    = fields[fi];
        var flag = data.flags[f.key];
        if (!flag) continue;

        /* Highlight the input */
        f.el.style.borderColor = '#f97316';
        f.el.style.outline     = '2px solid #fed7aa';

        /* Insert flag note + reply UI below the input */
        var parent = f.el.parentElement;
        if (parent) buildFlagNote(f.key, flag, parent);
      }

      /* Banner at top of page */
      var flagCount = Object.keys(data.flags).length;
      var banner = document.createElement('div');
      banner.style.cssText =
        'position:sticky;top:0;z-index:91;background:#fff7ed;border-bottom:2px solid #fed7aa;' +
        'padding:10px 24px;font-family:Segoe UI,sans-serif;font-size:14px;color:#92400e;' +
        'display:flex;align-items:center;gap:10px;';
      banner.innerHTML =
        '<span style="font-size:18px">\ud83d\udea9</span>' +
        '<strong>Your consultant has flagged ' + flagCount + ' item' + (flagCount !== 1 ? 's' : '') +
        ' for correction.</strong> Scroll down to see the highlighted fields, update your answers, then click Save.';
      document.body.insertBefore(banner, document.body.firstChild);
    } catch (err) {
      console.error('[TDOT] Flags load error:', err);
    }
  }

  function escHtml(s) {
    return String(s || '')
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }

  /* ── Multi-member flags ── */

  async function loadAndApplyFlagsForMember(memberKey) {
    try {
      var res = await fetch(
        '/q/' + encodeURIComponent(CASE_REF) + '/flags' +
        '?t=' + encodeURIComponent(TOKEN) + '&formKey=' + encodeURIComponent(memberKey + FORM_KEY_SUFFIX),
        { method: 'GET' }
      );
      if (!res.ok) return;
      var data = await res.json();
      if (!data.flags || !Object.keys(data.flags).length) return;

      var fields = collectFields();
      var memberFields = fields.filter(function(f) { return getMemberKeyForEl(f.el) === memberKey; });
      var flagCount = 0;

      for (var fi = 0; fi < memberFields.length; fi++) {
        var f    = memberFields[fi];
        var flag = data.flags[f.key];
        if (!flag) continue;
        flagCount++;

        f.el.style.borderColor = '#f97316';
        f.el.style.outline     = '2px solid #fed7aa';

        var parent = f.el.parentElement;
        if (parent) buildFlagNote(f.key, flag, parent, memberKey + FORM_KEY_SUFFIX);
      }

      if (flagCount > 0) {
        /* Find the member section header and add a flag indicator */
        var section = document.querySelector('[data-member-key="' + memberKey + '"]');
        if (section) {
          var header = section.querySelector('.mm-member-header') || section.querySelector('.top-accordion-header, .applicant-header, .accordion-header');
          if (header) {
            var badge = document.createElement('span');
            badge.style.cssText = 'display:inline-block;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600;background:#fff7ed;color:#92400e;border:1px solid #fed7aa;margin-left:8px;';
            badge.textContent = '\ud83d\udea9 ' + flagCount + ' flag' + (flagCount !== 1 ? 's' : '');
            header.appendChild(badge);
          }
        }
      }
    } catch (err) {
      console.error('[TDOT] Flags load error for ' + memberKey + ':', err);
    }
  }

  /* ── Pre-fill ── */

  async function expandTableRows(savedFields, scopeEl) {
    /* Build a map: tableId slug → max row index found in saved data.
     *
     * Keys are produced by slugify() of "section--tbl-{tableid}--r{N}--{header}".
     * slugify collapses every run of non-alphanumeric chars to a SINGLE dash,
     * so the actual stored key looks like "...-tbl-{tableid}-r{N}-{header}".
     * The match below uses single-dash separators with a non-greedy capture so
     * a multi-dash table id (e.g. "ma-flagged") is captured correctly up to the
     * "-r{N}-" boundary. */
    var tableMaxRow = {};
    var parsedSlug  = [];
    for (var i = 0; i < savedFields.length; i++) {
      var key   = savedFields[i].key;
      var match = key.match(/-tbl-(.+?)-r(\\d+)-/);
      parsedSlug.push(match ? match[1] : null);
      if (match) {
        var tblSlug = match[1];
        var rowNum  = parseInt(match[2], 10);
        if (!tableMaxRow[tblSlug] || tableMaxRow[tblSlug] < rowNum) {
          tableMaxRow[tblSlug] = rowNum;
        }
      }
    }

    var root = scopeEl || document;
    var tables = root.querySelectorAll('.dynamic-table');
    /* Saved rows whose key names none of these tables (pre-2026-08-19 keys could
       be cut before their "-r{N}-" part) still tell how many rows a table had:
       rowsFromLabels reads them by section + column headers. Without this those
       rows never get a box and their answers stay hidden (review 2026-09-16). */
    var domSlugs = {};
    for (var tsi = 0; tsi < tables.length; tsi++) domSlugs['t:' + slugify(tables[tsi].id || ('table-' + tsi))] = true;
    var looseRows = [];
    for (var lri = 0; lri < savedFields.length; lri++) {
      if (!parsedSlug[lri] || domSlugs['t:' + parsedSlug[lri]] !== true) looseRows.push(savedFields[lri]);
    }
    var tableInfo = [];
    for (var tii = 0; tii < tables.length; tii++) {
      var tiSlug = slugify(tables[tii].id || ('table-' + tii));
      /* A cloned member's table id is prefixed ("member-1-sp-history") while the
         saved key carries the original ("sp-history") — offer both. */
      var tiBare = tiSlug.replace(/^[a-z0-9]+-/, '');
      tableInfo.push({ section: getSectionContext(tables[tii]) + ' › Table', headers: tableHeadersOf(tables[tii]),
        slugs: tiBare !== tiSlug ? [tiSlug, tiBare] : [tiSlug] });
    }
    for (var ti = 0; ti < tables.length; ti++) {
      var table   = tables[ti];
      var tblSlug = slugify(table.id || ('table-' + ti));
      var maxRow  = tableMaxRow[tblSlug];
      /* The larger of the key count and the label count: old keys can parse for
         rows 1-9 yet be cut before "-r10-", hiding rows from 10 on. */
      var labelMax = labelRowCount(looseRows, tableInfo, ti);
      if (labelMax > (maxRow || 0)) maxRow = labelMax;
      if (!maxRow) continue;

      var currentRows = table.querySelectorAll('tbody tr').length;
      var needed      = maxRow - currentRows;
      if (needed <= 0) continue;

      /* Find the "Add Row" / "Add Entry" button associated with this table.
       *
       * The button is identified by its onclick referencing this table's id,
       * e.g. onclick="addRow('tbl-ma-travel', [...])". The button often lives
       * OUTSIDE the table's immediate parent (typically as a sibling .table-actions
       * div), so we widen the search to the nearest accordion ancestor and fall
       * back to a document-scoped match by table.id substring. */
      var container = table.closest('.sub-accordion-body, .accordion-body, .top-accordion-body, .applicant-body') || table.parentElement;
      var addBtn    = null;
      function findAddBtnIn(scope) {
        if (!scope) return null;
        var btns = scope.querySelectorAll('button, .btn-add');
        for (var bi = 0; bi < btns.length; bi++) {
          var onclick = btns[bi].getAttribute('onclick') || '';
          /* Must reference THIS table's id — matching just "addRow" would
             grab the first add-row button in the container, which is wrong
             when multiple dynamic tables share one accordion body. */
          if (onclick.indexOf("'" + table.id + "'") !== -1) return btns[bi];
        }
        return null;
      }
      addBtn = findAddBtnIn(container) || findAddBtnIn(root) || findAddBtnIn(document);
      if (!addBtn) continue;
      for (var ri = 0; ri < needed; ri++) { addBtn.click(); }
    }
  }

  /* Set when any loaded field was auto-seeded from the client's intake/pre-consult
     answers (source:"prefill"); drives the review banner shown once per page. */
  var _prefillSeen = false;
  function showPrefillBanner() {
    if (document.getElementById("tdot-prefill-banner")) return;
    var b = document.createElement("div");
    b.id = "tdot-prefill-banner";
    b.style.cssText = "margin:14px auto;max-width:900px;padding:12px 16px;border:1px solid #bfdbfe;background:#eff6ff;color:#1e3a5f;border-radius:10px;font-size:14px;line-height:1.5;display:flex;gap:10px;align-items:flex-start;";
    var icon = document.createElement("span");
    icon.textContent = "ℹ️";
    icon.style.cssText = "font-size:16px;flex-shrink:0;line-height:1.4;";
    var msg = document.createElement("div");
    var strong = document.createElement("strong");
    strong.textContent = "Some answers were pre-filled from your earlier forms.";
    msg.appendChild(strong);
    msg.appendChild(document.createTextNode(" Please review each pre-filled answer and correct anything that has changed before you submit."));
    b.appendChild(icon);
    b.appendChild(msg);
    if (document.body && document.body.firstChild) document.body.insertBefore(b, document.body.firstChild);
    else if (document.body) document.body.appendChild(b);
  }

  async function prefillMemberSection(memberKey, sectionEl) {
    /* The full storage key. Multi-member sections pass the BARE member key and
       need the suffix appended; the single-member call passes FORM_KEY, which
       the server already built WITH the suffix ('primary-additional' on the
       dual-form additional view) — appending again produced the doubled key
       'primary-additional-additional', so saved answers never pre-filled back
       and the local backup was read from the wrong slot. */
    var fullKey = sectionEl ? (memberKey + FORM_KEY_SUFFIX) : FORM_KEY;
    /* Load saved data for this member from the server */
    var serverFields = [];
    try {
      var res = await fetch(
        '/q/' + encodeURIComponent(CASE_REF) + '/data' +
        '?t=' + encodeURIComponent(TOKEN) + '&formKey=' + encodeURIComponent(fullKey),
        { method: 'GET' }
      );
      if (res.ok) {
        var data = await res.json();
        if (data.fields && Array.isArray(data.fields)) {
          /* The server strips pre-fix statutory placeholder pairs; strip again
             here so an older server response can never restore a fake tick. */
          serverFields = stripLegacyStatutoryPairs(data.fields);
          if (serverFields.some(function(f){ return f && f.source === "prefill"; })) _prefillSeen = true;
        }
      } else {
        /* 503 (storage outage) or any other failure: the server has data we
           cannot see. Freeze server writes so we never replace it blind. */
        _serverLoadFailed = true;
        showServerLoadFailedBanner();
        console.warn('[TDOT] Server could not return saved answers (' + res.status + ') for ' + memberKey + ' \u2014 server saves are paused.');
      }
    } catch (fetchErr) {
      _serverLoadFailed = true;
      showServerLoadFailedBanner();
      console.warn('[TDOT] Could not reach server for pre-fill (' + memberKey + ').', fetchErr);
    }

    /* Local backup */
    var localKey = 'tdot_form_' + CASE_REF + '_' + fullKey;
    var localFields = [];
    /* True when the backup was typed on the OTHER edition of this form (a
       page whose save was refused, then reloaded): it must never replace the
       server's copy — see STALE_EDITION_JS. */
    var localOtherEdition = false;
    try {
      /* Also drops a kept copy older than 30 days. */
      var keptCopy = readKeptCopy(localStorage, CASE_REF, fullKey, Date.now());
      var raw = localStorage.getItem(localKey);
      /* The backup may have been written by the OLD engine: drop its statutory placeholder pairs. */
      if (raw) {
        var obj = JSON.parse(raw);
        localFields = stripLegacyStatutoryPairs(Array.isArray(obj.fields) ? obj.fields : []);
        localOtherEdition = backupIsOtherEdition(obj, keptCopy, FORM_FILE);
      }
    } catch (e) {}

    /* A box the form marks data-no-backup (the OINP account login) is never
       taken from this device and does not count in the contest below — see
       noBackupBoxes. null on every page that has no such box: then every
       line here does exactly what it did before. */
    var marked = noBackupBoxes(sectionEl ? memberKey : null);
    if (marked) localFields = localFields.filter(function(f) { return !isNoBackupAnswer(f, marked); });
    var serverFilledAll = serverFields.filter(function(f) { return f.value && f.value.trim(); }).length;
    var serverFilled = marked
      ? serverFields.filter(function(f) { return f.value && f.value.trim() && !isNoBackupAnswer(f, marked); }).length
      : serverFilledAll;
    var localFilled  = localFields.filter(function(f) { return f.value && f.value.trim(); }).length;
    var sourceFields;
    var otherEditionRecovered = 0;
    var serverOnlyFields = null;   /* the server copy as it came, before anything from the other edition's backup was added */
    if (localOtherEdition) {
      /* The server copy is the source; the other edition's backup only fills
         what the server copy has empty. No count contest. */
      sourceFields = serverFields;
      if (localFilled > 0) {
        serverOnlyFields = JSON.parse(JSON.stringify(serverFields));
        otherEditionRecovered = overlayOtherEditionBackup(serverFields, localFields);
      }
    } else if (localFilled > serverFilled) {
      sourceFields = localFields;
      /* The device copy wins — but a marked box still shows what the saved
         file holds (the device copy holds nothing for it). */
      if (marked) {
        for (var ni = 0; ni < serverFields.length; ni++) {
          if (isNoBackupAnswer(serverFields[ni], marked)) sourceFields.push(serverFields[ni]);
        }
      }
    } else {
      sourceFields = serverFields;
      if (localFilled > 0 && serverFilled > 0) {
        /* Overlay: the server copy wins on count, but answers typed on THIS
           device that the server copy lacks (e.g. typed during a write-freeze
           and kept only locally) must not be discarded by the count contest —
           fill the server copy's EMPTY fields from the local backup. */
        var srvByKey = {};
        for (var oi = 0; oi < serverFields.length; oi++) { var sfd = serverFields[oi]; if (sfd && sfd.key) srvByKey[sfd.key] = sfd; }
        var recovered = 0;
        for (var li = 0; li < localFields.length; li++) {
          var lfd = localFields[li];
          if (!lfd || !lfd.key || !lfd.value || !lfd.value.trim()) continue;
          var hit = srvByKey[lfd.key];
          if (hit && (!hit.value || !hit.value.trim())) { hit.value = lfd.value; recovered++; }
          else if (!hit) { serverFields.push(lfd); srvByKey[lfd.key] = lfd; recovered++; }
        }
        if (recovered) {
          console.log('[TDOT] Restored ' + recovered + ' locally saved answer(s) missing from the server copy.');
          _localNewerThanServer = true; /* sync the recovered values on the next save */
        }
      }
    }
    var sourceFilled = localOtherEdition ? (serverFilledAll + otherEditionRecovered) : Math.max(serverFilledAll, localFilled);
    if (!sourceFilled) return;

    console.log('[TDOT] Pre-filling ' + memberKey + ': ' + sourceFilled + ' non-empty fields.');

    /* Expand dynamic tables within this member's section only */
    await expandTableRows(sourceFields, sectionEl);
    invalidateCache();

    /* Build lookup maps. Match labels apostrophe-insensitively: our seeded
       labels use a straight apostrophe, but some forms author them with a
       curly one (&rsquo;), so "Spouse's Date of Birth" would otherwise miss. */
    function normLbl(s){ return (s || '').replace(/[‘’ʼ]/g, "'").trim().toLowerCase(); }

    /* Get fields within this member section only */
    var fields = collectFields();
    var memberFields = sectionEl
      ? fields.filter(function(f) { return getMemberKeyForEl(f.el) === memberKey; })
      : fields;

    /* Which saved answer each box receives (RESTORE_MATCH_JS): a box whose own
       key is in the saved file takes THAT answer even when it is empty, so a
       blank box can never be filled with another person's answer; ambiguous
       pre-2026-08-19 keys and intake pre-fill still place by label. */
    var planned = planRestoreValues(memberFields, sourceFields, normLbl);
    if (localOtherEdition && otherEditionRecovered) {
      /* Did a box actually receive an answer from the other edition's backup?
         Only then is there something to sync — a backup that found no box
         must not make the page save (a save of an untouched pre-filled page
         would turn our pre-fill into "client answers"). */
      var plannedServerOnly = planRestoreValues(memberFields, serverOnlyFields, normLbl);
      var boxesRecovered = 0;
      for (var pi = 0; pi < planned.length; pi++) { if (planned[pi] !== plannedServerOnly[pi]) boxesRecovered++; }
      if (boxesRecovered) {
        console.log('[TDOT] Restored ' + boxesRecovered + ' answer(s) from this device that were typed on the other edition of the form.');
        _localNewerThanServer = true; /* sync the recovered values on the next save */
      }
    }

    var matched = 0;
    for (var fi = 0; fi < memberFields.length; fi++) {
      var f   = memberFields[fi];
      var val = planned[fi];
      if (val) {
        setFieldValue(f, val);
        matched++;
        try {
          /* Dispatch change to trigger toggleConditional on the element that has the onchange handler */
          if (f._radioName) {
            var checkedR = document.querySelector('input[type="radio"][name="' + f._radioName + '"]:checked');
            if (checkedR) checkedR.dispatchEvent(new Event('change', { bubbles: true }));
          } else {
            f.el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        } catch (e) {}
      }
    }
    console.log('[TDOT] Pre-fill ' + memberKey + ': ' + matched + ' fields matched.');
    if (localFilled > serverFilled && !localOtherEdition) _localNewerThanServer = true;
  }

  async function loadAndPrefill() {
    _hydrating = true;   // programmatic fills below must NOT dirty the form or trigger auto-save
    try {
      if (IS_MULTI) {
        /* ── Multi-member pre-fill: load each member's data ── */
        var memberSections = document.querySelectorAll('[data-member-key]');
        for (var si = 0; si < memberSections.length; si++) {
          var mk = memberSections[si].getAttribute('data-member-key');
          await prefillMemberSection(mk, memberSections[si]);
        }
        updateProgressUI();
      } else {
        /* ── Single-member pre-fill (original logic) ── */
        await prefillMemberSection(FORM_KEY, null);
        updateProgressUI();
      }
    } catch (err) {
      console.error('[TDOT] Pre-fill error:', err);
    } finally {
      _hydrating = false;
      _serverLoadSettled = true;
    }
    /* Reveal the review banner once if any answer was auto-filled from intake. */
    if (_prefillSeen) showPrefillBanner();
    /* The client's own local backup was ahead of the server — let that sync
       (now that hydration is done, markDirty takes effect). Pre-filled-only
       forms stay clean, so the seeded file keeps its source tag until the
       client actually edits and saves. */
    if (_localNewerThanServer) markDirty();
  }

  /* ── Multi-member DOM setup ── */

  var _memberBlueprint = null;

  /* Which sub-sections to KEEP per member type (matched case-insensitively against header text).
     Types not listed here keep ALL sub-sections (spouse, worker spouse, sponsor). */
  var KEEP_SECTIONS_FOR = {
    'Dependent Child': ['profile', 'personal', 'passport', 'flagged'],
    'Parent':          ['profile', 'personal', 'passport', 'address', 'contact', 'flagged'],
    'Sibling':         ['profile', 'personal', 'passport', 'flagged'],
  };

  var MEMBER_ICONS = {
    'Principal Applicant':        '👤',
    'Spouse / Common-Law Partner': '💑',
    'Dependent Child':            '👶',
    'Sponsor':                    '🏠',
    'Worker Spouse':              '👷',
    'Parent':                     '👨‍👩‍👧',
    'Sibling':                    '👫',
  };

  function findTopSections() {
    /* Preferred: forms authored with explicit top-level wrappers. */
    var explicit = document.querySelectorAll('.top-accordion, .applicant-accordion');
    if (explicit.length) return Array.prototype.slice.call(explicit);
    /* Fallback: forms authored with plain .accordion at the top level (no wrapper,
       e.g. Study Permit / PR Card / Super Visa). Take only the .accordion sections
       that are NOT nested inside another accordion (those are sub-sections). */
    var all = document.querySelectorAll('.accordion');
    return Array.prototype.filter.call(all, function(a) {
      return !a.parentElement || !a.parentElement.closest('.accordion, .sub-accordion');
    });
  }

  function findSectionHeader(section) {
    /* .accordion-header last so explicit wrappers win when both are present. */
    return section.querySelector('.top-accordion-header, .applicant-header, .accordion-header');
  }

  function findSectionBody(section) {
    return section.querySelector('.top-accordion-body, .applicant-body, .accordion-body');
  }

  /* A top section is a per-member "dependent template" if it's explicitly marked,
     or its header names a dependent. Used to avoid destroying principal-applicant
     sections on forms that have no dependent template (e.g. Visitor Record/Ext). */
  function isDependentTemplateSection(section) {
    if (section.hasAttribute && section.hasAttribute('data-member-template')) return true;
    var h = findSectionHeader(section);
    return !!(h && /dependent/i.test(h.textContent || ''));
  }

  /* A form with SEVERAL top-level sections and no dependent template is the
     applicant's whole questionnaire (Super Visa, Study Permit, PR Card / PRTD,
     Visitor Record): every person on the case answers all of it. Each member —
     the principal too — gets one wrapper carrying data-member-key, with a
     banner and every section inside. A field's section path then keeps the
     section heading ("Section 1 – Profile Details › Personal Details"): the
     very key the single-applicant page writes, so a case that gains its second
     member keeps every answer by key (2026-10-24, case 2026-SV-021: the second
     parent used to get a copy of Section 1 only). The principal's sections are
     MOVED into their wrapper (ids and the form's own listeners stay); members
     get clones. One-section forms (the work permits) and template forms keep
     the section itself as the member element, exactly as before. */
  function memberWrapper() {
    var wrap = document.createElement('div');
    wrap.className = 'mm-member';
    var header = document.createElement('div');
    header.className = 'mm-member-header';
    wrap.appendChild(header);
    return wrap;
  }

  function fullFormBlueprint(topSections) {
    var wrap = memberWrapper();
    for (var i = 0; i < topSections.length; i++) wrap.appendChild(topSections[i].cloneNode(true));
    return wrap;
  }

  function wrapPrimarySections(topSections) {
    var primaryMember = null;
    for (var i = 0; i < MEMBERS.length; i++) if (MEMBERS[i].key === 'primary') primaryMember = MEMBERS[i];
    var wrap = memberWrapper();
    wrap.setAttribute('data-member-key', 'primary');
    fillMemberHeader(wrap.querySelector('.mm-member-header'), primaryMember || { key: 'primary', type: 'Principal Applicant', label: 'Principal Applicant' });
    topSections[0].parentNode.insertBefore(wrap, topSections[0]);
    for (var j = 0; j < topSections.length; j++) wrap.appendChild(topSections[j]);
    return wrap;
  }

  /* The member's banner: icon + name, a type badge for family, a Submitted badge. */
  function fillMemberHeader(header, member) {
    var chevron = header.querySelector('.chevron');
    var icon = MEMBER_ICONS[member.type] || '👤';
    header.textContent = '';
    header.appendChild(document.createTextNode(icon + '  ' + member.label));
    if (member.type !== 'Principal Applicant') {
      var typeBadge = document.createElement('span');
      typeBadge.className = 'mm-section-badge';
      typeBadge.textContent = member.badge || member.type.split(' / ')[0];
      header.appendChild(typeBadge);
    }
    if (member.status === 'Submitted') {
      var statusBadge = document.createElement('span');
      statusBadge.className = 'mm-member-status submitted';
      statusBadge.textContent = '✅ Submitted';
      header.appendChild(statusBadge);
    }
    if (chevron) header.appendChild(chevron.cloneNode(true));
  }

  function setupMultiMemberDOM() {
    var topSections = findTopSections();
    if (topSections.length === 0) return;

    /* The first section is always the primary applicant */
    var primarySection = topSections[0];

    /* Identify the per-member "dependent template" section(s). They are authored
       explicitly — either marked with data-member-template, or a header that names
       a dependent (e.g. "Dependent Applicant", "Dependent Spouse / Common-Law
       Partner", "Dependent Children"). We clone the first as the blueprint and
       remove ONLY those. Forms whose later top sections are all principal-applicant
       content (e.g. Visitor Record/Extension: Profile, Education, Travel, Statutory)
       have NO dependent template — those sections must be kept, not destroyed. */
    var depSections = [];
    for (var i = 1; i < topSections.length; i++) {
      if (isDependentTemplateSection(topSections[i])) depSections.push(topSections[i]);
    }
    var insertRef;
    if (depSections.length > 0) {
      primarySection.setAttribute('data-member-key', 'primary');
      _memberBlueprint = depSections[0].cloneNode(true);
      for (var di = 0; di < depSections.length; di++) depSections[di].remove();
      insertRef = primarySection;
    } else if (topSections.length > 1) {
      /* No dependent template, several sections: the whole form, per person
         (see memberWrapper above). Cloned before the principal's are moved. */
      _memberBlueprint = fullFormBlueprint(topSections);
      insertRef = wrapPrimarySections(topSections);
    } else {
      /* No dependent template — clone the primary as a stripped blueprint and KEEP
         every principal-applicant section intact. */
      primarySection.setAttribute('data-member-key', 'primary');
      _memberBlueprint = primarySection.cloneNode(true);
      insertRef = primarySection;
    }

    /* Create sections for each non-primary member from the manifest */
    for (var mi = 0; mi < MEMBERS.length; mi++) {
      var m = MEMBERS[mi];
      if (m.key === 'primary') continue;
      var section = createMemberSection(m);
      insertRef.parentNode.insertBefore(section, insertRef.nextSibling);
      insertRef = section;
    }

    /* Add the "Add Family Member" button if there are allowed types AND client
       editing isn't locked (family is consultant-set in the retainer panel). */
    if (!MEMBER_EDITING_LOCKED && ALLOWED_TYPES.length > 0) {
      var addArea = createAddMemberArea();
      insertRef.parentNode.insertBefore(addArea, insertRef.nextSibling);
    }

    /* Add toast element for notifications */
    var toast = document.createElement('div');
    toast.className = 'mm-toast';
    toast.id = 'mm-toast';
    document.body.appendChild(toast);
  }

  function createMemberSection(member) {
    var section = _memberBlueprint.cloneNode(true);
    section.setAttribute('data-member-key', member.key);
    section.style.position = 'relative';
    /* The blueprint is the form's dependent template — on F1 that is
       #spouse-section, which the form ships with an inline display:none until
       the client answers "yes" to an accompanying spouse. A member the
       consultant put on the case is not conditional: clear that inherited
       style or the whole section stays invisible to the client. */
    section.style.display = '';

    /* Update the header text: the wrapper's own banner on a whole-form member,
       else the cloned section's header */
    var header = section.querySelector('.mm-member-header') || findSectionHeader(section);
    if (header) fillMemberHeader(header, member);

    /* Make the body visible / open */
    var body = findSectionBody(section);
    if (body) {
      body.classList.add('open');
      body.style.display = '';
    }

    /* Adjust sub-sections based on member type */
    adjustSectionsForType(section, member.type);

    /* Deduplicate IDs to avoid DOM conflicts */
    deduplicateIds(section, member.key);

    /* Re-attach onclick handlers for accordions inside the clone */
    reattachAccordionHandlers(section);

    /* Add remove button for non-primary, non-submitted members (unless client
       editing is locked — family is consultant-set). */
    if (!MEMBER_EDITING_LOCKED && member.key !== 'primary' && member.status !== 'Submitted') {
      var removeBtn = document.createElement('button');
      removeBtn.className = 'mm-remove-btn';
      removeBtn.title = 'Remove ' + member.label;
      removeBtn.textContent = '✕';
      removeBtn.onclick = function() { removeMemberAction(member.key, member.label); };
      section.appendChild(removeBtn);
    }

    return section;
  }

  function adjustSectionsForType(section, memberType) {
    var keepList = KEEP_SECTIONS_FOR[memberType];
    if (!keepList) return; /* Keep all sections for spouse/worker-spouse/sponsor */

    /* A whole-form member of a trimmed type keeps the FIRST top section only
       — the person's own profile section, whatever the form calls it — exactly
       what the type got before; the keep words trim inside it. */
    var scope = section;
    if (section.classList.contains('mm-member')) {
      var first = null;
      for (var ci = 0; ci < section.children.length; ci++) {
        var kid = section.children[ci];
        if (kid.classList.contains('mm-member-header')) continue;
        if (!first) { first = kid; continue; }
        kid.style.display = 'none';
        kid.setAttribute('data-mm-hidden', 'true');
      }
      if (!first) return;
      scope = first;
    }

    /* Find all sub-accordion sections within this member section */
    var subAccordions = scope.querySelectorAll('.sub-accordion, .accordion');
    for (var i = 0; i < subAccordions.length; i++) {
      var sub = subAccordions[i];
      var subHeader = sub.querySelector('.sub-accordion-header, .accordion-header');
      if (!subHeader) continue;
      var text = (subHeader.textContent || '').toLowerCase();

      var keep = false;
      for (var k = 0; k < keepList.length; k++) {
        if (text.indexOf(keepList[k]) !== -1) { keep = true; break; }
      }
      if (!keep) {
        sub.style.display = 'none';
        sub.setAttribute('data-mm-hidden', 'true');
      }
    }
  }

  function deduplicateIds(section, memberKey) {
    /* The section's OWN id is cloned along with it: every member section kept
       id="spouse-section", so document.getElementById('spouse-section') — what
       the form's own toggleConditional() calls when the PRIMARY applicant
       answers "accompanying spouse: no" — matched the first MEMBER's section
       and hid a real family member's questions. Prefix it like the rest. */
    if (section.id) section.id = memberKey + '-' + section.id;
    var els = section.querySelectorAll('[id]');
    for (var i = 0; i < els.length; i++) {
      els[i].id = memberKey + '-' + els[i].id;
    }
    /* Radio groups are keyed by the name attribute, which is document-wide:
       without prefixing, a cloned member's radios share the group name with the
       primary's (and each other's), so selecting one member's option deselects the
       same question for another member. Prefix the name per member so each member's
       radio group is independent. collectFields reads inp.name into _radioName AFTER
       this runs, so get/setFieldValue resolve the correct per-member group; the
       storage key is section__label (member-agnostic), so saved data is unaffected. */
    var radios = section.querySelectorAll('input[type="radio"][name]');
    for (var r = 0; r < radios.length; r++) {
      radios[r].name = memberKey + '-' + radios[r].name;
    }
    /* Update onchange handlers that reference IDs (toggleConditional calls) */
    var onchangeEls = section.querySelectorAll('[onchange]');
    for (var j = 0; j < onchangeEls.length; j++) {
      var oc = onchangeEls[j].getAttribute('onchange') || '';
      if (oc.indexOf('toggleConditional') !== -1) {
        /* Replace the ID reference inside toggleConditional(this, 'id') */
        onchangeEls[j].setAttribute('onchange',
          oc.replace(/toggleConditional\\(this,\\s*'([^']+)'\\)/,
            "toggleConditional(this,'" + memberKey + "-$1')"));
      }
    }
    /* Update onclick handlers that reference table IDs by string literal.
     * addRow('tableId', [...]) and addChild('containerId', ...) take the target
     * ID as their first argument; without rewriting, "+ Add Row" / "+ Add Child"
     * buttons in cloned member sections click into the primary member's tables. */
    var onclickEls = section.querySelectorAll('[onclick]');
    var REWRITE_FNS = /\\b(addRow|addChild)\\(\\s*'([^']+)'/g;
    for (var k = 0; k < onclickEls.length; k++) {
      var ocClick = onclickEls[k].getAttribute('onclick') || '';
      if (REWRITE_FNS.test(ocClick)) {
        REWRITE_FNS.lastIndex = 0; // reset stateful regex before replace
        onclickEls[k].setAttribute('onclick',
          ocClick.replace(REWRITE_FNS, function(_m, fn, id) {
            return fn + "('" + memberKey + "-" + id + "'";
          }));
      }
    }
  }

  function reattachAccordionHandlers(section) {
    /* The cloned elements have onclick as HTML attributes, which should still work.
       But just in case, re-add handlers for common accordion toggle patterns. */
    var headers = section.querySelectorAll(
      '.top-accordion-header, .applicant-header, ' +
      '.sub-accordion-header, .accordion-header'
    );
    for (var i = 0; i < headers.length; i++) {
      var h = headers[i];
      if (!h.getAttribute('onclick')) {
        (function(header) {
          header.style.cursor = 'pointer';
          header.addEventListener('click', function() {
            var body = header.nextElementSibling;
            if (body) {
              var isOpen = body.classList.contains('open') || body.style.display !== 'none';
              if (isOpen) {
                body.classList.remove('open');
                body.style.display = 'none';
              } else {
                body.classList.add('open');
                body.style.display = '';
              }
            }
          });
        })(h);
      }
    }
  }

  function createAddMemberArea() {
    var area = document.createElement('div');
    area.className = 'mm-add-area';
    area.id = 'mm-add-area';

    var btn = document.createElement('button');
    btn.className = 'mm-add-btn';
    btn.textContent = '+ Add Family Member';
    btn.onclick = function() {
      var menu = document.getElementById('mm-add-menu');
      menu.style.display = menu.style.display === 'none' ? 'flex' : 'none';
    };
    area.appendChild(btn);

    var menu = document.createElement('div');
    menu.className = 'mm-add-menu';
    menu.id = 'mm-add-menu';
    menu.style.display = 'none';

    for (var i = 0; i < ALLOWED_TYPES.length; i++) {
      (function(type) {
        var opt = document.createElement('button');
        opt.className = 'mm-add-option';
        var icon = MEMBER_ICONS[type] || '👤';
        opt.textContent = icon + '  ' + type.split(' / ')[0];
        opt.onclick = function() { addMemberAction(type); };
        menu.appendChild(opt);
      })(ALLOWED_TYPES[i]);
    }

    area.appendChild(menu);
    return area;
  }

  /**
   * Lightweight alternative to setupMultiMemberDOM, used for single-applicant
   * cases on member-capable case types. Adds only the "+ Add Family Member"
   * UI (button + menu + toast container). Does NOT touch the form's section
   * structure — so multi-section forms like F12 (Visitor Visa Extension)
   * keep all their top-level sections, fixing the bug where Sections 2+
   * were being wrongly removed as if they were dependent-section templates.
   *
   * If the client clicks "+ Add Family Member", the existing addMemberAction
   * flow saves the new member to the manifest and reloads the page. On the
   * reloaded page, MEMBERS.length is now > 1, IS_MULTI flips to true, and
   * setupMultiMemberDOM takes over from there.
   */
  function setupAddMemberButtonOnly() {
    if (!ALLOWED_TYPES.length) return;
    var topSections = findTopSections();
    if (topSections.length === 0) return;

    // Insert the add-member UI after the LAST top-level section so it
    // appears at the bottom of the form rather than between Section 1
    // and Section 2.
    var lastSection = topSections[topSections.length - 1];
    var area = createAddMemberArea();
    lastSection.parentNode.insertBefore(area, lastSection.nextSibling);

    // Toast container for the add-member action's success/error messages.
    if (!document.getElementById('mm-toast')) {
      var toast = document.createElement('div');
      toast.className = 'mm-toast';
      toast.id = 'mm-toast';
      document.body.appendChild(toast);
    }
  }

  function mmToast(msg, duration) {
    var el = document.getElementById('mm-toast');
    if (!el) return;
    el.textContent = msg;
    el.style.display = 'block';
    setTimeout(function() { el.style.display = 'none'; }, duration || 3000);
  }

  function addMemberAction(memberType) {
    mmToast('Adding ' + memberType.split(' / ')[0] + '…');
    fetch('/q/' + encodeURIComponent(CASE_REF) + '/add-member', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN, memberType: memberType }),
    })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.ok) {
        mmToast(data.member.label + ' added!');
        setTimeout(function() { window.location.reload(); }, 600);
      } else {
        mmToast('Error: ' + (data.error || 'Could not add'), 4000);
      }
    })
    .catch(function() { mmToast('Network error — try again', 4000); });
  }

  function removeMemberAction(memberKey, memberLabel) {
    if (!confirm('Remove ' + memberLabel + '? Any unsaved answers will be lost.')) return;
    mmToast('Removing ' + memberLabel + '…');
    fetch('/q/' + encodeURIComponent(CASE_REF) + '/remove-member', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN, memberKey: memberKey }),
    })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.ok) {
        mmToast(memberLabel + ' removed.');
        /* Remove the section from DOM */
        var el = document.querySelector('[data-member-key="' + memberKey + '"]');
        if (el) el.remove();
        invalidateCache();
        updateProgressUI();
      } else {
        mmToast('Error: ' + (data.error || 'Could not remove'), 4000);
      }
    })
    .catch(function() { mmToast('Network error — try again', 4000); });
  }

  /* ── Multi-member field helpers ── */

  function getMemberKeyForEl(el) {
    if (!IS_MULTI) return FORM_KEY;
    var section = el.closest('[data-member-key]');
    return section ? section.getAttribute('data-member-key') : FORM_KEY;
  }

  function getActiveMemberKeys() {
    if (!IS_MULTI) return [FORM_KEY];
    var sections = document.querySelectorAll('[data-member-key]');
    var keys = [];
    for (var i = 0; i < sections.length; i++) {
      keys.push(sections[i].getAttribute('data-member-key'));
    }
    return keys;
  }

  function getSerializableFieldsForMember(memberKey) {
    var fields = collectFields();
    var result = [];
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (getMemberKeyForEl(f.el) === memberKey) {
        result.push({ section: f.section, label: f.label, key: f.key, value: getFieldValue(f) });
      }
    }
    return result;
  }

  function getProgressForMember(memberKey) {
    var fields = collectFields();
    var total = 0, filled = 0;
    var optionalSections = findOptionalSections();
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (getMemberKeyForEl(f.el) !== memberKey) continue;
      var val = getFieldValue(f).trim();
      /* Same exclusions as getProgress(): hidden conditionals, mm-hidden
         sub-sections, non-applicable optional sections. */
      if (isExcludedFromProgress(f.el, optionalSections)) continue;
      total++;
      if (val && val !== '-- Select --' && val !== 'Select...' && val !== '') filled++;
    }
    var pct = total > 0 ? Math.round(filled / total * 100) : 0;
    return { total: total, filled: filled, pct: pct };
  }

  /**
   * Collect missing (unfilled) fields for a single member, grouped by section.
   * Mirrors the same conditional/hidden-field exclusions as getProgressForMember
   * so the email only lists fields the client can actually fill in.
   *
   * Returns: { sections: [{ section, fields: [label] }], total }
   */
  function collectMissingFieldsForMember(memberKey) {
    var fields = collectFields();
    var bySection = {}; /* section → array of labels (deduped) */
    var order = [];     /* section insertion order */
    var totalMissing = 0;
    var optionalSections = findOptionalSections();

    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (getMemberKeyForEl(f.el) !== memberKey) continue;

      /* Same exclusions as the progress calc — the email only lists fields
         the client can actually fill in. */
      if (isExcludedFromProgress(f.el, optionalSections)) continue;

      var val = getFieldValue(f).trim();
      if (val && val !== '-- Select --' && val !== 'Select...') continue; /* filled */

      var sec = (f.section || 'General').replace(/\\s*›\\s*Table\\s*$/, ''); /* drop noisy " › Table" suffix */
      var lbl = (f.label || '').replace(/\\s*—\\s*Row\\s+\\d+\\s*$/, '');       /* drop "— Row N" — group rows */
      if (!lbl) continue;

      if (!bySection[sec]) { bySection[sec] = []; order.push(sec); }
      if (bySection[sec].indexOf(lbl) === -1) {
        bySection[sec].push(lbl);
        totalMissing++;
      }
    }

    var sections = [];
    for (var oi = 0; oi < order.length; oi++) {
      sections.push({ section: order[oi], fields: bySection[order[oi]] });
    }
    return { sections: sections, total: totalMissing };
  }

  /* ── Toolbar ── */

  function createToolbar() {
    var bar = document.createElement('div');
    bar.id  = 'tdot-toolbar';
    var memberBadge = MEMBER_LABEL && MEMBER_LABEL !== 'Primary Applicant'
      ? '<span style="display:inline-block;background:rgba(255,255,255,0.15);padding:2px 10px;border-radius:4px;font-size:11px;font-weight:700;margin-right:10px;letter-spacing:.03em">' + MEMBER_LABEL.replace(/</g,'&lt;') + '</span>'
      : '';
    bar.innerHTML =
      '<div>' +
        memberBadge +
        '<div id="tdot-progress" style="display:inline">Loading saved data…</div>' +
      '</div>' +
      '<div id="tdot-actions">' +
        '<span id="tdot-saved-msg"></span>' +
        '<span id="tdot-gate-hint" class="tdot-gate-hint"></span>' +
        /* The two buttons travel together when the bar wraps on a narrow screen.
           On wide screens the group makes no box of its own (display: contents). */
        '<span id="tdot-btns">' +
        '<button class="tdot-btn tdot-btn-save"   id="tdot-save-btn"   onclick="tdotSave()">💾 Save Progress</button>' +
        /* Start disabled — updateSubmitGate() will enable once progress
           reaches SUBMIT_THRESHOLD_PCT. Prevents a flash where the button
           appears clickable before initial getProgress() has run. */
        '<button class="tdot-btn tdot-btn-submit" id="tdot-submit-btn" onclick="tdotSubmit()" disabled>✅ Submit Questionnaire</button>' +
        '</span>' +
      '</div>';
    document.body.appendChild(bar);
  }

  /* ── Navigation tabs (two-form cases) ── */
  ${otherFormUrl ? `
  function createNavTab() {
    var nav = document.createElement('div');
    nav.className = 'tdot-nav-bar';
    var primaryTitle = IS_ADDITIONAL ? OTHER_FORM_TITLE : ${jsEmbed(formTitle || '')};
    var additionalTitle = IS_ADDITIONAL ? ${jsEmbed(formTitle || '')} : OTHER_FORM_TITLE;
    var primaryUrl = IS_ADDITIONAL ? OTHER_FORM_URL : '';
    var additionalUrl = IS_ADDITIONAL ? '' : OTHER_FORM_URL;
    var pHelp = '<span class="tdot-nav-help">${PRIMARY_FORM_HELP_TEXT}</span>';
    var aHelp = '<span class="tdot-nav-help">${ADDITIONAL_FORM_HELP_TEXT}</span>';
    nav.innerHTML =
      (primaryUrl
        ? '<a href="' + primaryUrl + '" class="tdot-nav-tab"><span>📝 ' + primaryTitle + '</span>' + pHelp + '</a>'
        : '<span class="tdot-nav-tab active" style="cursor:default"><span>📝 ' + primaryTitle + '</span>' + pHelp + '</span>') +
      (additionalUrl
        ? '<a href="' + additionalUrl + '" class="tdot-nav-tab"><span>📋 ' + additionalTitle + '</span>' + aHelp + '</a>'
        : '<span class="tdot-nav-tab active" style="cursor:default"><span>📋 ' + additionalTitle + '</span>' + aHelp + '</span>');
    document.body.insertBefore(nav, document.body.firstChild);
  }
  ` : overviewUrl ? `
  function createNavTab() {
    var nav = document.createElement('div');
    nav.className = 'tdot-nav-bar';
    nav.innerHTML = '<a href="' + OVERVIEW_URL + '" class="tdot-nav-tab">← All Forms</a>';
    document.body.insertBefore(nav, document.body.firstChild);
  }
  ` : '/* single-form case — no nav tab */'}

  /* ── Auto-save ── */

  function scheduleAutoSave() {
    _autoSaveTimer = setInterval(function () {
      if (_isDirty) doSave(true);
    }, 60 * 1000); // check every 60 s, only saves when form is modified
  }

  /* ── Expose globals for inline button handlers ── */

  window.tdotSave   = function () { doSave(false); };
  window.tdotSubmit = doSubmit;

  /* ── Initialise ── */

${WRAP_CELLS_JS}

${TOOLBAR_SPACE_JS}

  async function init() {
    /* Set up multi-member DOM before anything else */
    if (IS_MULTI) {
      // True multi-applicant: clone the form per member, hide irrelevant
      // sub-sections, etc. This is destructive on the section structure
      // and only safe to run when there are 2+ members in the manifest.
      setupMultiMemberDOM();
    } else if (!MEMBER_EDITING_LOCKED && ALLOWED_TYPES.length > 0) {
      // Single applicant on a member-capable case type: keep the form
      // exactly as the form file defines it (no destructive changes) but
      // still expose the "+ Add Family Member" button so the client can
      // upgrade the case to multi-applicant. Suppressed when editing is locked
      // (family is consultant-set in the retainer panel).
      setupAddMemberButtonOnly();
    }

    createToolbar();
    watchToolbarSpace();
    ${(overviewUrl || otherFormUrl) ? 'createNavTab();' : ''}

    /* Listen for any field change to update progress, invalidate cache and mark dirty */
    document.addEventListener('change', function () { markDirty(); invalidateCache(); updateProgressUI(); });
    document.addEventListener('input',  function () { markDirty(); invalidateCache(); updateProgressUI(); });

    /* Wrap table cells BEFORE prefill so values land in the textareas; watch for added rows. */
    convertTableCellInputs(document);
    watchTableCells();

    await loadAndPrefill();
    autosizeAllCells();
    if (IS_MULTI) {
      /* Load flags for each member section */
      var memberKeys = getActiveMemberKeys();
      for (var fi = 0; fi < memberKeys.length; fi++) {
        await loadAndApplyFlagsForMember(memberKeys[fi]);
      }
    } else {
      await loadAndApplyFlags();
    }
    updateProgressUI();
    scheduleAutoSave();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
</script>
`;
}

// ─── HTML page builders ───────────────────────────────────────────────────────

/**
 * Read an HTML form file from disk and inject the dynamic script block.
 *
 * @param {{ formFile, caseRef, token, formKey, formTitle, hasAdditionalForm, overviewUrl }} params
 * @returns {string} Complete HTML ready to send to the browser
 */
function buildFormPage({ formFile, caseRef, token, formKey, formTitle, hasAdditionalForm, overviewUrl, memberLabel, members, allowedMemberTypes, otherFormUrl, otherFormTitle, isAdditionalForm, formKeySuffix }) {
  const filePath = path.join(FORMS_DIR, formFile);

  if (!fs.existsSync(filePath)) {
    throw new Error(`Form file not found: ${formFile}`);
  }

  const html   = fs.readFileSync(filePath, 'utf8');
  const script = buildInjectionScript({ caseRef, token, formKey, formTitle, hasAdditionalForm, overviewUrl, memberLabel, members, allowedMemberTypes, otherFormUrl, otherFormTitle, isAdditionalForm, formKeySuffix, formFile });

  // Inject immediately before </body>
  if (html.includes('</body>')) {
    return html.replace('</body>', script + '\n</body>');
  }
  // Fallback: append to end
  return html + script;
}

/**
 * Build the overview page shown for two-form cases.
 * Displays a card for each form with a link to open it.
 *
 * @param {{ caseRef, token, primaryTitle, additionalTitle }} params
 * @returns {string} HTML string
 */
/**
 * Build the overview page showing all members and their forms.
 *
 * @param {{ caseRef, token, members, formFiles, allowedMemberTypes }} params
 *   members: array from getMemberStatuses() with status info
 *   formFiles: { primary, additional? } from resolveForm()
 *   allowedMemberTypes: string[] of member types the client can add
 */
function buildOverviewPage({ caseRef, token, members, formFiles, allowedMemberTypes }) {
  const base     = `/q/${encodeURIComponent(caseRef)}?t=${encodeURIComponent(token)}`;
  const hasTwo   = Boolean(formFiles?.additional);
  const escHtml  = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // Extract clean form titles
  const titleClean = (f) => (f || '').replace(/^\d+\.\s*/, '').replace(/\s*-\s*Questionnaire?.*$/i, '').trim();
  const primaryTitle    = titleClean(formFiles?.primary);
  const additionalTitle = hasTwo ? titleClean(formFiles.additional) : '';

  // Status badge colors
  const statusStyle = (status) => {
    if (status === 'Submitted')   return 'background:#dcfce7;color:#166534;border:1px solid #bbf7d0';
    if (status === 'In Progress') return 'background:#fef9c3;color:#854d0e;border:1px solid #fde68a';
    return 'background:#f3f4f6;color:#6b7280;border:1px solid #e5e7eb'; // Not Started
  };

  const statusIcon = (status) => {
    if (status === 'Submitted')   return '✅';
    if (status === 'In Progress') return '📝';
    return '⬜';
  };

  // Member type display icons
  const memberIcon = (type) => {
    const icons = {
      'Principal Applicant':        '👤',
      'Spouse / Common-Law Partner': '💑',
      'Dependent Child':            '👶',
      'Sponsor':                    '🏠',
      'Worker Spouse':              '👷',
      'Parent':                     '👨‍👩‍👧',
      'Sibling':                    '👫',
    };
    return icons[type] || '👤';
  };

  // Build member cards
  const memberCards = members.map((member) => {
    const icon    = memberIcon(member.type);
    const badge   = `<span style="display:inline-block;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600;${statusStyle(member.status)}">${statusIcon(member.status)} ${escHtml(member.status)}</span>`;
    const isPrimary = member.key === 'primary';

    // Form buttons — one per form file
    let formButtons = '';
    if (hasTwo) {
      formButtons = `
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
          <a href="${base}&f=${encodeURIComponent(member.key)}&form=primary" class="form-btn">
            <span style="display:block">${escHtml(primaryTitle)}</span>
            <span style="display:block;font-size:11px;font-weight:400;opacity:0.82;margin-top:3px">${escHtml(PRIMARY_FORM_HELP_TEXT)}</span>
          </a>
          <a href="${base}&f=${encodeURIComponent(member.key)}&form=additional" class="form-btn form-btn-secondary">
            <span style="display:block">${escHtml(additionalTitle)}</span>
            <span style="display:block;font-size:11px;font-weight:400;opacity:0.82;margin-top:3px">${escHtml(ADDITIONAL_FORM_HELP_TEXT)}</span>
          </a>
        </div>`;
    } else {
      formButtons = `
        <a href="${base}&f=${encodeURIComponent(member.key)}" class="form-btn" style="margin-top:8px">${escHtml(primaryTitle)} →</a>`;
    }

    // Remove button (only for non-primary, non-submitted members)
    const removeBtn = (!isPrimary && member.status !== 'Submitted')
      ? `<button class="remove-btn" onclick="removeMember('${escHtml(member.key)}', '${escHtml(member.label)}')" title="Remove ${escHtml(member.label)}">✕</button>`
      : '';

    return `
    <div class="member-card${member.status === 'Submitted' ? ' submitted' : ''}">
      ${removeBtn}
      <div class="member-header">
        <span class="member-icon">${icon}</span>
        <div>
          <div class="member-label">${escHtml(member.label)}</div>
          <div class="member-type">${escHtml(member.type)}</div>
        </div>
      </div>
      <div style="margin:8px 0">${badge}</div>
      ${formButtons}
    </div>`;
  }).join('');

  // Add Member button (only if there are allowed types)
  const addMemberSection = allowedMemberTypes.length > 0 ? `
    <div class="add-member-section" id="addMemberSection">
      <button class="add-member-btn" onclick="toggleAddMenu()">+ Add Family Member</button>
      <div class="add-menu" id="addMenu" style="display:none">
        ${allowedMemberTypes.map(type => `
          <button class="add-option" onclick="addMember('${escHtml(type)}')">
            ${memberIcon(type)} ${escHtml(type.split(' / ')[0])}
          </button>
        `).join('')}
      </div>
    </div>` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Questionnaire — ${escHtml(caseRef)}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Segoe UI', Arial, sans-serif;
      background: #FAF8F4;
      min-height: 100vh;
      display: flex; flex-direction: column; align-items: center;
      padding: 0;
    }
    .overview-hdr {
      background: #0B1D32; color: #fff;
      padding: 20px 28px; width: 100%;
      display: flex; align-items: center; gap: 16px;
      border-bottom: 3px solid #C9A84C;
      box-shadow: 0 2px 12px rgba(0,0,0,.18);
    }
    .overview-hdr img { height: 40px; object-fit: contain; }
    .overview-wrap { padding: 32px 20px 60px; width: 100%; display: flex; flex-direction: column; align-items: center; }
    .header { text-align: center; margin-bottom: 32px; }
    .header h1 { font-size: 24px; color: #0B1D32; font-weight: 700; }
    .header p  { color: #6b7280; font-size: 14px; margin-top: 6px; }
    .members-grid {
      display: flex; flex-wrap: wrap; gap: 16px;
      justify-content: center; width: 100%; max-width: 920px;
    }
    .member-card {
      background: #FFFFFF; border-radius: 12px; padding: 24px;
      box-shadow: 0 2px 12px rgba(11,29,50,0.06);
      flex: 1 1 280px; min-width: 260px; max-width: 420px;
      display: flex; flex-direction: column;
      position: relative;
      border: 1px solid #E7E2D6;
      transition: border-color 0.2s;
    }
    .member-card:hover { border-color: #C9A84C; }
    .member-card.submitted { border-color: #bbf7d0; background: #fafffe; }
    .member-header {
      display: flex; align-items: center; gap: 12px; margin-bottom: 4px;
    }
    .member-icon { font-size: 28px; }
    .member-label { font-size: 16px; font-weight: 700; color: #0B1D32; }
    .member-type  { font-size: 12px; color: #6B7280; }
    .form-btn {
      display: block; text-align: center;
      padding: 9px 16px; background: #8B0000; color: #fff;
      border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 13px;
      transition: background 0.15s;
    }
    .form-btn:hover { background: #6B0000; }
    .form-btn-secondary { background: #FFFFFF; color: #8B0000; border: 1px solid #8B0000; }
    .form-btn-secondary:hover { background: #FAF1F1; }
    .remove-btn {
      position: absolute; top: 10px; right: 10px;
      background: none; border: 1px solid #e5e7eb; border-radius: 6px;
      width: 28px; height: 28px; cursor: pointer; font-size: 14px; color: #9ca3af;
      display: flex; align-items: center; justify-content: center;
      transition: all 0.15s;
    }
    .remove-btn:hover { background: #fef2f2; border-color: #fca5a5; color: #dc2626; }
    .add-member-section {
      margin-top: 24px; text-align: center; width: 100%; max-width: 920px;
    }
    .add-member-btn {
      padding: 12px 28px; background: #fff; border: 2px dashed #cbd5e1;
      border-radius: 10px; font-size: 14px; font-weight: 600; color: #475569;
      cursor: pointer; transition: all 0.15s;
    }
    .add-member-btn:hover { border-color: #8B0000; color: #8B0000; background: #FAF1F1; }
    .add-menu {
      margin-top: 12px; display: flex; flex-wrap: wrap; gap: 8px;
      justify-content: center;
    }
    .add-option {
      padding: 10px 18px; background: #fff; border: 1px solid #e2e8f0;
      border-radius: 8px; font-size: 13px; font-weight: 500; color: #334155;
      cursor: pointer; transition: all 0.15s;
    }
    .add-option:hover { background: #FAF1F1; border-color: #8B0000; color: #8B0000; }
    .toast {
      position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%);
      background: #0B1D32; color: #fff; padding: 12px 24px; border-radius: 8px;
      font-size: 14px; font-weight: 500; z-index: 999; display: none;
      box-shadow: 0 4px 16px rgba(0,0,0,0.2);
      border-left: 3px solid #C9A84C;
    }
    @media (max-width: 600px) {
      .members-grid { flex-direction: column; }
      .member-card { max-width: 100%; }
    }
  </style>
</head>
<body>
  <header class="overview-hdr">
    <img style="background:#fff;padding:3px 6px;border-radius:6px;" src="${LOGO_URL}" alt="TDOT Immigration">
    <div>
      <div style="font-size:16px;font-weight:700;letter-spacing:.02em;">TDOT Immigration — Client Questionnaire</div>
      <div style="font-size:12px;color:rgba(255,255,255,.65);margin-top:3px;">Case ${escHtml(caseRef)}</div>
    </div>
  </header>
  <div class="overview-wrap">
  <div class="header">
    <h1>Your Questionnaire</h1>
    <p>Case Reference: <strong>${escHtml(caseRef)}</strong></p>
    <p style="margin-top:8px;font-size:13px;color:#6B7280">
      ${members.length > 1
        ? 'Complete the questionnaire for each family member listed below.'
        : hasTwo
          ? 'This case requires two questionnaire forms. Please complete both.'
          : 'Please complete the questionnaire below.'}
    </p>
  </div>

  <div class="members-grid" id="membersGrid">
    ${memberCards}
  </div>

  ${addMemberSection}

  <div class="toast" id="toast"></div>
  </div>

  <script>
  (function() {
    var CASE_REF = ${jsEmbed(caseRef)};
    var TOKEN    = ${jsEmbed(token)};
    var BASE     = ${jsEmbed(base)};

    function showToast(msg, duration) {
      var el = document.getElementById('toast');
      el.textContent = msg;
      el.style.display = 'block';
      setTimeout(function() { el.style.display = 'none'; }, duration || 3000);
    }

    function toggleAddMenu() {
      var menu = document.getElementById('addMenu');
      menu.style.display = menu.style.display === 'none' ? 'flex' : 'none';
    }

    function addMember(memberType) {
      showToast('Adding ' + memberType.split(' / ')[0] + '...');
      fetch('/q/' + encodeURIComponent(CASE_REF) + '/add-member', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TOKEN, memberType: memberType }),
      })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.ok) {
          showToast(data.member.label + ' added successfully!');
          setTimeout(function() { window.location.reload(); }, 800);
        } else {
          showToast('Error: ' + (data.error || 'Could not add member'), 4000);
        }
      })
      .catch(function() { showToast('Network error — please try again', 4000); });
    }

    function removeMember(memberKey, memberLabel) {
      if (!confirm('Remove ' + memberLabel + '? Any unsaved answers will be lost.')) return;
      showToast('Removing ' + memberLabel + '...');
      fetch('/q/' + encodeURIComponent(CASE_REF) + '/remove-member', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TOKEN, memberKey: memberKey }),
      })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.ok) {
          showToast(memberLabel + ' removed.');
          setTimeout(function() { window.location.reload(); }, 800);
        } else {
          showToast('Error: ' + (data.error || 'Could not remove member'), 4000);
        }
      })
      .catch(function() { showToast('Network error — please try again', 4000); });
    }

    // Expose to onclick handlers
    window.toggleAddMenu = toggleAddMenu;
    window.addMember     = addMember;
    window.removeMember  = removeMember;
  })();
  </script>
</body>
</html>`;
}

/**
 * Build the placeholder page shown when no form is available for the case type.
 * (Option B: "Your questionnaire is being prepared.")
 */
function buildPlaceholderPage(caseRef) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Questionnaire — ${caseRef}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Segoe UI', Arial, sans-serif; background: #FAF8F4;
      min-height: 100vh; display: flex; align-items: center; justify-content: center;
      padding: 40px 20px;
    }
    .box {
      background: #FFFFFF; border-radius: 14px; padding: 48px 40px;
      box-shadow: 0 2px 20px rgba(11,29,50,0.07); text-align: center;
      max-width: 520px; width: 100%;
      border-top: 4px solid #C9A84C;
    }
    .icon  { font-size: 52px; margin-bottom: 20px; }
    h1     { font-size: 22px; color: #0B1D32; font-weight: 700; margin-bottom: 14px; }
    p      { font-size: 14px; color: #6B7280; line-height: 1.6; }
    .ref   { margin-top: 20px; font-size: 12px; color: #8B0000; font-weight: 600; }
  </style>
</head>
<body>
  <div class="box">
    <div class="icon">📋</div>
    <h1>Your Questionnaire Is Being Prepared</h1>
    <p>
      Your consultant is currently finalising the questionnaire for your case.
      You will receive an email with a direct link as soon as it is ready.
    </p>
    <p class="ref">Case Reference: ${caseRef}</p>
  </div>
</body>
</html>`;
}

/**
 * Build an error / access-denied page.
 */
function buildErrorPage(message, opts = {}) {
  // opts.notice: not an error at all — e.g. the client has not answered yet
  // (Faran 2026-10-30: staff read "Access Denied" on an empty questionnaire as
  // a permission problem). A calm heading and icon; real errors keep 🔒.
  const escHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const notice = !!opts.notice;
  const heading = opts.title || (notice ? 'Nothing to show yet' : 'Access Denied');
  const icon = opts.icon || (notice ? '📝' : '🔒');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${notice ? escHtml(heading) : 'Access Error'}</title>
  <style>
    body { font-family:'Segoe UI',sans-serif; background:#FAF8F4; display:flex;
           align-items:center; justify-content:center; min-height:100vh; padding:40px 20px; }
    .box { background:#FFFFFF; border-radius:14px; padding:48px 40px; text-align:center;
           box-shadow:0 2px 20px rgba(11,29,50,.07); max-width:480px; width:100%;
           border-top:4px solid ${notice ? '#9CA3AF' : '#C9A84C'}; }
    h1   { color:${notice ? '#0B1D32' : '#8B0000'}; font-size:20px; margin-bottom:12px; }
    p    { color:#6B7280; font-size:14px; line-height:1.6; }
  </style>
</head>
<body>
  <div class="box">
    <div style="font-size:48px;margin-bottom:16px">${icon}</div>
    <h1>${escHtml(heading)}</h1>
    <p>${message || 'This link is invalid or has expired. Please contact your consultant.'}</p>
  </div>
</body>
</html>`;
}

// ─── Review-mode page builder ─────────────────────────────────────────────────

/**
 * Build the CSS + JS block injected into the HTML form for staff review mode.
 * Uses the same field-collection logic as the client script so keys match exactly.
 */
function buildReviewInjectionScript({ caseRef, formKey, staffName, savedFields, savedFlags, members, formKeySuffix }) {
  const isMultiMember = Array.isArray(members) && members.length > 1;
  return `
<!-- TDOT Review Mode — injected by server -->
<style>
${FULL_WIDTH_CSS}
${WRAP_CELLS_CSS}
body { padding-top: 62px !important; }
${isMultiMember ? `
/* Multi-member review styles */
.mm-review-section-label {
  display: inline-flex; align-items: center; gap: 6px;
  background: rgba(255,255,255,0.18); padding: 3px 12px;
  border-radius: 5px; font-size: 12px; font-weight: 700; color: #fff;
  margin-left: 6px;
}
.mm-review-member-divider {
  border: none; border-top: 3px solid #C9A84C; margin: 32px 0 8px;
  position: relative;
}
.mm-member { margin: 0 0 28px; }
.mm-member-header {
  display: flex; align-items: center; flex-wrap: wrap; gap: 10px;
  background: #0B1D32; color: #fff; border-left: 4px solid #C9A84C;
  border-radius: 8px; padding: 12px 18px; margin: 18px 0 10px;
  font-size: 15px; font-weight: 700;
}
` : ''}
#tdot-review-bar {
  position: fixed; top: 0; left: 0; right: 0;
  background: #0B1D32; color: #fff;
  display: flex; align-items: center; justify-content: space-between;
  padding: 0 20px; height: 54px; z-index: 9999;
  box-shadow: 0 3px 16px rgba(0,0,0,0.22);
  border-bottom: 3px solid #C9A84C;
  font-family: 'Segoe UI', Arial, sans-serif; font-size: 13px; gap: 16px;
}
#tdot-review-bar .rb-left  { display: flex; flex-direction: column; gap: 1px; overflow: hidden; }
#tdot-review-bar .rb-title { font-weight: 700; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#tdot-review-bar .rb-sub   { font-size: 11px; color: rgba(255,255,255,.65); white-space: nowrap; }
#tdot-review-bar .rb-right { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
#tdot-flag-count { font-size: 13px; color: rgba(255,255,255,.8); }
#tdot-notify-btn {
  padding: 7px 16px; border: none; border-radius: 6px;
  background: #059669; color: #fff; font-size: 13px; font-weight: 600;
  cursor: pointer; white-space: nowrap;
}
#tdot-notify-btn:hover { background: #047857; }
#tdot-notify-btn:disabled { opacity: .45; cursor: not-allowed; }
#tdot-export-btn:hover { background: rgba(255,255,255,.15) !important; }
#tdot-notify-msg { font-size: 12px; color: #86efac; }

/* Read-only field styling */
input[disabled], select[disabled], textarea[disabled] {
  background: #f9fafb !important;
  color: #374151 !important;
  cursor: default !important;
  opacity: 1 !important;
  border-color: #e5e7eb !important;
}

/* Label-row wrapper (label + flag button side-by-side) */
.tdot-label-row {
  display: flex; align-items: center; justify-content: space-between;
  gap: 8px; margin-bottom: 4px;
}
.tdot-label-row label { margin: 0 !important; flex: 1; }
.tdot-flag-btn {
  flex-shrink: 0;
  background: none; border: 1px solid #d1d5db; border-radius: 5px;
  font-size: 11px; font-weight: 600; color: #6b7280;
  padding: 2px 8px; cursor: pointer; white-space: nowrap;
  transition: background .15s, border-color .15s;
}
.tdot-flag-btn:hover { background: #fff7ed; border-color: #f59e0b; color: #b45309; }
.tdot-not-recorded { margin-top: 4px; font-size: 11px; font-weight: 700; color: #b45309; white-space: normal; }
.tdot-not-recorded-banner { margin: 10px 0 12px; padding: 10px 14px; border-left: 4px solid #f59e0b; background: #fff7ed; color: #7c2d12; font-size: 13px; line-height: 1.45; border-radius: 0 6px 6px 0; }
.tdot-flag-btn.flagged { background: #fff7ed; border-color: #f59e0b; color: #b45309; font-weight: 700; }

/* Flag inline editor */
.tdot-flag-editor {
  margin-top: 8px; background: #fffbeb; border: 1px solid #fde68a;
  border-radius: 8px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px;
}
.tdot-flag-editor textarea {
  width: 100%; border: 1px solid #fcd34d; border-radius: 6px;
  padding: 6px 8px; font-size: 13px; font-family: inherit; resize: vertical;
  min-height: 60px; background: #fff;
}
.tdot-flag-editor .fe-actions { display: flex; gap: 8px; }
.tdot-flag-editor .fe-save {
  padding: 5px 14px; background: #f59e0b; color: #fff;
  border: none; border-radius: 5px; font-size: 12px; font-weight: 700; cursor: pointer;
}
.tdot-flag-editor .fe-save:hover { background: #d97706; }
.tdot-flag-editor .fe-remove {
  padding: 5px 14px; background: #fff; color: #dc2626;
  border: 1px solid #fca5a5; border-radius: 5px; font-size: 12px; font-weight: 600; cursor: pointer;
}
.tdot-flag-editor .fe-remove:hover { background: #fef2f2; }
.tdot-flag-editor .fe-cancel {
  padding: 5px 14px; background: #fff; color: #6b7280;
  border: 1px solid #d1d5db; border-radius: 5px; font-size: 12px; cursor: pointer;
}
.tdot-flag-note {
  margin-top: 8px; background: #fffbeb; border-left: 3px solid #f59e0b;
  padding: 6px 10px; font-size: 12px; color: #92400e; border-radius: 0 6px 6px 0;
}

/* Highlight flagged form-groups */
.form-group.tdot-flagged { background: #fffbeb !important; border-radius: 8px; padding: 8px !important; margin: -8px !important; }

/* ── TDOT brand override: neutralise the form's built-in orange/red palette ── */
.header {
  background: #0B1D32 !important;
  border-bottom: 4px solid #C9A84C !important;
}
.header h1, .header .subtitle { color: #FFFFFF !important; }
.top-accordion-header          { background: #8B0000 !important; }
.top-accordion-header:hover    { background: #6B0000 !important; }
</style>
<script>
(function () {
  'use strict';

  /* ── Server-injected data ── */
  var CASE_REF    = ${jsEmbed(String(caseRef))};
  var FORM_KEY    = ${jsEmbed(String(formKey))};
  var STAFF_NAME  = ${jsEmbed(String(staffName))};
  var SAVED_DATA  = ${jsEmbed(savedFields)};
  var flags       = ${jsEmbed(savedFlags)};
  var REVIEW_MEMBERS = ${jsEmbed(isMultiMember ? members.map(m => ({ key: m.key, type: m.type, badge: m.badge || '', label: m.label, fields: m.fields, flags: m.flags })) : [])};
  var IS_MULTI_REVIEW = REVIEW_MEMBERS.length > 1;
  var REVIEW_KEY_SUFFIX = ${jsEmbed(formKeySuffix || '')};

  /* ── Utilities (identical to client script so keys match) ── */

  function escHtml(s) {
    return String(s || '')
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }

  function slugify(s) {
    return String(s || '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/, '').slice(0, 90);
  }

  function slugifyFull(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/, '');
  }

  function getHeadingText(el) {
    return Array.from(el.childNodes)
      .filter(function (n) {
        return n.nodeType === 3 ||
               (n.nodeType === 1 && !n.classList.contains('chevron') && n.tagName !== 'SPAN');
      })
      .map(function (n) { return n.textContent.trim(); })
      .join(' ').trim();
  }

  function getSectionContext(el) {
    var parts = [], current = el.parentElement;
    while (current && current !== document.body) {
      /* In multi-member review, stop at member section boundary */
      if (IS_MULTI_REVIEW && current.parentElement &&
          current.parentElement.hasAttribute('data-member-key')) break;
      var prev = current.previousElementSibling;
      if (prev) {
        var oc = prev.getAttribute('onclick') || '';
        if (oc.indexOf('toggleTop') !== -1 || oc.indexOf('toggleSub') !== -1 || oc.indexOf('toggleApplicant') !== -1 || oc.indexOf('toggleAccordion') !== -1) {
          var t = getHeadingText(prev);
          if (t) parts.unshift(t);
        }
      }
      current = current.parentElement;
    }
    return parts.join(' \u203a ');
  }

  function getMemberKeyForEl(el) {
    if (!IS_MULTI_REVIEW) return FORM_KEY;
    var section = el.closest('[data-member-key]');
    return section ? section.getAttribute('data-member-key') : FORM_KEY;
  }

  ${STATIC_TABLE_COLLECTOR_JS}
  ${STAT_Q_COLLECTOR_JS}
  ${RESTORE_MATCH_JS}

  function collectFields() {
    var fields = [], seen = [], keyMap = {};
    function makeKey(section, label, el) {
      var mk = IS_MULTI_REVIEW ? getMemberKeyForEl(el) : '';
      var base = slugify(section + '__' + label);
      var counterKey = mk ? mk + '::' + base : base;
      if (keyMap[counterKey] === undefined) { keyMap[counterKey] = 1; return base; }
      keyMap[counterKey]++; return base + '-' + keyMap[counterKey];
    }

    /* .explanation-block: the statutory "please provide complete details" label + textarea (F12/F13) —
       authored outside .form-group, so it was never collected (Gauri 2026-09-04, point 02). */
    var groups = document.querySelectorAll('.form-group, .field-group, .explanation-block');
    for (var gi = 0; gi < groups.length; gi++) {
      var group = groups[gi];
      var lbl   = group.querySelector('label');
      var inp   = group.querySelector('input, select, textarea');
      if (!lbl || !inp || seen.indexOf(inp) !== -1) continue;
      seen.push(inp);
      var labelText = lbl.textContent.trim();
      var section   = getSectionContext(group);
      var entry = { section: section, label: labelText, key: makeKey(section, labelText, inp), el: inp, group: group };
      if (inp.type === 'radio' && inp.name) {
        entry._radioName = inp.name;
        var allRadios = group.querySelectorAll('input[type="radio"][name="' + inp.name + '"]');
        for (var ri = 0; ri < allRadios.length; ri++) { if (seen.indexOf(allRadios[ri]) === -1) seen.push(allRadios[ri]); }
      }
      fields.push(entry);
    }

    var tables = document.querySelectorAll('.dynamic-table');
    for (var ti = 0; ti < tables.length; ti++) {
      var table   = tables[ti];
      var tableId = table.id || ('table-' + ti);
      var headers = [];
      var ths     = table.querySelectorAll('thead th');
      for (var hi = 0; hi < ths.length; hi++) {
        var h = ths[hi].textContent.trim();
        if (h && h.toLowerCase() !== 'remove' && h !== '') headers.push(h);
      }
      var tbody = table.querySelector('tbody');
      if (!tbody) continue;
      /* Add a dedicated Flag column header so data columns stay aligned */
      var theadRow = table.querySelector('thead tr');
      if (theadRow && !theadRow.querySelector('.tdot-flag-th')) {
        var flagTh = document.createElement('th');
        flagTh.className = 'tdot-flag-th';
        flagTh.style.cssText = 'width:70px;min-width:70px;';
        theadRow.insertBefore(flagTh, theadRow.firstChild);
      }

      var rows = tbody.querySelectorAll('tr');
      for (var ri = 0; ri < rows.length; ri++) {
        var row = rows[ri], rowInputs = row.querySelectorAll('input, select, textarea');
        var section2 = getSectionContext(table);
        /* rowKey is set to the FIRST column's cell key (backward-compatible: existing
           flags were stored under that key when the first Flag button was clicked). */
        var rowKey = null;
        for (var ci = 0; ci < headers.length; ci++) {
          var cell = rowInputs[ci];
          if (!cell || seen.indexOf(cell) !== -1) continue;
          seen.push(cell);
          var labelText2 = headers[ci] + ' \u2014 Row ' + (ri + 1);
          /* KEY COLLISION FIX (live bug 2026-08-19, case 2026-ISS-010): slugify
             caps at 90 chars, and on long section paths that cut fell BEFORE
             the "-r{N}-{header}" tail — so every cell of the table shared ONE
             key and a single value smeared across all columns on reload.
             Short keys keep their exact historical form; only keys that would
             truncate switch to a section-trimmed form that always keeps the
             discriminating tail. */
          var full2      = slugifyFull(section2 + '--tbl-' + slugify(tableId) + '--r' + (ri + 1) + '--' + headers[ci]);
          var key2;
          if (full2.length <= 90) { key2 = full2; }
          else {
            var tail2 = '-tbl-' + slugifyFull(tableId) + '-r' + (ri + 1) + '-' + slugifyFull(headers[ci]);
            key2 = slugifyFull(section2).slice(0, Math.max(0, 90 - tail2.length)) + tail2;
          }
          if (rowKey === null) rowKey = key2; /* first valid cell → becomes the row flag key */
          fields.push({ section: section2 + ' \u203a Table', label: labelText2, key: key2, el: cell, group: row, _rowKey: rowKey });
        }
      }
    }

    /* Static label-value tables — the SAME shared collector as the client
       engine (STATIC_TABLE_COLLECTOR_JS), so keys match and a Yes/No radio
       row is one field carrying _radioName. "group" = the row, for flags. */
    collectStaticTableFields({
      seen: seen, fields: fields, makeKey: makeKey, getSectionContext: getSectionContext,
      extra: function (row) { return { group: row }; },
    });

    /* Statutory .stat-q questions — the SAME shared collector as the client
       engine, so the keys match and staff read exactly what the client saved. */
    collectStatQuestionFields({
      seen: seen, fields: fields, getSectionContext: getSectionContext, slugifyFull: slugifyFull,
      extra: function (b) { return { group: b }; },
    });
    return fields;
  }

  function getFieldValue(f) {
    if (f._radioName) {
      var checked = document.querySelector('input[type="radio"][name="' + f._radioName + '"]:checked');
      return checked ? checked.value : '';
    }
    return f.el.value || '';
  }

  /* ── Expand all accordions and conditional sections ── */

  function expandAll() {
    document.querySelectorAll(
      '.accordion-body, .applicant-body, .sub-accordion-body, .open, .active'
    ).forEach(function (el) {
      el.style.display = 'block';
    });
    // Expand ALL collapsible bodies regardless of class naming convention
    document.querySelectorAll('[class*="body"], [class*="content"], [class*="panel"]').forEach(function (el) {
      var s = window.getComputedStyle(el);
      if (s.display === 'none' && el.querySelectorAll('input, select, textarea').length > 0) {
        el.style.display = 'block';
      }
    });
    // NOTE: Do NOT force-show .conditional / .conditional-section here.
    // After prefill, we dispatch change events on selects so the template's
    // own toggleConditional() handlers show/hide them based on saved values.
  }

  /**
   * After prefill, fire change events on selects and checked radios so
   * that the HTML template's inline onchange="toggleConditional(…)"
   * handlers run and show/hide conditional sub-fields based on saved values.
   * For un-prefilled selects/radios (still at default), toggleConditional
   * sees value="" / nothing checked and hides the conditional — which is correct.
   */
  function fireConditionalToggles() {
    /* Selects with an onchange attribute (most templates: F6, F1, F8 …) */
    document.querySelectorAll('select[onchange]').forEach(function (sel) {
      try { sel.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {}
    });
    /* Radio buttons — fire on checked one per group, or first if none checked
       (TRV, Spousal, USA Visa templates). */
    var radioGroups = {};
    document.querySelectorAll('input[type="radio"][onchange]').forEach(function (r) {
      var name = r.getAttribute('name') || '';
      if (!radioGroups[name]) radioGroups[name] = [];
      radioGroups[name].push(r);
    });
    for (var gName in radioGroups) {
      if (!radioGroups.hasOwnProperty(gName)) continue;
      var radios = radioGroups[gName];
      var checked = radios.find(function(r) { return r.checked; });
      /* An UNANSWERED group fires on its "No" option when it has one, so
         value-keyed handlers (F12/F13 toggleRefusalBlock) CLOSE their block
         instead of opening it as if the client had said Yes. */
      var noOpt = radios.find(function(r) { return String(r.value || '').toLowerCase() === 'no'; });
      var target = checked || noOpt || radios[0];
      if (target) {
        try { target.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {}
      }
    }
  }

  /* ── Collapse accordions and attach toggle handlers (review mode) ── */

  function setupAccordionToggles() {
    var HEADER_SEL = '.top-accordion-header, .applicant-header, .sub-accordion-header, .accordion-header';
    var BODY_SEL   = '.top-accordion-body, .applicant-body, .sub-accordion-body, .accordion-body';

    /* Collapse all accordion bodies first */
    document.querySelectorAll(BODY_SEL).forEach(function (body) {
      body.style.display = 'none';
    });

    /* Open just the first top-level accordion so the page is not blank */
    var firstBody = document.querySelector('.top-accordion-body, .applicant-body');
    if (firstBody) firstBody.style.display = 'block';

    /* Chevron indicator styles */
    var chevStyle = document.createElement('style');
    chevStyle.textContent =
      '.tdot-chevron { display: inline-block; margin-left: 8px; transition: transform .2s; font-size: .7em; }' +
      '.tdot-chevron.open { transform: rotate(90deg); }';
    document.head.appendChild(chevStyle);

    /* Attach click handlers to all accordion headers */
    document.querySelectorAll(HEADER_SEL).forEach(function (header) {
      header.style.cursor = 'pointer';
      header.style.userSelect = 'none';
      /* pointer-events might be blocked by makeReadOnly — override for headers */
      header.style.pointerEvents = 'auto';

      /* Remove the template's existing chevron before adding ours */
      var oldChev = header.querySelector('.chevron');
      if (oldChev) oldChev.remove();

      /* Add a chevron indicator */
      var chev = document.createElement('span');
      chev.className = 'tdot-chevron';
      chev.textContent = '\u25B6';
      header.appendChild(chev);

      /* Determine initial state from the body's display */
      var body = header.nextElementSibling;
      if (!body) return;
      var isBody = false;
      BODY_SEL.split(', ').forEach(function (sel) { if (body.matches(sel)) isBody = true; });
      if (!isBody) return;

      if (body.style.display !== 'none') chev.classList.add('open');

      /* Remove any existing inline onclick to avoid double-firing */
      header.removeAttribute('onclick');

      header.addEventListener('click', function (e) {
        /* Don't toggle if clicking a button inside the header (e.g. flag button) */
        if (e.target.tagName === 'BUTTON' || e.target.closest('button')) return;

        var open = body.style.display !== 'none';
        body.style.display = open ? 'none' : 'block';
        chev.classList.toggle('open', !open);
      });
    });
  }

  /* ── Pre-fill from saved data ── */

  function setValue(el, val) {
    if (!el || val === undefined || val === null) return;
    if (el.type === 'radio' && el.name) {
      /* Check the matching radio in the group */
      var radios = document.querySelectorAll('input[type="radio"][name="' + el.name + '"]');
      for (var i = 0; i < radios.length; i++) { radios[i].checked = (radios[i].value === val); }
    } else if (el.tagName === 'SELECT') {
      var opts = Array.prototype.slice.call(el.options);
      var match = opts.find(function(o) { return o.value === val; }) ||
                  opts.find(function(o) { return o.value.toLowerCase() === String(val).toLowerCase(); }) ||
                  opts.find(function(o) { return o.text.toLowerCase() === String(val).toLowerCase(); });
      if (match) { el.value = match.value; }
    } else {
      el.value = val;
    }
  }

  /**
   * For each dynamic table that has saved rows beyond the static HTML's default,
   * click its "Add Row" button the required number of times so the extra rows
   * exist in the DOM before prefill() runs. Without this, saved r2/r3 data has
   * no matching DOM field and gets silently dropped from the review display.
   */
  function expandTableRows(savedFields, scopeEl) {
    var tableMaxRow = {};
    var parsedSlug = [];
    for (var i = 0; i < savedFields.length; i++) {
      var key = savedFields[i].key;
      var match = key.match(/-tbl-(.+?)-r(\\d+)-/);
      parsedSlug.push(match ? match[1] : null);
      if (match) {
        var tblSlug = match[1];
        var rowNum = parseInt(match[2], 10);
        if (!tableMaxRow[tblSlug] || tableMaxRow[tblSlug] < rowNum) {
          tableMaxRow[tblSlug] = rowNum;
        }
      }
    }
    var root = scopeEl || document;
    var tables = root.querySelectorAll('.dynamic-table');
    /* Rows whose key names none of these tables: see the client engine —
       rowsFromLabels reads them by section + column headers. */
    var domSlugs = {};
    for (var tsi = 0; tsi < tables.length; tsi++) {
      var dsl = slugify(tables[tsi].id || ('table-' + tsi));
      domSlugs['t:' + dsl] = true;
      domSlugs['t:' + dsl.replace(/^[a-z0-9]+-/, '')] = true;
    }
    var looseRows = [];
    for (var lri = 0; lri < savedFields.length; lri++) {
      if (!parsedSlug[lri] || domSlugs['t:' + parsedSlug[lri]] !== true) looseRows.push(savedFields[lri]);
    }
    var tableInfo = [];
    for (var tii = 0; tii < tables.length; tii++) {
      var tiSlug = slugify(tables[tii].id || ('table-' + tii));
      /* A cloned member's table id is prefixed ("member-1-sp-history") while the
         saved key carries the original ("sp-history") — offer both. */
      var tiBare = tiSlug.replace(/^[a-z0-9]+-/, '');
      tableInfo.push({ section: getSectionContext(tables[tii]) + ' › Table', headers: tableHeadersOf(tables[tii]),
        slugs: tiBare !== tiSlug ? [tiSlug, tiBare] : [tiSlug] });
    }
    for (var ti = 0; ti < tables.length; ti++) {
      var table = tables[ti];
      var tblSlug = slugify(table.id || ('table-' + ti));
      /* For cloned member sections, the table ID is prefixed (e.g. "spouse-ma-employment")
         but saved keys reference the original slug (e.g. "ma-employment"). Strip any
         leading "memberkey-" prefix before lookup. */
      var maxRow = tableMaxRow[tblSlug];
      if (!maxRow) {
        var stripped = tblSlug.replace(/^[a-z0-9]+-/, '');
        if (stripped !== tblSlug) maxRow = tableMaxRow[stripped];
      }
      /* The larger of the key count and the label count: old keys can parse for
         rows 1-9 yet be cut before "-r10-", hiding rows from 10 on. */
      var labelMax = labelRowCount(looseRows, tableInfo, ti);
      if (labelMax > (maxRow || 0)) maxRow = labelMax;
      if (!maxRow) continue;
      var currentRows = table.querySelectorAll('tbody tr').length;
      var needed = maxRow - currentRows;
      if (needed <= 0) continue;
      /* Find the "Add Row" button. Many forms place the button OUTSIDE the
         table's immediate parent (in a sibling .table-actions div), so we
         widen the search to the nearest accordion ancestor and fall back to
         a root/document scan that matches the button's onclick to this
         table's quoted id. */
      var container = table.closest('.sub-accordion-body, .accordion-body, .top-accordion-body, .applicant-body') || table.parentElement;
      var addBtn = null;
      function findAddBtnIn(scope) {
        if (!scope) return null;
        var btns = scope.querySelectorAll('button, .btn-add');
        for (var bi = 0; bi < btns.length; bi++) {
          var onclick = btns[bi].getAttribute('onclick') || '';
          if (onclick.indexOf("'" + table.id + "'") !== -1) return btns[bi];
        }
        return null;
      }
      addBtn = findAddBtnIn(container) || findAddBtnIn(root) || findAddBtnIn(document);
      if (!addBtn) continue;
      for (var ri = 0; ri < needed; ri++) { addBtn.click(); }
    }
  }

  function prefill(fields) {
    console.log('[TDOT Review] SAVED_DATA entries:', SAVED_DATA.length, '  DOM fields:', fields.length);

    /* ── Self-test: verify el.value assignment works at all ── */
    if (fields.length > 0) {
      var testEl = fields[0].el;
      var prev   = testEl.value;
      testEl.value = '__TDOT_TEST__';
      var testResult = testEl.value;
      testEl.value = prev; // restore
      console.log('[TDOT Review] Value assignment self-test:', testResult === '__TDOT_TEST__' ? 'OK' : 'BROKEN — el.value does not stick! tag=' + testEl.tagName + ' type=' + testEl.type);
    }

    /* Dump first 3 saved entries and field entries for comparison */
    for (var di = 0; di < Math.min(3, SAVED_DATA.length); di++) {
      console.log('[TDOT Review] SAVED_DATA[' + di + ']:', JSON.stringify(SAVED_DATA[di]));
    }
    for (var fi = 0; fi < Math.min(3, fields.length); fi++) {
      console.log('[TDOT Review] field[' + fi + ']: key=' + fields[fi].key + ' label=' + fields[fi].label + ' tag=' + fields[fi].el.tagName);
    }

    /* ── Strategies 1 + 2: the shared restore matcher (RESTORE_MATCH_JS) ──
       A box whose own key is in the file exactly once shows THAT answer — even
       an empty one; ambiguous pre-2026-08-19 keys and renamed boxes place by
       section + label, positionally with blanks counted. Until 2026-09-16 this
       page matched labels across EVERY saved answer, so staff reviewing a
       one-page family form (F1) saw other people's answers in boxes the client
       had left blank. */
    var planned = planRestoreValues(fields, SAVED_DATA, function (x) { return (x || '').trim().toLowerCase(); });
    var matched = 0;
    for (var j = 0; j < fields.length; j++) {
      if (planned[j]) { setValue(fields[j].el, planned[j]); matched++; }
    }
    console.log('[TDOT Review] Restore-matched:', matched);

    /* ── Strategy 3: positional match as LAST resort ── only when the matcher
       placed nothing although the file holds answers (keys AND labels from a
       different form). Once anything matched, saved order and page order can
       legitimately differ, and a positional pass would misplace answers. */
    var savedAnswers = 0;
    for (var sa = 0; sa < SAVED_DATA.length; sa++) {
      if (SAVED_DATA[sa] && SAVED_DATA[sa].value !== undefined && SAVED_DATA[sa].value !== '') savedAnswers++;
    }
    if (matched === 0 && savedAnswers > 0) {
      console.warn('[TDOT Review] Restore match 0 — using positional fallback');
      var limit = Math.min(fields.length, SAVED_DATA.length);
      var posMatched = 0;
      for (var k = 0; k < limit; k++) {
        var pd = SAVED_DATA[k];
        if (pd && pd.value !== undefined && pd.value !== '') {
          setValue(fields[k].el, pd.value);
          posMatched++;
        }
      }
      console.log('[TDOT Review] Positional-matched:', posMatched);
    }
  }

  /* ── Make form read-only via native HTML attributes ──────────────────────
     Earlier this used CSS pointer-events:none + user-select:none on every
     input/select/textarea. That blocked editing — but it also blocked
     EVERYTHING ELSE: staff couldn't place a cursor inside a field, couldn't
     scroll horizontally to see a long value, couldn't drag-select a partial
     string. They had to copy the whole field every time and trim manually.
     For a workflow where staff copy values into IRCC forms dozens of times
     a day, that was a real productivity tax.

     New approach uses HTML's native readonly attribute on text inputs and
     textareas (allows click, focus, scroll, select, copy -- blocks edit) and
     the disabled attribute on selects, checkboxes and radios (no readonly
     equivalent for those). CSS only handles visual styling now; no
     pointer-events blocking. */

  function makeReadOnly() {
    // 1. Inject visual styling (no pointer-events, no user-select blocking).
    var style = document.createElement('style');
    style.textContent =
      /* Read-only text inputs + textareas: greyed background, but cursor
         stays "text" to signal that selection is allowed. Native readonly
         attribute already prevents typing, so the field is non-editable
         but fully navigable. */
      'input[readonly], textarea[readonly] {' +
        'background: #f9fafb !important;' +
        'color: #374151 !important;' +
        'border-color: #e5e7eb !important;' +
        'cursor: text !important;' +
        /* Show the blinking text caret so staff can see exactly where
           their cursor is positioned within a long value. Some browsers
           suppress the caret on readonly inputs by default; this forces
           it to render in the brand red so it stands out against the
           grey background. */
        'caret-color: #8B0000 !important;' +
      '}' +
      /* Add a clear focus ring on read-only fields so staff knows which
         field they have focused and can navigate predictably with Tab /
         Shift-Tab between fields. */
      'input[readonly]:focus, textarea[readonly]:focus {' +
        'outline: 2px solid #8B0000 !important;' +
        'outline-offset: 1px !important;' +
        'border-color: #8B0000 !important;' +
      '}' +
      /* Disabled selects: keep value VISIBLE (opacity:1) and the dropdown
         arrow hidden so it doesn't look interactive. The value text is
         still selectable via the selected-option label, which is what
         most browsers show. */
      'select[disabled] {' +
        'background: #f9fafb !important;' +
        'color: #374151 !important;' +
        'border-color: #e5e7eb !important;' +
        'cursor: default !important;' +
        'opacity: 1 !important;' +
        '-webkit-appearance: none !important;' +
        'appearance: none !important;' +
      '}' +
      /* Disabled checkboxes / radios: state stays visible at full opacity. */
      'input[type="checkbox"][disabled], input[type="radio"][disabled] {' +
        'opacity: 1 !important;' +
        'cursor: default !important;' +
      '}' +
      /* Flag editor stays fully editable. We also explicitly skip flag-
         editor fields when applying the readonly attribute below, but this
         CSS provides a visual fallback in case any field slips through. */
      '.tdot-flag-editor input, .tdot-flag-editor textarea {' +
        'background: #ffffff !important;' +
        'color: #111111 !important;' +
        'cursor: text !important;' +
        'border-color: #fcd34d !important;' +
      '}' +
      '.tdot-flag-editor button, .tdot-flag-btn, #tdot-review-bar button {' +
        'cursor: pointer !important;' +
      '}';
    document.head.appendChild(style);

    // 2. Apply read-only attributes to every existing field. Skip anything
    //    inside the flag editor or the review bar — those must remain
    //    fully interactive. A field added LATER (e.g. when staff opens
    //    a new flag editor) won't have readonly because it's not in the
    //    DOM at this moment, which is exactly what we want.
    var fields = document.querySelectorAll('input, select, textarea');
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];

      // Defensive — skip flag-editor and review-bar elements so future
      // edits to their structure can't accidentally lock them down.
      if (typeof el.closest === 'function' && el.closest('.tdot-flag-editor, #tdot-review-bar')) {
        continue;
      }

      var tag  = (el.tagName || '').toLowerCase();
      var type = ((el.getAttribute && el.getAttribute('type')) || '').toLowerCase();

      if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
        // Checkboxes and radios: readonly doesn't prevent toggling, so we
        // use disabled. Their state is still visually clear (the box / dot).
        el.disabled = true;
      } else if (tag === 'select') {
        // <select> doesn't support readonly. The selected value text stays
        // visible because of the opacity:1 + appearance:none CSS above.
        el.disabled = true;
      } else if (tag === 'input' || tag === 'textarea') {
        // Text inputs (text, email, number, date, tel, url, etc.) and
        // textareas. Native readonly preserves all read-side interactions:
        //   • click to focus
        //   • drag / shift-click to select a range
        //   • arrow keys / Home / End to scroll within the field
        //   • Cmd/Ctrl-C to copy any selected portion
        //   • Cmd/Ctrl-A to select-all
        // Just no typing or pasting will modify the value.
        el.readOnly = true;
      }
    }
  }

  /* ── Flag counter UI ── */

  function updateFlagCount() {
    var n   = Object.keys(flags).length;
    var cnt = document.getElementById('tdot-flag-count');
    var btn = document.getElementById('tdot-notify-btn');
    if (cnt) cnt.textContent = n + ' flag' + (n !== 1 ? 's' : '');
    if (btn) btn.textContent = 'Send Correction Request (' + n + ')';
  }

  /* ── Persist flags to server ── */

  async function persistFlags() {
    try {
      if (IS_MULTI_REVIEW) {
        /* Persist flags per member — split global flags map by member prefix */
        var perMember = {};
        for (var fk in flags) {
          if (!flags.hasOwnProperty(fk)) continue;
          var match = fk.match(/^__([^_]+(?:-[^_]+)*)__(.+)$/);
          if (match) {
            var mk = match[1], realKey = match[2];
            if (!perMember[mk]) perMember[mk] = {};
            perMember[mk][realKey] = flags[fk];
          } else {
            /* Primary applicant flags (no prefix) */
            if (!perMember['primary']) perMember['primary'] = {};
            perMember['primary'][fk] = flags[fk];
          }
        }
        /* Every RENDERED member must be persisted — including members whose
           LAST flag was just removed. Those no longer appear in the flags map,
           so without this they'd be omitted from the POST and the server would
           keep the stale flag (it reappears on reload and is still emailed).
           Send an empty flags object for any member with none remaining, so
           the /flag route clears it. */
        for (var rmI = 0; rmI < REVIEW_MEMBERS.length; rmI++) {
          var rmk = REVIEW_MEMBERS[rmI].key;
          if (rmk && !perMember[rmk]) perMember[rmk] = {};
        }
        for (var memberKey in perMember) {
          var r = await fetch('/q/' + encodeURIComponent(CASE_REF) + '/flag', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ formKey: memberKey + REVIEW_KEY_SUFFIX, flags: perMember[memberKey] }),
            credentials: 'same-origin',
          });
          if (!r.ok) throw new Error('Server returned ' + r.status);
        }
        return;
      }
      var r = await fetch('/q/' + encodeURIComponent(CASE_REF) + '/flag', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ formKey: FORM_KEY, flags: flags }),
        credentials: 'same-origin',
      });
      if (!r.ok) throw new Error('Server returned ' + r.status);
    } catch (err) {
      console.error('[TDOT Review] Flag save failed:', err);
      var msg = document.getElementById('tdot-notify-msg');
      if (msg) { msg.textContent = '\u26a0 Flag save failed — please re-login and try again'; msg.style.color = '#fca5a5'; }
      alert('Could not save flag to server: ' + err.message + '\\n\\nPlease refresh the page and re-login if needed.');
    }
  }

  /* ── Build flag button + inline editor for one field ── */

  function attachFlagUI(field) {
    var group = field.group;
    if (!group) return;

    var isTableRow = group.tagName && group.tagName.toUpperCase() === 'TR';

    /* Table rows: one flag button per row — skip if this row already has one */
    if (isTableRow && group.querySelector('.tdot-flag-btn')) return;

    /* For table rows use the shared row-level key so all columns map to one flag */
    var baseKey = (isTableRow && field._rowKey) ? field._rowKey : field.key;

    /* In multi-member review, prefix the flag key with __memberKey__ */
    var flagKey = baseKey;
    if (IS_MULTI_REVIEW) {
      var mk = getMemberKeyForEl(field.el);
      flagKey = '__' + mk + '__' + baseKey;
    }

    var btn = document.createElement('button');
    btn.className = 'tdot-flag-btn' + (flags[flagKey] ? ' flagged' : '');
    btn.type      = 'button';
    btn.innerHTML = flags[flagKey] ? '\ud83d\udea9 Flagged' : '\ud83d\udea9 Flag';

    /* Place the flag button inline with the label — wrap both in a flex row */
    var lbl = group.querySelector('label');
    if (lbl) {
      var row = document.createElement('div');
      row.className = 'tdot-label-row';
      lbl.parentNode.insertBefore(row, lbl);
      row.appendChild(lbl);
      row.appendChild(btn);
    } else if (isTableRow) {
      /* Table row: place button inside a dedicated <td> so columns stay aligned */
      var flagTd = document.createElement('td');
      flagTd.className = 'tdot-flag-cell';
      flagTd.style.cssText = 'width:70px;min-width:70px;text-align:center;vertical-align:middle;padding:4px 6px;';
      flagTd.appendChild(btn);
      group.insertBefore(flagTd, group.firstChild);
    } else {
      /* Labelless non-table group — prepend the button directly */
      group.insertBefore(btn, group.firstChild);
    }

    /* Inline editor container (hidden by default) */
    var editor = null;

    /* Note shown when flagged */
    var note = null;

    function renderNote() {
      if (note) note.remove();
      note = null;
      if (!flags[flagKey]) return;
      note = document.createElement('div');
      note.className = 'tdot-flag-note';
      note.innerHTML = '\ud83d\udcac ' + escHtml(flags[flagKey].comment);
      /* Show client reply if present */
      if (flags[flagKey].clientReply) {
        var replyEl = document.createElement('div');
        replyEl.style.cssText =
          'margin-top:8px;padding:8px 10px;background:#eff6ff;border:1px solid #bfdbfe;' +
          'border-radius:6px;font-size:12px;color:#1e40af;line-height:1.5;';
        replyEl.innerHTML =
          '<strong>\u2709\ufe0f Client reply:</strong> ' + escHtml(flags[flagKey].clientReply) +
          (flags[flagKey].clientRepliedAt
            ? '<div style="font-size:10px;color:#6b7280;margin-top:3px;">' +
              new Date(flags[flagKey].clientRepliedAt).toLocaleString('en-CA', { timeZone: 'America/Toronto', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) +
              '</div>'
            : '');
        note.appendChild(replyEl);
      }
      group.appendChild(note);
      group.classList.add('tdot-flagged');
    }

    function openEditor() {
      if (editor) { editor.remove(); editor = null; return; }
      var existing = (flags[flagKey] || {}).comment || '';
      editor = document.createElement('div');
      editor.className = 'tdot-flag-editor';
      editor.innerHTML =
        '<textarea placeholder="Write a note for the client about this field..."></textarea>' +
        '<div class="fe-actions">' +
          '<button class="fe-save" type="button">Save Flag</button>' +
          (flags[flagKey] ? '<button class="fe-remove" type="button">Remove Flag</button>' : '') +
          '<button class="fe-cancel" type="button">Cancel</button>' +
        '</div>';
      /* Set the existing comment as a DOM property, NOT inside the innerHTML —
         a prior comment containing </textarea> or '<' would otherwise break
         out of the field (or inject markup into the staff page). */
      editor.querySelector('textarea').value = existing;

      editor.querySelector('.fe-save').onclick = async function () {
        var comment = editor.querySelector('textarea').value.trim();
        if (!comment) { alert('Please write a note before saving.'); return; }
        flags[flagKey] = { label: field.label, section: field.section, comment: comment, flaggedBy: STAFF_NAME, flaggedAt: new Date().toISOString() };
        btn.className = 'tdot-flag-btn flagged';
        btn.innerHTML = '\ud83d\udea9 Flagged';
        editor.remove(); editor = null;
        renderNote();
        updateFlagCount();
        await persistFlags();
      };

      var removeBtn = editor.querySelector('.fe-remove');
      if (removeBtn) {
        removeBtn.onclick = async function () {
          if (!confirm('Remove this flag?')) return;
          delete flags[flagKey];
          btn.className = 'tdot-flag-btn';
          btn.innerHTML = '\ud83d\udea9 Flag';
          editor.remove(); editor = null;
          if (note) { note.remove(); note = null; }
          group.classList.remove('tdot-flagged');
          updateFlagCount();
          await persistFlags();
        };
      }

      editor.querySelector('.fe-cancel').onclick = function () { editor.remove(); editor = null; };
      group.appendChild(editor);
    }

    btn.onclick = openEditor;
    renderNote();
  }

  /* ── Review bar ── */

  /* ── Statutory answers the old engine never captured ──
     A saved entry carrying notRecorded:true is a pre-2026-09-09 placeholder
     pair (server-side stripLegacyStatutoryPairs kept ONE marker per row).
     Nothing is ticked for it; the row gets an inline note and the section a
     warning, so staff never read a fake "No" as the client's answer. */
  function markNotRecorded(fields) {
    /* Marker keys per MEMBER ('' = the single-member SAVED_DATA): keys are
       identical across cloned member sections by design, so one member's
       placeholder must never blank another member's real answer. */
    var byMember = {};
    function collectKeys(list, mk) {
      for (var i = 0; i < (list || []).length; i++) {
        var f = list[i];
        if (f && f.notRecorded && f.key) { if (!byMember[mk]) byMember[mk] = {}; byMember[mk][f.key] = true; }
      }
    }
    collectKeys(SAVED_DATA, '');
    for (var mi = 0; mi < REVIEW_MEMBERS.length; mi++) collectKeys(REVIEW_MEMBERS[mi].fields, REVIEW_MEMBERS[mi].key);
    var count = 0, firstTable = null;
    for (var fi = 0; fi < fields.length; fi++) {
      var f = fields[fi];
      if (!f._radioName) continue;
      var mk  = (IS_MULTI_REVIEW && typeof getMemberKeyForEl === 'function') ? (getMemberKeyForEl(f.el) || '') : '';
      var set = byMember[mk] || (mk ? null : byMember['']);
      if (!set || !set[f.key]) continue;
      var radios = document.querySelectorAll('input[type="radio"][name="' + f._radioName + '"]');
      var noOpt = null;
      for (var ri = 0; ri < radios.length; ri++) {
        radios[ri].checked = false;
        if (String(radios[ri].value || '').toLowerCase() === 'no') noOpt = radios[ri];
      }
      /* Re-fire the group's toggle so a value-keyed handler (toggleRefusalBlock)
         settles its dependent block for this unanswered row: on the "No" option
         (closes an empty block) — unless the block already holds answers the
         client typed (refusal date / visa type / country …), in which case fire
         on "Yes" so staff still SEE those details. Nothing is ticked either way. */
      var host = f.el.closest ? f.el.closest('.sub-accordion-body, .accordion-body, .section-body') : null;
      var depBlocks = host ? host.querySelectorAll('.refusal-block, .conditional-block, .refusal-details') : [];
      var depFilled = false;
      for (var di = 0; di < depBlocks.length && !depFilled; di++) {
        var depInputs = depBlocks[di].querySelectorAll('input, select, textarea');
        for (var dj = 0; dj < depInputs.length; dj++) { if (String(depInputs[dj].value || '').trim()) { depFilled = true; break; } }
      }
      var yesOpt = null;
      for (var yi = 0; yi < radios.length; yi++) { if (String(radios[yi].value || '').toLowerCase() === 'yes') yesOpt = radios[yi]; }
      var toggleTarget = (depFilled && yesOpt) || noOpt || radios[radios.length - 1];
      if (toggleTarget) { try { toggleTarget.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {} }
      var cell = f.el.closest ? (f.el.closest('td') || f.el.parentElement) : f.el.parentElement;
      if (cell && !cell.querySelector('.tdot-not-recorded')) {
        var note = document.createElement('div');
        note.className = 'tdot-not-recorded';
        note.textContent = 'Not recorded — ask the client to re-confirm';
        cell.appendChild(note);
      }
      var tbl = f.el.closest ? f.el.closest('table') : null;
      if (tbl && !firstTable) firstTable = tbl;
      count++;
    }
    if (!count) return;
    var banner = document.createElement('div');
    banner.className = 'tdot-not-recorded-banner';
    banner.textContent = '⚠ ' + count + ' statutory Yes/No answer' + (count === 1 ? '' : 's') +
      ' on this questionnaire were not captured by the form before 2026-09-09 (it showed "No" for everyone). ' +
      'Nothing is ticked below for those rows — please ask the client to re-confirm them.';
    if (firstTable && firstTable.parentElement) firstTable.parentElement.insertBefore(banner, firstTable);
    else document.body.insertBefore(banner, document.body.firstChild);
  }

  function createReviewBar() {
    var bar = document.createElement('div');
    bar.id  = 'tdot-review-bar';
    bar.innerHTML =
      '<div class="rb-left">' +
        '<div class="rb-title">\ud83d\udd0d Questionnaire Review \u2014 ' + CASE_REF + '</div>' +
        '<div class="rb-sub">Reviewing as ' + STAFF_NAME + '</div>' +
      '</div>' +
      '<div class="rb-right">' +
        '<span id="tdot-flag-count">0 flags</span>' +
        '<span id="tdot-notify-msg"></span>' +
        '<button id="tdot-export-btn" type="button" ' +
          'style="padding:7px 16px;border:1px solid rgba(255,255,255,.35);border-radius:6px;background:transparent;color:#fff;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;">' +
          '\u2b07 Export PDF' +
        '</button>' +
        '<button id="tdot-notify-btn" type="button">Send Correction Request (0)</button>' +
      '</div>';
    document.body.insertBefore(bar, document.body.firstChild);

    document.getElementById('tdot-export-btn').onclick = function () {
      /* multi-member review shows every member → export the whole case; carry the admin key if this tab has one */
      var url = '/q/' + encodeURIComponent(CASE_REF) + '/export-pdf';
      var params = [];
      if (!IS_MULTI_REVIEW) params.push('formKey=' + encodeURIComponent(FORM_KEY));
      var adminKey = new URLSearchParams(location.search).get('key');
      if (adminKey) params.push('key=' + encodeURIComponent(adminKey));
      window.open(url + (params.length ? '?' + params.join('&') : ''), '_blank');
    };

    document.getElementById('tdot-notify-btn').onclick = async function () {
      var n = Object.keys(flags).length;
      if (!n) { alert('Flag at least one field before sending.'); return; }
      if (!confirm('Send a correction request email to the client?\\n\\n' + n + ' flag' + (n !== 1 ? 's' : '') + ' will be included.')) return;
      var btn = document.getElementById('tdot-notify-btn');
      var msg = document.getElementById('tdot-notify-msg');
      btn.disabled = true;
      try {
        if (IS_MULTI_REVIEW) {
          /* Multi-member: collect unique member keys and send ONE consolidated email */
          var memberKeys = {};
          for (var fk in flags) {
            if (!flags.hasOwnProperty(fk)) continue;
            var match = fk.match(/^__([^_]+(?:-[^_]+)*)__(.+)$/);
            var mk = match ? match[1] : 'primary';
            memberKeys[mk] = true;
          }
          var keys = Object.keys(memberKeys);
          var res = await fetch('/q/' + encodeURIComponent(CASE_REF) + '/notify-all', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ memberKeys: keys, formKeySuffix: REVIEW_KEY_SUFFIX }),
            credentials: 'same-origin',
          });
          if (!res.ok) {
            var errBody = await res.json().catch(function() { return {}; });
            throw new Error(errBody.error || 'Server error ' + res.status);
          }
        } else {
          var res = await fetch('/q/' + encodeURIComponent(CASE_REF) + '/notify', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ formKey: FORM_KEY }),
            credentials: 'same-origin',
          });
          if (!res.ok) {
            var errBody = await res.json().catch(function() { return {}; });
            throw new Error(errBody.error || 'Server error ' + res.status);
          }
        }
        if (msg) { msg.textContent = '\u2713 Email sent'; msg.style.color = '#86efac'; }
      } catch (err) {
        alert('Failed to send: ' + err.message);
      } finally {
        btn.disabled = false;
      }
    };
  }

  /* ── Init ── */

  /* ── Multi-member review DOM setup ── */

  var MEMBER_ICONS = {
    'Principal Applicant':        '👤',
    'Spouse / Common-Law Partner': '💑',
    'Dependent Child':            '👶',
    'Sponsor':                    '🏠',
    'Worker Spouse':              '👷',
    'Parent':                     '👨‍👩‍👧',
    'Sibling':                    '👫',
  };

  var KEEP_SECTIONS_FOR = {
    'Dependent Child': ['profile', 'personal', 'passport', 'flagged'],
    'Parent':          ['profile', 'personal', 'passport', 'address', 'contact', 'flagged'],
    'Sibling':         ['profile', 'personal', 'passport', 'flagged'],
  };

  /* Top-level sections: explicit wrappers if present, else top-level .accordion
     (forms like Study Permit / PR Card / Super Visa have no wrapper). */
  function reviewTopSections() {
    var explicit = document.querySelectorAll('.top-accordion, .applicant-accordion');
    if (explicit.length) return Array.prototype.slice.call(explicit);
    return Array.prototype.filter.call(document.querySelectorAll('.accordion'), function(a) {
      return !a.parentElement || !a.parentElement.closest('.accordion, .sub-accordion');
    });
  }

  /* The member's banner: icon + name, a type badge for family. */
  function fillReviewMemberHeader(header, m) {
    var chevron = header.querySelector('.chevron');
    var icon = MEMBER_ICONS[m.type] || '👤';
    header.textContent = '';
    header.appendChild(document.createTextNode(icon + '  ' + m.label));
    if (m.type !== 'Principal Applicant') {
      var typeBadge = document.createElement('span');
      typeBadge.className = 'mm-review-section-label';
      typeBadge.textContent = m.badge || m.type.split(' / ')[0];
      header.appendChild(typeBadge);
    }
    if (chevron) header.appendChild(chevron.cloneNode(true));
  }

  function setupMultiMemberReview() {
    var topSections = reviewTopSections();
    if (topSections.length === 0) return;

    var primarySection = topSections[0];

    /* Clone the dependent-template section(s) as the blueprint and remove ONLY
       those — keep principal-applicant sections on forms with no dependent template
       (mirrors the client-side fix). */
    function isDepTpl(s) {
      if (s.hasAttribute && s.hasAttribute('data-member-template')) return true;
      var h = s.querySelector('.top-accordion-header, .applicant-header, .accordion-header');
      return !!(h && /dependent/i.test(h.textContent || ''));
    }
    var depSections = [];
    for (var i = 1; i < topSections.length; i++) if (isDepTpl(topSections[i])) depSections.push(topSections[i]);

    /* Whole-form members — several top sections and no dependent template: one
       wrapper per person with a banner and every section inside (the client
       engine's memberWrapper / fullFormBlueprint / wrapPrimarySections, mirrored). */
    function reviewMemberWrapper() {
      var wrap = document.createElement('div');
      wrap.className = 'mm-member';
      var header = document.createElement('div');
      header.className = 'mm-member-header';
      wrap.appendChild(header);
      return wrap;
    }
    var blueprint, insertRef;
    if (depSections.length > 0) {
      primarySection.setAttribute('data-member-key', 'primary');
      blueprint = depSections[0].cloneNode(true);
      for (var dj = 0; dj < depSections.length; dj++) depSections[dj].remove();
      insertRef = primarySection;
    } else if (topSections.length > 1) {
      blueprint = reviewMemberWrapper();
      for (var ti = 0; ti < topSections.length; ti++) blueprint.appendChild(topSections[ti].cloneNode(true));
      var primaryWrap = reviewMemberWrapper();
      primaryWrap.setAttribute('data-member-key', 'primary');
      var pm = null;
      for (var pi = 0; pi < REVIEW_MEMBERS.length; pi++) if (REVIEW_MEMBERS[pi].key === 'primary') pm = REVIEW_MEMBERS[pi];
      fillReviewMemberHeader(primaryWrap.querySelector('.mm-member-header'), pm || { key: 'primary', type: 'Principal Applicant', label: 'Principal Applicant' });
      topSections[0].parentNode.insertBefore(primaryWrap, topSections[0]);
      for (var tj = 0; tj < topSections.length; tj++) primaryWrap.appendChild(topSections[tj]);
      insertRef = primaryWrap;
    } else {
      primarySection.setAttribute('data-member-key', 'primary');
      blueprint = primarySection.cloneNode(true);
      insertRef = primarySection;
    }

    /* Create sections for each non-primary member */
    for (var mi = 0; mi < REVIEW_MEMBERS.length; mi++) {
      var m = REVIEW_MEMBERS[mi];
      if (m.key === 'primary') continue;

      var section = blueprint.cloneNode(true);
      section.setAttribute('data-member-key', m.key);
      section.style.position = 'relative';
      section.style.display = '';                 /* the blueprint ships hidden — see createMemberSection */

      /* Update header: the wrapper's own banner on a whole-form member, else
         the cloned section's header */
      var header = section.querySelector('.mm-member-header') || section.querySelector('.top-accordion-header, .applicant-header, .accordion-header');
      if (header) fillReviewMemberHeader(header, m);

      /* Adjust sub-sections for member type — a whole-form member of a trimmed
         type keeps its FIRST top section only (as before), the keep words trim
         inside it (mirrors adjustSectionsForType) */
      var keepList = KEEP_SECTIONS_FOR[m.type];
      if (keepList) {
        var trimScope = section;
        if (section.classList.contains('mm-member')) {
          var firstTop = null;
          for (var ci0 = 0; ci0 < section.children.length; ci0++) {
            var kid0 = section.children[ci0];
            if (kid0.classList.contains('mm-member-header')) continue;
            if (!firstTop) { firstTop = kid0; continue; }
            kid0.style.display = 'none';
          }
          trimScope = firstTop || section;
        }
        var subs = trimScope.querySelectorAll('.sub-accordion, .accordion');
        for (var si = 0; si < subs.length; si++) {
          var subH = subs[si].querySelector('.sub-accordion-header, .accordion-header');
          if (!subH) continue;
          var text = (subH.textContent || '').toLowerCase();
          var keep = false;
          for (var k = 0; k < keepList.length; k++) {
            if (text.indexOf(keepList[k]) !== -1) { keep = true; break; }
          }
          if (!keep) subs[si].style.display = 'none';
        }
      }

      /* Deduplicate IDs + radio group names (see the client-side note in
         deduplicateIds — same cross-member radio collision on the review page). */
      if (section.id) section.id = m.key + '-' + section.id;     /* the section's own id clones too — see deduplicateIds */
      var idEls = section.querySelectorAll('[id]');
      for (var ii = 0; ii < idEls.length; ii++) idEls[ii].id = m.key + '-' + idEls[ii].id;
      var rEls = section.querySelectorAll('input[type="radio"][name]');
      for (var rii = 0; rii < rEls.length; rii++) rEls[rii].name = m.key + '-' + rEls[rii].name;
      var ocEls = section.querySelectorAll('[onchange]');
      for (var oi = 0; oi < ocEls.length; oi++) {
        var oc = ocEls[oi].getAttribute('onchange') || '';
        if (oc.indexOf('toggleConditional') !== -1) {
          ocEls[oi].setAttribute('onchange',
            oc.replace(/toggleConditional\\(this,\\s*'([^']+)'\\)/,
              "toggleConditional(this,'" + m.key + "-$1')"));
        }
      }
      /* Rewrite addRow('originalTableId', ...) → addRow('memberKey-originalTableId', ...)
         so cloned sections' "+ Add Row" buttons target their own (renamed) tables. */
      var clickEls = section.querySelectorAll('[onclick]');
      var ADDROW_RE = /\\b(addRow|addChild)\\(\\s*'([^']+)'/g;
      for (var ci2 = 0; ci2 < clickEls.length; ci2++) {
        var ocClick = clickEls[ci2].getAttribute('onclick') || '';
        if (ADDROW_RE.test(ocClick)) {
          ADDROW_RE.lastIndex = 0;
          clickEls[ci2].setAttribute('onclick',
            ocClick.replace(ADDROW_RE, function(_m, fn, id) {
              return fn + "('" + m.key + "-" + id + "'";
            }));
        }
      }

      insertRef.parentNode.insertBefore(section, insertRef.nextSibling);
      insertRef = section;
    }
  }

  function prefillMultiMemberReview() {
    for (var mi = 0; mi < REVIEW_MEMBERS.length; mi++) {
      var m = REVIEW_MEMBERS[mi];
      var memberSection = document.querySelector('[data-member-key="' + m.key + '"]');
      if (!memberSection || !m.fields || !m.fields.length) continue;

      /* Collect fields only within this member section */
      var allFields = collectFields();
      var memberFields = allFields.filter(function(f) {
        return getMemberKeyForEl(f.el) === m.key;
      });

      /* Which saved answer each box shows (RESTORE_MATCH_JS) — the same rules as
         the client form, so staff never see an answer in a box the client left
         empty, and an ambiguous (pre-2026-08-19) key never smears one value. */
      var planned = planRestoreValues(memberFields, m.fields, function (x) { return (x || '').trim().toLowerCase(); });
      var matched = 0;
      for (var fi = 0; fi < memberFields.length; fi++) {
        var val = planned[fi];
        if (val) { setValue(memberFields[fi].el, val); matched++; }
      }
      console.log('[TDOT Review] Pre-filled ' + m.key + ': ' + matched + ' fields');

      /* Merge member flags into the global flags map (prefixed) */
      if (m.flags) {
        for (var fk in m.flags) {
          if (m.flags.hasOwnProperty(fk)) {
            flags['__' + m.key + '__' + fk] = m.flags[fk];
          }
        }
      }
    }
  }

  /* ── Mark empty top-level sections with a visible badge ──
     Runs after prefill so DOM values are already set. The previous
     implementation HID empty sections entirely (display:none) to declutter
     the F6 "Dependent (If Accompany)" section on single-applicant cases.
     But that caused staff to miss missing data on multi-section forms like
     F12 (Visitor Visa Extension) where Sections 2/3/4 were legitimately
     empty because the client either skipped them or — before the recent
     setupMultiMemberDOM fix — couldn't see them at all.

     New behaviour: every section stays visible; sections that contain no
     filled-in field get a "(no data submitted)" badge appended to their
     header. Staff can still collapse the section for cleanliness, but
     can never miss the fact that the client left it blank. */
  function markEmptySections() {
    var topSections = reviewTopSections();
    topSections.forEach(function (section) {
      var inputs = section.querySelectorAll('input, select, textarea');
      var hasData = false;
      for (var i = 0; i < inputs.length; i++) {
        var el = inputs[i];
        if (el.type === 'checkbox' || el.type === 'radio') {
          if (el.checked) { hasData = true; break; }
        } else if ((el.value || '').trim() !== '') {
          hasData = true;
          break;
        }
      }
      if (!hasData) {
        var header = section.querySelector('.top-accordion-header, .applicant-header, .accordion-header');
        if (header && !header.querySelector('.tdot-empty-badge')) {
          var badge = document.createElement('span');
          badge.className = 'tdot-empty-badge';
          badge.textContent = '(no data submitted)';
          badge.style.cssText =
            'display:inline-block;margin-left:12px;font-size:0.72em;' +
            'font-weight:600;color:#ffffff;background:rgba(0,0,0,0.28);' +
            'padding:2px 9px;border-radius:11px;letter-spacing:0.02em;' +
            'text-transform:none;vertical-align:middle;';
          header.appendChild(badge);
        }
      }
    });
  }

${WRAP_CELLS_JS}

  function init() {
    if (IS_MULTI_REVIEW) {
      setupMultiMemberReview();
    }
    expandAll();

    /* Expand dynamic tables to match saved row counts BEFORE collectFields,
       otherwise saved r2/r3 values have no matching DOM input and are dropped. */
    if (IS_MULTI_REVIEW) {
      for (var mri = 0; mri < REVIEW_MEMBERS.length; mri++) {
        var mm = REVIEW_MEMBERS[mri];
        var sec = document.querySelector('[data-member-key="' + mm.key + '"]');
        if (sec && mm.fields) expandTableRows(mm.fields, sec);
      }
    } else {
      expandTableRows(SAVED_DATA, null);
    }

    /* Wrap table cells AFTER rows are expanded and BEFORE collection/prefill. */
    convertTableCellInputs(document);
    watchTableCells();

    var fields = collectFields();

    if (IS_MULTI_REVIEW) {
      prefillMultiMemberReview();
    } else {
      prefill(fields);
    }

    fireConditionalToggles();
    makeReadOnly();
    autosizeAllCells();
    markEmptySections();
    fields.forEach(attachFlagUI);
    markNotRecorded(fields);
    createReviewBar();
    updateFlagCount();
    setupAccordionToggles();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
</script>
`;
}

/**
 * Serve the actual HTML questionnaire form in read-only staff-review mode.
 * Staff can flag individual fields with comments and send correction requests.
 * Uses the same field-collection logic as the client script so flag keys match exactly.
 */
function buildReviewFormPage({ formFile, caseRef, formKey, staffName, savedFields, savedFlags, members, formKeySuffix }) {
  const filePath = path.join(FORMS_DIR, formFile);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Form file not found: ${formFile}`);
  }

  const html   = fs.readFileSync(filePath, 'utf8');
  const script = buildReviewInjectionScript({ caseRef, formKey, staffName, savedFields, savedFlags, members, formKeySuffix });

  if (html.includes('</body>')) {
    return html.replace('</body>', script + '\n</body>');
  }
  return html + script;
}

// ─── HTML escape helper (shared) ─────────────────────────────────────────────
function escHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

module.exports = {
  applyFieldPatches,
  // Submission gate threshold — exposed so route handlers can enforce
  // the same percentage server-side as the client-injected check.
  SUBMIT_THRESHOLD_PCT,
  validateAccess,
  validateAccessForStaff,
  resolveForm,
  loadFormData,
  loadFormMeta,
  versionFormFilesForCase,
  STALE_EDITION_MESSAGE,      // the words of the 409 a save from a page showing the other edition gets
  _setEditionTablesForTest,   // tests only: swap the edition tables for one test — refuses outside the node test runner
  assertSaveNotStale,     // the stale-page check alone, nothing written (submit-all asks before its first save)
  eraAuditSlotKeys,       // the slots the era audit shows — gathered the way the resolver gathers them
  clearEraCache,          // forget one case's cached era (a file was written new / with a changed form record / restored)
  noteFormFileWritten,    // the bookkeeping after a questionnaire file write: cache clear + the one "form record changed" log line
  recordedFormFileOf,     // the form file name a saved file's text records ('' when none)
  writeRestoredFile,      // the write of an admin restore + its bookkeeping (cache always cleared, also when the write reports a failure)
  formFileForKey,
  validSaveFormFile,
  assertFormsOfCase,
  loadFormFile,
  loadFormFileMeta,
  readFormFileFull: _readFileForSave,   // { fields, formFile, setAside, savedAt } | null; throws err.transient (the carry-over reads the principal's file through it)
  saveFormData,
  // Progress → Monday on every save + the case-level derivation the portal/cockpit share
  syncProgressToMonday,
  writeProgressToMonday,
  cancelProgressSync,
  noteSubmission,
  flushProgressSync,
  _shutdownFlush,
  resolveCasePct,
  deriveQuestionnaireProgress,
  _resetProgressSync,
  // Pre-2026-09-09 statutory placeholder pairs → "not recorded" (routes + PDF use it)
  stripLegacyStatutoryPairs,
  // Engine helper sources (tests evaluate them in a fake DOM)
  STATIC_TABLE_COLLECTOR_JS,
  STAT_Q_COLLECTOR_JS,
  LEGACY_STRIP_JS,
  RESTORE_MATCH_JS,
  STALE_EDITION_JS,
  WRAP_CELLS_JS,
  TOOLBAR_NARROW_MAX_PX,
  TOOLBAR_NARROW_CSS,
  TOOLBAR_SPACE_JS,
  computeSetAside,
  buildRestoreContent,
  eraAuditFlags,
  editionFromLabels,
  SET_ASIDE_CAP,
  seedQuestionnairePrefill,
  readIntakeSubfolderArchive,
  lookupCase,
  markSubmitted,
  markAllSubmitted,
  // Member manifest management
  readMembersManifest,
  createManifestFromBoard,
  buildManifestFromBoard,
  loadMembers,
  seedMembersFromBoard,
  addMember,
  removeMember,
  getMemberStatuses,
  markMemberSubmitted,
  // Page builders
  buildFormPage,
  buildReviewFormPage,
  buildOverviewPage,
  buildPlaceholderPage,
  buildErrorPage,
};
