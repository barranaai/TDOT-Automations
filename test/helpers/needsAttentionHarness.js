'use strict';
/**
 * The fake Monday and the whole-check runner for the needs-attention trim tests
 * (switch MONDAY_TRIM_NEEDS_ATTENTION, test/mondayTrimNeedsAttention.test.js).
 *
 * `harness(root)` loads the app's modules from `root` (default: this checkout). The golden
 * fixture test/fixtures/needsAttentionOffGolden.json was made by pointing this very harness at
 * a copy of origin/main adf0b8e (before the trim: `git archive adf0b8e src config`), running
 * buildWorld() with the switch off and saving goldenOf(run) — so "off" is compared with the
 * code that is live today, not only with "on".
 *
 * Only Monday is faked at mondayApi.query; the io seams that never reach Monday (OneDrive, the
 * questionnaire list, the shared lead list, the templates board, the Client ID check) are stubbed.
 */

const path = require('path');

/** A small seeded random number maker (same numbers every run). */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const H = 3600 * 1000, D = 24 * H;
const NOW = Date.parse('2026-12-10T15:00:00Z');
const dayText = (ms) => new Date(ms).toISOString().slice(0, 10);

const STAGES = ['', 'Not Started', 'Pre-Onboarding', 'Retainer Confirmed', 'Document Collection Started', 'Document Collection Started',
  'Document Collection Started', 'Internal Review', 'Stuck', 'Submission Preparation', 'Submission Ready', 'Application Submitted',
  'LMIA Submitted', 'ADR', 'Reconsideration', 'Approved', 'Closed', 'Cancelled', 'Task Done'];
const PAYMENTS = ['Paid', 'Paid', 'Paid', 'Paid', 'Not Paid', 'Already Sent', '', 'Pro Bono'];
const CASE_TYPES = ['Visitor Visa', 'Super Visa', 'Super Visa', 'Study Permit', 'CEC', 'Work Permit', ''];
const SUB_TYPES = ['', '', 'CEC Accompanying Spouse & Child', 'Accompanying Spouse', 'Non Accompanying Spouse', 'Inland', 'Parents', 'Grandparents'];
// Every kind of note the rules read (text_body, tags stripped), with or without a later one that settles it.
const NOTE_TEXTS = [
  '✅ Onboarding started automatically — intake email, checklist and questionnaire.',
  '⚠️ Document checklist auto-seed FAILED: timeout',
  '⚠️ Document checklist NOT created yet — Case Sub Type required',
  '⚠️ Document checklist NOT created — the Case Sub Type doesn\'t match: "Inland" is not a Sub Type of CEC',
  '⚠️ Re-seed failed: No code schema registered for CEC',
  '⚠️ Re-seed failed: Monday timeout',
  '✅ Document checklist created (24 rows)',
  '✅ Checklist re-seed complete',
  '⚠️ Payment recorded, but the case state could not be read',
  '⏸ Payment marked, but onboarding is on hold — missing: client signature and RCIC countersignature. ',
  '⚠️ Onboarding NOT started: the payment status could not be verified',
  '⚠️ Payment marked while the case is at Internal Review',
  '⚠️ Fully signed and paid, but onboarding did not start automatically: the Case Stage is Pre-Onboarding',
  '⚠️ Held onboarding not restarted automatically: no Client Email',
  '⚠️ automatic onboarding may not have finished',
  '✅ Intake email sent to the client',
  'Payment Received @Kamalpreet',
  'no payment received yet',
  '⚠️ Payment flagged as recorded in error',
  '✅ Payment record removed',
  '⚠️ Family members not covered by this checklist: Parent',
  '⚠️ Could not create the working folders for this case',
  '⚠️ Sponsor portal email not sent automatically',
  '✅ Sponsor portal email sent automatically',
  'Marked as handled by Gauri — NA-0123456789',
  'Called the client',
];
const STARTED = NOTE_TEXTS[0];

/**
 * A rich, made-up Monday: Client Master rows (more than 100, so several pages at either size),
 * deep notes, Documents board rows, Family Members rows, Lead Board rows with part-paid milestones.
 */
