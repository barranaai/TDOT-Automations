'use strict';

/**
 * Bulk changes on the new Leads page (LEADS_NEW_LOOK, build step 3; design v4 §1, §6-§8, §12). PURE: no Monday, no
 * OneDrive, no clock of its own — the caller passes the time, the switches it read and the meter's snapshot.
 *
 *   validateRequest(body, roster)   the start request: action + its one value + the ticked leads -> { ok, kind, params, leads }
 *   costOf(kind)                    Monday calls in the bulk budget per lead (§11): 2, or 3 for New & unreviewed
 *   gate({...})                     the budget gate (§8), fails closed: null = go, else 'not-set' | 'stop-all' | 'limit'
 *   undoGate({...})                 Undo is held ONLY by Stop all and Monday's own daily-limit answer (§7, owner 12-19)
 *   canUndo(run, email, now)        the run's own person (same non-empty email), within 30 days of its end
 *   columnsFor(kind)                the columns each kind writes and its stamp rule (§6 table)
 *   checkLead({...})                the per-lead rules at the fresh read (§6 step 6, first rule that hits decides) and
 *                                   the write (fields, clearKeys, before, after) when every rule passes
 *   undoCheck / undoWrite           §7: compare the lead now with before / after; the restore write
 *   summarize(run, ctx)             the staff lines (WORDS 7-10, 13, v4 Q5) for one run
 *
 * The four bulk actions only (decision 24): assign owner, set next action, classify (one reason for all) — export
 * selected is the existing export. No bulk stage, close, delete or message.
 */

const crypto = require('crypto');
const W = require('../../config/leadsPortalWords');
const CR = require('./leadClassifyRules');

const s = (v) => String(v == null ? '' : v).trim();

const KINDS = Object.freeze(['owner', 'next', 'classify', 'ncsf', 'unreviewed', 'undo']);
const CHANGE_KINDS = Object.freeze(['owner', 'next', 'classify', 'ncsf', 'unreviewed']);
const CLASSIFY_KINDS = Object.freeze(['classify', 'ncsf', 'unreviewed']);
/** The next steps bulk may set (the Lead plan's own, without Close: closing stays on the lead's own page). */
const BULK_NEXT = Object.freeze(['consultation', 'direct', 'nurture', 'assess', 'getinfo']);
const READ_COST = 1;
const UNDO_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_GAP_MINUTES = 30;
const GAP_CALLS_PER_MIN = 15;
const BULK_LABEL = 'leads-bulk';
const UNDO_LABEL = 'leads-bulk-undo';

const kindOfTarget = (t) => (t === 'no-fit' ? 'ncsf' : t === 'none' ? 'unreviewed' : 'classify');

/** The start request. leads: [{ id, seen, ownerSeen }] as ticked (decision 23: the plan rev and owner at the tick). */
function validateRequest(body, roster) {
  const b = body && typeof body === 'object' ? body : {};
  const bad = (code) => ({ ok: false, code: code || 'bad' });
  const list = Array.isArray(b.leads) ? b.leads : null;
  if (!list || !list.length) return bad();
  const seen = new Set();
  const leads = [];
  for (const x of list) {
    const id = s(x && x.id);
    if (!/^\d{1,20}$/.test(id)) return bad();
    if (seen.has(id)) continue;
    seen.add(id);
    const rev = x.seen;
    leads.push({ id, seenRev: Number.isInteger(rev) && rev >= 0 ? rev : null, ownerSeen: s(x.ownerSeen) });
  }
  if (b.action === 'owner') {
    const owner = s(b.owner);
    if (!owner || !(Array.isArray(roster) && roster.includes(owner))) return bad();
    return { ok: true, kind: 'owner', params: { owner }, leads };
  }
  if (b.action === 'next') {
    if (!BULK_NEXT.includes(b.next)) return bad();
    return { ok: true, kind: 'next', params: { next: b.next }, leads };
  }
  if (b.action === 'classify') {
    if (!CR.TARGETS.includes(b.target)) return bad();
    const v = CR.validateReason(b.reason);
    if (!v.ok) return bad(v.code);
    // The reason is NOT in params. The runner keeps it in the run file's own 'reason' field only until the run
    // ends (owner 12-20: a waiting classify run survives a restart), then blanks it.
    return { ok: true, kind: kindOfTarget(b.target), params: { target: b.target }, reason: v.text, leads };
  }
  return bad();
}

function costOf(kind) { return kind === 'unreviewed' ? 3 : kind === 'undo' ? 3 : 2; }

/** LEADS_BULK_DAILY_CALLS: unset or blank -> 500 (owner 12-20); a set value must be a whole number above 0, else null
 *  (fail closed). */
const DAILY_DEFAULT = 500;
function dailyCalls(env) {
  const raw = (env || {}).LEADS_BULK_DAILY_CALLS;
  if (raw == null || s(raw) === '') return DAILY_DEFAULT;
  return wholeAbove0(raw);
}

/** The most leads one run may hold: floor(daily / cost per lead) (250 at 500 with cost 2). null = not set. */
function perRunCap(env, kind) { const d = dailyCalls(env); return d == null ? null : Math.floor(d / costOf(kind)); }

/** "A whole number above 0" — '', '0', '1.5', 'abc', ' 7x' are not. */
function wholeAbove0(v) { const t = s(v); return /^[1-9][0-9]*$/.test(t) ? Number(t) : null; }

/** UTC day key of an instant (Monday's day rolls at 00:00 UTC; same as mondayCallMeter.dayKey). */
function dayKey(ms) { return new Date(ms).toISOString().slice(0, 10); }

/** The bulk label's total on a day row (0 when it has not been seen that day). */
function labelTotal(row, label) {
  const l = row && Array.isArray(row.labels) ? row.labels.find((x) => x && x.label === label) : null;
  return l && Number.isFinite(l.total) ? l.total : 0;
}

/**
 * The budget gate (design v4 §8). Checked at creation and before every lead of a change run.
 * @param {{env:object, snap:?object, stopAllOn:boolean, filesCallsToday:number, cost:number, now:number, newLookOn:boolean}} a
 * @returns {null|'not-set'|'stop-all'|'limit'}
 */
function gate({ env, snap, stopAllOn, filesCallsToday, cost, now, newLookOn }) {
  const e = env || {};
  if (newLookOn === false) return 'not-set';
  if (s(e.MONDAY_CALL_METER).toLowerCase() !== 'count') return 'not-set';
  if (s(e.MONDAY_RETRY_FIX).toLowerCase() !== 'on') return 'not-set';
  const stopAt = wholeAbove0(e.LEADS_BULK_STOP_AT_TOTAL);
  const daily = dailyCalls(e);   // unset -> 500; STOP_AT_TOTAL has no default (unset = refused)
  if (stopAt == null || daily == null) return 'not-set';
  if (!snap || typeof snap !== 'object' || !Array.isArray(snap.days) || !snap.loadedFromFile || snap.saveFailing) return 'not-set';
  if (stopAllOn) return 'stop-all';
  const row = snap.days.find((d) => d && d.day === dayKey(now));
  if (!row || !Number.isFinite(row.total) || !Number.isFinite(row.gapMinutes) || row.gapMinutes > MAX_GAP_MINUTES) return 'limit';
  if ((row['daily-limit'] || 0) > 0) return 'limit';
  const c = Number.isFinite(cost) ? cost : 0;
  const files = Number.isFinite(filesCallsToday) ? filesCallsToday : 0;
  if (Math.max(labelTotal(row, BULK_LABEL), files) + c > daily) return 'limit';
  if (row.total + row.gapMinutes * GAP_CALLS_PER_MIN + c > stopAt) return 'limit';
  return null;
}

/** Undo: only Stop all and Monday's own daily-limit answer hold it (owner 12-19). null = go. */
function undoGate({ stopAllOn, mondayLimitDay, now }) {
  if (stopAllOn) return 'stop-all';
  if (mondayLimitDay && mondayLimitDay === dayKey(now)) return 'monday-limit';
  return null;
}

/** null = may undo; 'who' | 'too-old' | 'not-ended' | 'kind' */
function canUndo(run, email, now) {
  if (!run || !CHANGE_KINDS.includes(run.kind)) return 'kind';
  const e = s(email).toLowerCase();
  if (!e || e !== s(run.byEmail).toLowerCase()) return 'who';
  if (!(run.status === 'done' || run.status === 'stopped')) return 'not-ended';
  const end = Date.parse(s(run.endedAt));
  if (Number.isNaN(end) || now - end > UNDO_DAYS * DAY_MS) return 'too-old';
  return null;
}

const nextWorkingDay = CR.nextWorkingDay;

/** §6 columns table (12-19 decisions). stamp: 'none' | 'written' (classify counts as reviewed) | 'kept' (un-classify keeps f). */
function columnsFor(kind) {
  switch (kind) {
    case 'owner': return { cols: ['leadOwner'], stamp: 'none', note: false };
    case 'next': return { cols: ['leadPlan'], stamp: 'none', note: false };
    case 'classify': return { cols: ['leadPlan', 'leadOwner'], stamp: 'written', note: false };
    case 'unreviewed': return { cols: ['leadPlan'], stamp: 'kept', note: true };
    case 'ncsf': return { cols: ['leadPlan', 'outcome', 'followUpDate'], stamp: 'written', note: false };
    default: return { cols: [], stamp: 'none', note: false };
  }
}