function buildWorld({ seed = 7, n = 290 } = {}) {
  const rnd = seeded(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const cm = [], deep = new Map(), exec = new Map(), family = new Map(), leadsByCase = new Map(), manifests = new Map();
  const folders = [], workFolders = new Map();
  let noteSeq = 0;
  const note = (text, ago) => ({ id: String(700000 + (++noteSeq)), created_at: new Date(NOW - ago).toISOString(), text_body: text });

  for (let i = 0; i < n; i++) {
    const id = String(9000000 + i);
    const g = rnd();
    const group = g < 0.07 ? { id: 'group_mm3t4kda', title: 'Retainers before May 2026' }
      : g < 0.10 ? { id: 'group_mm3842s', title: 'TEST' }
        : g < 0.12 ? { id: 'group_mm3b9tap', title: 'Cancel /Did not retained' }
          : { id: 'group_live', title: 'December 2026' };
    const caseType = pick(CASE_TYPES);
    const twoNames = caseType === 'Super Visa' && rnd() < 0.6;
    const name = rnd() < 0.03 ? `TEST CLIENT ${i}` : twoNames ? `Ann ${i} & Bob ${i}` : `Client ${i}`;
    let ref = caseType || rnd() < 0.3 ? `2026-T-${String(i).padStart(3, '0')}` : '';
    if (i % 37 === 5 && cm.length) ref = cm[cm.length - 1].ref;        // a case number on two cases
    const stage = pick(STAGES);
    const payment = pick(PAYMENTS);
    const paidDate = payment === 'Paid' && rnd() < 0.8 ? dayText(NOW - Math.floor(rnd() * 60) * D) : '';
    const created = NOW - (rnd() < 0.05 ? Math.floor(rnd() * 20) * 60 * 1000 : Math.floor(rnd() * 120 * D));
    const deadlineType = pick(['', '', 'Deadline', 'Imaginary']);
    const actualDeadline = rnd() < 0.7 ? dayText(NOW + Math.floor(rnd() * 20 - 8) * D) : '';
    const promised = rnd() < 0.7 ? dayText(NOW + Math.floor(rnd() * 20 - 8) * D) : '';
    // notes: none, "Onboarding started automatically" alone (often), or a mix of every kind
    const r = rnd();
    const ups = [];
    if (r < 0.35) ups.push(note(STARTED, Math.floor(rnd() * 40 * D) + (rnd() < 0.1 ? 0 : 3 * H)));
    else if (r < 0.85) {
      const k = 1 + Math.floor(rnd() * 5);
      for (let j = 0; j < k; j++) ups.push(note(pick(NOTE_TEXTS), Math.floor(rnd() * 40 * D) + (rnd() < 0.1 ? Math.floor(rnd() * H) : 3 * H)));
    }
    // a case with more notes than the first read holds (50): older notes on the deep read
    if (rnd() < 0.08) {
      const older = [note(pick(NOTE_TEXTS), 60 * D), note(STARTED, 61 * D), note(pick(NOTE_TEXTS), 62 * D)];
      while (ups.length < 50) ups.push(note('Called the client', Math.floor(rnd() * 30 * D)));
      deep.set(id, [...ups, ...older]);
    }
    cm.push({
      id, name, created_at: new Date(created).toISOString(), group, ref,
      cols: {
        text_mm142s49: ref, dropdown_mm0xd1qn: caseType, dropdown_mm0x4t91: pick(SUB_TYPES), color_mm0x8faa: stage, color_mm0x9fnn: payment,
        date_mm0xgk76: paidDate, multiple_person_mm0xhmgk: pick(['', 'Shafoli', 'Shermin']), multiple_person_mm2nhsx1: pick(['', 'Gauri']),
        color_mm6w7cdd: deadlineType, date_mm33sj6t: actualDeadline, numeric_mm2njqk1: pick(['', '20', '45', '80']),
        date_mm1amqyr: rnd() < 0.5 ? dayText(NOW - Math.floor(rnd() * 20) * D) : '', date_mm3t66pa: promised, color_mm0x9s08: pick(['', 'Done', 'Working on it']),
      },
      updates: ups,
    });
    // the Documents board: no rows, or rows with an applicant type and a made time
    if (ref && !exec.has(ref)) {
      const rows = [];
      if (rnd() > 0.35) {
        const k = 1 + Math.floor(rnd() * 12);
        for (let j = 0; j < k; j++) rows.push({ id: `${id}-${j}`, created_at: new Date(NOW - Math.floor(rnd() * 50 * D)).toISOString(), type: pick(['Principal Applicant', 'Spouse / Common-Law Partner', 'Dependent Child 2', 'Sponsor', '']) });
      }
      exec.set(ref, rows);
    }
    if (ref && !family.has(ref)) {
      const types = [];
      if (rnd() > 0.45) { const k = 1 + Math.floor(rnd() * 3); for (let j = 0; j < k; j++) types.push(pick(['Principal Applicant', 'Spouse', 'Dependent Child', 'Parent', 'Sponsor'])); }
      family.set(ref, types);
      manifests.set(ref, rnd() < 0.15 ? 'fail' : rnd() < 0.5 ? ['Spouse'] : []);
    }
    // the Lead Board rows linked to the case (milestones, some part-paid)
    if (rnd() < 0.6) {
      const k = rnd() < 0.15 ? 2 : 1;
      const list = [];
      for (let j = 0; j < k; j++) list.push(leadFor(`${600000 + i * 3 + j}`, id, rnd));
      leadsByCase.set(id, list);
    }
    if (ref && rnd() < 0.2) {
      const fid = `F-${i}`;
      folders.push({ id: fid, name: `${name} - ${ref}`, childCount: Math.floor(rnd() * 5), createdAt: new Date(NOW - 5 * D).toISOString() });
      if (rnd() < 0.2) folders.push({ id: `${fid}-t`, name: `zz test - ${ref}`, childCount: 0, createdAt: new Date(NOW - 4 * D).toISOString() });
      else if (rnd() < 0.2) folders.push({ id: `${fid}-2`, name: `${name} copy - ${ref}`, childCount: 1, createdAt: new Date(NOW - 3 * D).toISOString() });
      workFolders.set(fid, rnd() < 0.5);
    }
  }
  // A few cases made by hand, so every checklist rule is met at least once.
  const LEGACY = { id: 'group_mm3t4kda', title: 'Retainers before May 2026' }, LIVE = { id: 'group_live', title: 'December 2026' };
  const hand = (k, { group = LIVE, stage, payment = 'Paid', deadlineType = '', subType = '', notes = [], rows = [] }) => {
    const id = String(9500000 + k), ref = `2026-H-${k}`;
    cm.push({ id, name: `Hand ${k}`, created_at: new Date(NOW - 40 * D).toISOString(), group, ref,
      cols: { text_mm142s49: ref, dropdown_mm0xd1qn: 'CEC', dropdown_mm0x4t91: subType, color_mm0x8faa: stage, color_mm0x9fnn: payment,
        date_mm0xgk76: payment === 'Paid' ? dayText(NOW - 20 * D) : '', color_mm6w7cdd: deadlineType, date_mm33sj6t: dayText(NOW + 2 * D), date_mm3t66pa: dayText(NOW + 30 * D) },
      updates: notes.map(([text, ago]) => note(text, ago)) });
    exec.set(ref, rows);
  };
  const row = (k) => [{ id: `h${k}`, created_at: new Date(NOW - 10 * D).toISOString(), type: 'Principal Applicant' }];
  hand(1, { group: LEGACY, stage: 'Document Collection Started', deadlineType: 'Deadline', notes: [[STARTED, 30 * D]] });          // rule (d), legacy
  hand(2, { stage: 'Document Collection Started', deadlineType: 'Imaginary', notes: [[STARTED, 30 * D]] });                          // no-checklist (paid)
  hand(3, { stage: 'Internal Review', notes: [[STARTED, 30 * D]] });                                                                 // started note only, past DCS
  hand(4, { stage: 'Internal Review', payment: 'Not Paid', notes: [[STARTED, 30 * D]] });
  hand(5, { group: LEGACY, stage: 'Internal Review', deadlineType: 'Deadline', notes: [[STARTED, 30 * D]] });
  hand(6, { stage: 'Pre-Onboarding', notes: [[NOTE_TEXTS[9], 5 * D]] });                                                             // on hold
  hand(7, { stage: 'Internal Review', notes: [[NOTE_TEXTS[9], 5 * D]] });                                                            // on hold, moved on
  hand(8, { stage: 'Retainer Confirmed', notes: [[NOTE_TEXTS[12], 5 * D]] });                                                        // not started
  hand(9, { stage: 'Document Collection Started', notes: [[NOTE_TEXTS[5], 5 * D]], rows: row(9) });                                  // re-seed failed, rows older
  hand(10, { stage: 'Document Collection Started', notes: [[NOTE_TEXTS[5], 20 * D]], rows: row(10) });                              // re-seed failed, rows newer
  hand(11, { stage: 'Internal Review', notes: [[NOTE_TEXTS[11], 5 * D]] });                                                          // paid past docs
  hand(12, { stage: 'Internal Review', notes: [[NOTE_TEXTS[13], 5 * D]] });                                                          // held not restarted
  hand(13, { stage: 'Document Collection Started', notes: [[NOTE_TEXTS[2], 5 * D]] });                                               // Sub Type needed
  hand(14, { stage: 'Document Collection Started', notes: [[STARTED, 30 * 60 * 1000]] });                                           // being built right now
  hand(15, { group: LEGACY, stage: 'Document Collection Started', deadlineType: 'Deadline', notes: [[NOTE_TEXTS[9], 5 * D]] });     // legacy, explained by a hold
  return { cm, deep, exec, family, leadsByCase, manifests, folders, workFolders };
}

/** One Lead Board row (raw, as Monday returns it) linked to a case, with a milestone plan and payments. */
function leadFor(leadId, caseId, rnd) {
  const COLS = require('../../src/data/newLeadsBoard.json').columns;
  const MS = JSON.stringify([{ label: 'Milestone 1 – Admin Fee (Non-Refundable)', amountCents: 100000, locked: true }, { label: 'Milestone 2', amountCents: 50000 }]);
  const r = rnd();
  const pay = r < 0.35 ? { 0: { status: 'partial', l: [{ a: 56500, d: '2026-10-13' }] }, 1: { status: 'paid', paidAt: '2026-10-01' } }
    : r < 0.5 ? { 0: { status: 'paid', paidAt: '2026-10-01' }, 1: { status: 'partial', l: [{ a: 1000, d: '2026-11-02' }, { a: 2000, d: '2026-11-20' }] } }
      : r < 0.6 ? { 0: { status: 'partial', l: [] } }
        : {};
  const fields = { clientMasterItemId: caseId, confirmedCaseType: 'Study permit', retainerFee: '1500', retainerHstRate: '13', retainerMilestones: MS, milestonePayments: JSON.stringify(pay), fullName: `Lead ${leadId}` };
  const column_values = Object.entries(fields).map(([k, text]) => ({ id: COLS[k], text, value: JSON.stringify(text) }));
  return { id: leadId, name: `Lead ${leadId}`, created_at: '2026-09-01T00:00:00Z', column_values };
}

function harness(root = path.join(__dirname, '..', '..')) {
  const req = (p) => require(path.join(root, p));
  const mondayApi = req('src/services/mondayApi');
  const NA = req('src/services/needsAttentionService');
  const { clientMasterBoardId, executionBoardId, leadBoardId } = req('config/monday');
  const FM = req('src/data/familyMembersBoard.json');
  const LEAD_COLS = req('src/data/newLeadsBoard.json').columns;
  const CM = String(clientMasterBoardId), EXEC = String(executionBoardId), FAMB = String(FM.boardId), LEADB = String(leadBoardId);

  // every items_page_by_column_values in a query (an alias before it when batched)
  const SUB_RE = /(?:(\w+)\s*:\s*)?items_page_by_column_values\(\s*limit:\s*(\$?\w+),\s*board_id:\s*\$(\w+),\s*columns:\s*\[\{\s*column_id:\s*(?:"([^"]+)"|\$(\w+)),\s*column_values:\s*\[\$(\w+)\]\s*\}\]\s*\)/g;
  function parseSubs(q, v) {
    const found = [];
    let m;
    SUB_RE.lastIndex = 0;
    while ((m = SUB_RE.exec(q))) found.push({ m, start: m.index, end: SUB_RE.lastIndex });
    return found.map(({ m, end }, k) => {
      const sel = q.slice(end, k + 1 < found.length ? found[k + 1].start : q.length);
      const limit = m[2].startsWith('$') ? Number(v[m[2].slice(1)]) : Number(m[2]);
      const board = String(v[m[3]]);
      const col = m[4] || v[m[5]];
      const value = v[m[6]];
      let kind;
      if (board === EXEC) {
        if (col !== 'text_mm0z2cck') throw new Error(`fake Monday: Documents board read on column ${col}`);
        kind = /created_at/.test(sel) ? 'newest' : /text_mm26jcv7/.test(sel) ? 'members' : 'checklist';
        if (kind === 'checklist' && limit !== 1) throw new Error('fake Monday: the checklist check reads one row');
      } else if (board === FAMB) {
        if (col !== FM.columns.caseReference) throw new Error(`fake Monday: Family Members read on column ${col}`);
        kind = 'family';
      } else if (board === LEADB) {
        if (col !== LEAD_COLS.clientMasterItemId) throw new Error(`fake Monday: Lead Board read on column ${col}`);
        kind = 'balance';
      } else throw new Error(`fake Monday: unknown board ${board}`);
      return { alias: m[1] || null, kind, limit, value };
    });
  }

  /**
   * Monday as the check sees it. Records every call ({ q, v }).
   *   failSingle(kind, value)  — that single (not batched) read throws, as mondayApi does after its retries
   *   batchFault(kind, values) — 'throw' (the request fails) | 'errors' (an answer with a GraphQL errors list:
   *                              mondayApi.query throws it, partial data or not) | null
   *   aliasFault(kind, value)  — 'drop' (the alias is not in the answer) | 'null' | null
   *   failCmPage(k)            — the k-th Client Master page (0 = first) throws
   */
  function fakeMonday(world, { failSingle = () => false, batchFault = () => null, aliasFault = () => null, failCmPage = -1 } = {}) {
    const calls = [];
    let cmPage = 0;
    const answer = (s) => {
      if (s.kind === 'balance') return (world.leadsByCase.get(String(s.value)) || []).slice(0, s.limit);
      if (s.kind === 'family') return (world.family.get(s.value) || []).slice(0, s.limit).map((t) => ({ column_values: [{ text: t }] }));
      const rows = (world.exec.get(s.value) || []).slice(0, s.limit);
      if (s.kind === 'newest') return rows.map((r) => ({ created_at: r.created_at }));
      if (s.kind === 'members') return rows.map((r) => ({ column_values: [{ text: r.type }] }));
      return rows.map((r) => ({ id: r.id }));
    };
    async function query(q, v = {}) {
      calls.push({ q, v: JSON.parse(JSON.stringify(v)) });
      const list = /items_page\(limit:(\d+)(, cursor:\$c)?\)\{ cursor items\{ id name created_at group\{ id title \} column_values\(ids:(\[[^\]]*\])\)\{ id text value \} updates\(limit:(\d+)\)/.exec(q);
      if (list) {
        if (!q.includes(`boards(ids:["${CM}"])`)) throw new Error('fake Monday: listing of another board');
        if (cmPage++ === failCmPage) throw new Error('Internal server error (fake)');
        const limit = Number(list[1]);
        if (limit > 100) throw new Error('fake Monday: more than 100 rows a page');
        const ids = new Set(JSON.parse(list[3]));
        const from = list[2] ? Number(String(v.c).slice(2)) : 0;
        const items = world.cm.slice(from, from + limit).map((c) => ({
          id: c.id, name: c.name, created_at: c.created_at, group: c.group,
          column_values: Object.entries(c.cols).filter(([k]) => ids.has(k)).map(([id, text]) => ({ id, text, value: text ? JSON.stringify(text) : null })),
          updates: c.updates.slice(0, Number(list[4])),
        }));
        return { boards: [{ items_page: { cursor: from + limit < world.cm.length ? `p:${from + limit}` : null, items } }] };
      }
      const deepRe = /items\(ids:\$ids, limit:(\d+)\)\{ id updates\(limit:(\d+)\)/.exec(q);
      if (deepRe) {
        return { items: v.ids.map((id) => {
          const c = world.cm.find((x) => x.id === String(id));
          return c ? { id: c.id, updates: (world.deep.get(c.id) || c.updates).slice(0, Number(deepRe[2])) } : null;
        }).filter(Boolean) };
      }
      const subs = parseSubs(q, v);
      if (!subs.length) throw new Error(`fake Monday: unexpected query ${q.slice(0, 80)}`);
      if (!subs.some((s) => s.alias)) {
        const s = subs[0];
        if (failSingle(s.kind, s.value)) throw new Error('Monday 500 (fake)');
        return { items_page_by_column_values: { items: answer(s) } };
      }
      if (subs.length > 25) throw new Error('fake Monday: more than 25 lookups in one request');
      const kind = subs[0].kind;
      if (subs.some((s) => s.kind !== kind)) throw new Error('fake Monday: mixed batch');
      const f = batchFault(kind, subs.map((s) => s.value));
      if (f === 'throw') throw new Error('socket hang up (fake)');
      if (f === 'errors') throw new Error('Complexity budget exhausted (fake)');
      const out = {};
      for (const s of subs) {
        const af = aliasFault(kind, s.value);
        if (af === 'drop') continue;
        out[s.alias] = af === 'null' ? null : { items: answer(s) };
      }
      return out;
    }
    return { query, calls };
  }

  /** What one Monday call is about: 'cm' | 'deep' | the lookup kind (+ ':batch'). */
  function kindOf(call) {
    if (/items_page\(limit:/.test(call.q)) return 'cm';
    if (/items\(ids:\$ids/.test(call.q)) return 'deep';
    const subs = parseSubs(call.q, call.v);
    return subs[0].kind + (subs[0].alias ? ':batch' : '');
  }

  /**
   * One whole check against `world`, with the switch as given (undefined = unset). Returns
   * { snap, calls, error }. The non-Monday seams are stubbed from the world.
   */
  async function runCheck(mode, { world = buildWorld(), faults = {} } = {}) {
    const fake = fakeMonday(world, faults);
    const savedQuery = mondayApi.query;
    const savedIo = { ...NA.io };
    const savedEnv = process.env.MONDAY_TRIM_NEEDS_ATTENTION;
    const savedWarn = console.warn;
    mondayApi.query = fake.query;
    if (mode === undefined) delete process.env.MONDAY_TRIM_NEEDS_ATTENTION; else process.env.MONDAY_TRIM_NEEDS_ATTENTION = mode;
    Object.assign(NA.io, {
      now: () => NOW,
      listRootFolders: async () => world.folders.map((f) => ({ ...f })),
      workFoldersPresent: async (fid) => { if (!world.workFolders.has(fid)) throw new Error('OneDrive 503 (fake)'); return world.workFolders.get(fid); },
      manifestMemberTypes: async (ref) => { const m = world.manifests.get(ref); if (m === 'fail') throw new Error('OneDrive 503 (fake)'); return new Set(m || []); },
      reminderTemplateProblems: async () => [],
      leads: async () => [],
      leadsOldCopyAt: () => 0,
      clientIdProblems: async () => [],
      postNote: async () => { throw new Error('the check never writes'); },
    });
    NA._resetForTests();
    console.warn = () => {};
    try {
      const snap = await NA.buildSnapshot();
      return { snap, calls: fake.calls, error: null };
    } catch (error) {
      return { snap: null, calls: fake.calls, error };
    } finally {
      console.warn = savedWarn;
      mondayApi.query = savedQuery;
      Object.assign(NA.io, savedIo);
      if (savedEnv === undefined) delete process.env.MONDAY_TRIM_NEEDS_ATTENTION; else process.env.MONDAY_TRIM_NEEDS_ATTENTION = savedEnv;
    }
  }

  /** The golden form of a run: each distinct query text once, then the calls as [text index, variables]. */
  function goldenOf(run) {
    const queries = [];
    const calls = run.calls.map((c) => {
      let k = queries.indexOf(c.q);
      if (k < 0) { k = queries.length; queries.push(c.q); }
      return [k, c.v];
    });
    return { queries, calls, snapshot: run.snap };
  }

  return { NA, mondayApi, fakeMonday, runCheck, goldenOf, kindOf, parseSubs, CM, EXEC, FAMB, LEADB };
}

module.exports = { harness, buildWorld, leadFor, seeded, NOW, H, D, NOTE_TEXTS, STARTED, STAGES, PAYMENTS, CASE_TYPES, SUB_TYPES };