/** The plan cell in one canonical form ('' when empty; the raw text when it cannot be read). */
function canonPlan(text) {
  const t = s(text);
  if (!t) return '';
  const rules = require('./leadPlanRules');
  const p = rules.parse(t);
  return p.ok ? rules.serialize(p.plan) : t;
}
function planHash(text) { return crypto.createHash('sha256').update(canonPlan(text)).digest('hex'); }

/** The four columns an Undo compares, as read now. */
function colsOf(lead) {
  const l = lead || {};
  return { owner: s(l.leadOwner), planText: s(l.leadPlan), outcome: s(l.outcome), followUp: s(l.followUpDate).slice(0, 10) };
}

/** A booking or a payment on record (owner 12-19 B: such a lead is not marked No Current Service Fit in bulk). */
const BOOK_PAY_KEYS = ['bookingStatus', 'bookedSlot', 'squareBookingId', 'squareConsultTxnId', 'squareConsultOrderId', 'consultPayment',
  'retainerPaid', 'squareRetainerTxnId', 'milestonePayments'];
function hasBookingOrPayment(lead) { const l = lead || {}; return BOOK_PAY_KEYS.some((k) => !!s(l[k])); }

/**
 * The fresh-read rules of one lead (§6 step 6; the first rule that hits decides) and, when all pass, its write.
 * @param {object} a { kind, params, reason, entry:{seenRev, ownerSeen}, got:{lead, boardId}|null, leadBoardId, today, at,
 *                    closeOn, by, byOnRoster, roster, followUpRequired }
 * @returns {{code:string, ...}}  code 'ok' carries fields, clearKeys, before, after
 */
function checkLead(a) {
  const rules = require('./leadPlanRules');
  const { kind, params, entry } = a;
  const got = a.got;
  const L = got && got.lead;
  if (!L || s(got.boardId) !== s(a.leadBoardId)) return { code: 'gone' };
  const parsed = rules.parse(L.leadPlan);
  if (!parsed.ok) return { code: 'unread' };
  const plan = parsed.plan;
  const closeOn = !!a.closeOn;
  if (rules.closedInForce(L, plan, closeOn) || (plan.c && plan.n && plan.n.val === 'close') || !rules.isOpen(L, plan, closeOn)) return { code: 'not-open' };
  const stale = entry.seenRev !== plan.rev || (kind === 'owner' && s(L.leadOwner) !== s(entry.ownerSeen));
  if (stale) {
    const last = require('./leadPlanService').lastStamp(plan) || { by: '', at: '' };
    return { code: 'skipped', by: last.by, at: last.at };
  }
  if (kind === 'ncsf' && hasBookingOrPayment(L)) return { code: 'blocked' };
  if (CLASSIFY_KINDS.includes(kind)) {
    if (rules.reviewOpen(L, plan)) return { code: 'held', heldWhy: rules.riskSignals(L).codes.slice() };
    const sheet = rules.outcomeSheet(L);
    if (sheet) return kind === 'ncsf' && sheet === 'no-fit' ? { code: 'already', home: 'no-fit' } : { code: 'outcome', home: sheet };
  }
  const before = colsOf(L);
  let fields, clearKeys = [];
  if (kind === 'owner') {
    if (s(L.leadOwner) === params.owner) return { code: 'already' };
    fields = { leadOwner: params.owner };
  } else if (kind === 'next') {
    const nowDue = (plan.n && plan.n.due) || '';
    const due = nowDue && nowDue >= a.today ? nowDue : nextWorkingDay(a.today);
    if (plan.n && plan.n.val === params.next && nowDue === due) return { code: 'already' };
    const ok = rules.validateChange(plan, { next: params.next, due }, L, a.roster, a.today);
    if (!ok.ok) return { code: 'misfit' };
    const merged = rules.mergeChange(plan, { next: params.next, due }, a.by, a.at);
    if (!plan.f) delete merged.f;   // bulk Set next action does NOT count as reviewed (owner 12-19 B)
    const text = rules.serialize(merged);
    if (text.length > rules.MAX_CELL_CHARS) return { code: 'too-long' };
    fields = { leadPlan: text };
  } else {
    const followUpClear = !!a.followUpRequired && !!s(L.followUpDate)
      && require('../../config/outcomes').canonicalOutcome(L.outcome) === 'Follow-Up';
    const d = CR.decide({ lead: L, plan, target: params.target, reason: a.reason, seen: plan.rev, by: a.by, byOnRoster: a.byOnRoster,
      at: a.at, today: a.today, closeOn, followUpClear });
    if (!d.ok) return { code: d.code, home: d.home, heldWhy: d.heldWhy };
    fields = d.fields; clearKeys = d.clearKeys || [];
  }
  const after = {
    owner: fields.leadOwner !== undefined ? s(fields.leadOwner) : before.owner,
    planHash: planHash(fields.leadPlan !== undefined ? fields.leadPlan : before.planText),
    outcome: fields.outcome !== undefined ? s(fields.outcome) : before.outcome,
    followUp: clearKeys.includes('followUpDate') ? '' : before.followUp,
  };
  return { code: 'ok', fields, clearKeys, before, after };
}

/** §7: 'restored' (already as before) | 'restore' (exactly as the run left it: safe to put back) | 'left'. */
function undoCheck(entry, lead) {
  const b = entry && entry.before, a = entry && entry.after;
  if (!b || !a) return 'left';
  const c = colsOf(lead);
  if (c.owner === b.owner && canonPlan(c.planText) === canonPlan(b.planText) && c.outcome === b.outcome && c.followUp === b.followUp) return 'restored';
  if (c.owner === a.owner && planHash(c.planText) === a.planHash && c.outcome === a.outcome && c.followUp === a.followUp) return 'restore';
  return 'left';
}

/** The ONE restore write: only the columns that differ, put back to before (an empty one is cleared — exact restore, 12-19 A). */
function undoWrite(entry, lead) {
  const b = entry.before, c = colsOf(lead);
  const fields = {}, clearKeys = [];
  const put = (key, now, was) => { if (now === was) return; if (was) fields[key] = was; else clearKeys.push(key); };
  put('leadOwner', c.owner, b.owner);
  if (canonPlan(c.planText) !== canonPlan(b.planText)) { if (b.planText) fields.leadPlan = b.planText; else clearKeys.push('leadPlan'); }
  put('outcome', c.outcome, b.outcome);
  put('followUpDate', c.followUp, b.followUp);
  return { fields, clearKeys };
}

// ── The staff lines (one run) ────────────────────────────────────────────────

const CHANGED = ['written', 'unconfirmed'];
const NOT_CHANGED = ['gone', 'not-open', 'busy', 'failed', 'left', 'unread', 'misfit', 'too-long', 'stale', 'closed'];

/**
 * @param {object} run  the run file
 * @param {{nameOf:(id)=>string, whenOf:(iso)=>string, catWord:(id)=>string, heldWord:(code)=>string, head:?object, isMine:boolean, now:number}} ctx
 * @returns {{ id, kind, status, lines:string[], stop:boolean, undo:boolean, retry:string[] }}
 */
function summarize(run, ctx) {
  const leads = Array.isArray(run.leads) ? run.leads : [];
  const n = leads.length;
  const by = (st) => leads.filter((l) => st.includes(l.st));
  const names = (list) => list.map((l) => ctx.nameOf(l.id)).join(', ');
  const out = { id: run.id, kind: run.kind, status: run.status, lines: [], stop: false, undo: false, retry: [] };
  const isUndo = run.kind === 'undo';
  if (run.status === 'waiting') {
    const h = ctx.head && ctx.head.id !== run.id ? ctx.head : null;
    if (h) {
      const left = (h.leads || []).filter((l) => l.st === 'todo').length;
      out.lines.push(W.BK_WAIT_A + s(h.byName) + W.BK_WAIT_B + left + W.BK_WAIT_C);
    } else out.lines.push((isUndo ? W.BK_UNDOING_A : W.BK_RUN_A) + n + W.BK_RUN_B + 0 + W.BK_RUN_C);
    return out;
  }
  if (isUndo) {
    const restored = leads.filter((l) => l.st === 'restored').length;
    const left = leads.filter((l) => l.st === 'left');
    if (run.status === 'paused') { out.lines.push(run.stopCode === 'monday-limit' ? W.BK_UNDO_PAUSED_LIMIT : W.BK_UNDO_PAUSED); return out; }
    if (run.status === 'running') { out.lines.push(W.BK_UNDOING_A + n + W.BK_RUN_B + leads.filter((l) => l.st !== 'todo').length + W.BK_RUN_C); return out; }
    const other = leads.filter((l) => !['restored', 'left'].includes(l.st));
    if (!left.length && !other.length) out.lines.push(W.BK_UNDONE_A + restored + W.BK_UNDONE_B);
    else {
      const leftAll = left.concat(other);
      out.lines.push(W.BK_UNDO_PART_A + restored + W.BK_UNDO_PART_B + leftAll.length + W.BK_UNDO_PART_C + names(leftAll) + '.');
    }
    return out;
  }
  const changed = by(CHANGED).length;
  if (run.status === 'running') {
    out.lines.push(W.BK_RUN_A + n + W.BK_RUN_B + leads.filter((l) => l.st !== 'todo').length + W.BK_RUN_C);
    out.stop = !!ctx.isMine;
    return out;
  }
  if (run.status === 'stopped') out.lines.push(W.BK_STOPPED_A + changed + W.BK_STOPPED_B + n + W.BK_STOPPED_C);
  if (run.status === 'stopped' && run.stopCode === 'restart') out.lines.push(W.BK_RESTART_CLOSED);   // review: say why (open 2)
  else out.lines.push(W.BK_DONE_A + changed + W.BK_DONE_B);
  out.undo = !!ctx.isMine && changed > 0 && canUndo(run, ctx.email, ctx.now) === null && !ctx.undone;
  const skipped = by(['skipped']);
  if (skipped.length) {
    out.lines.push(skipped.length + (skipped.length === 1 ? W.BK_SKIP_ONE : W.BK_SKIP_MANY)
      + skipped.map((l) => ctx.nameOf(l.id) + W.BK_SKIP_BY + s(l.by) + W.BK_SKIP_AT + ctx.whenOf(l.at) + W.BK_SKIP_END).join(', ') + '.');
  }
  const blocked = by(['blocked']);
  if (blocked.length) out.lines.push(blocked.length + W.BK_BLOCKED_A + names(blocked) + W.BK_BLOCKED_B);
  const held = by(['held']);
  if (held.length) {
    out.lines.push(held.length + W.BK_HELD_MANY_A
      + held.map((l) => ctx.nameOf(l.id) + ' (' + (l.heldWhy || []).map(ctx.heldWord).filter(Boolean).join(', ') + ')').join(', ') + W.BK_HELD_MANY_B);
  }
  const outcome = by(['outcome']);
  if (outcome.length) out.lines.push(outcome.length + W.BK_OUTCOME_MANY_A + outcome.map((l) => ctx.nameOf(l.id) + ' (' + ctx.catWord(l.home) + ')').join(', ') + W.BK_OUTCOME_MANY_B);
  const already = by(['already']);
  if (already.length) out.lines.push(already.length + W.BK_ALREADY_MANY + names(already) + '.');
  const unconfirmed = by(['unconfirmed']);
  if (unconfirmed.length) out.lines.push(unconfirmed.length + W.BK_UNCONFIRMED + names(unconfirmed) + '.');
  const missed = by(NOT_CHANGED.concat(['todo']));
  if (missed.length) {
    out.lines.push(missed.length + W.BK_NOT_CHANGED + names(missed) + '.');
    out.retry = missed.map((l) => String(l.id));
  }
  return out;
}

/** The team email (WORDS 5) for an NCSF run: subject, html, text. rows: [{ name, caseType }]. */
function ncsfEmail({ byName, rows, dayText }) {
  const esc = (v) => String(v == null ? '' : v).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  const subject = rows.length + W.BK_EMAIL_SUBJ_B;
  const head = s(byName) + W.BK_EMAIL_BODY_A + dayText + W.BK_EMAIL_BODY_B;
  const lines = rows.map((r) => '• ' + s(r.name) + (s(r.caseType) ? ' — ' + s(r.caseType) : ''));
  const html = '<div style="font-family:-apple-system,sans-serif;max-width:560px"><p>' + esc(head) + '</p><p>'
    + lines.map(esc).join('<br>') + '</p><p>' + esc(W.BK_EMAIL_FOOT) + '</p></div>';
  return { subject, html, text: [head, ...lines, W.BK_EMAIL_FOOT].join('\n') };
}

module.exports = {
  dailyCalls, perRunCap, DAILY_DEFAULT,
  KINDS, CHANGE_KINDS, CLASSIFY_KINDS, BULK_NEXT, READ_COST, UNDO_DAYS, BULK_LABEL, UNDO_LABEL, MAX_GAP_MINUTES, GAP_CALLS_PER_MIN,
  kindOfTarget, validateRequest, costOf, wholeAbove0, dayKey, labelTotal, gate, undoGate, canUndo, nextWorkingDay, columnsFor,
  canonPlan, planHash, colsOf, hasBookingOrPayment, checkLead, undoCheck, undoWrite, summarize, ncsfEmail, WORDS: W,
};
