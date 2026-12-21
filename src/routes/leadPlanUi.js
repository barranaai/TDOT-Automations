'use strict';

/**
 * The Lead plan box on the lead page (Round 2 Part A, 2026-12-08) — the browser half.
 * Only on the page while the switch LEAD_QUALIFY is panel / on AND the Lead plan column is made
 * (services/leadPlanGate.partA(), read on every page build). Off, the page is exactly the old page.
 *
 * What it puts on the lead page:
 *   #lq-summary   the "Lead plan summary" line under the header chips: lane · next step — person, due date,
 *                 "Overdue", "Review needed", "Missing: …"; nothing saved yet → "Not classified yet: fill in
 *                 the Lead plan below" (a click scrolls to the box). The URGENT chip and banner stay as they are.
 *                 A lead that has moved on shows none of these pills (they are for open leads).
 *   #lq-card      the box: Urgency / Readiness / Next step buttons, Who does it, By when, Save. A suggestion
 *                 shows a grey "suggested" tag; nothing is saved until Save. The forced review (any deadline,
 *                 a removal order, a CBSA / IRCC letter, Priority Critical) shows a red box with each reason and
 *                 its date; Urgent and Standard wait until a person presses "I have reviewed it".
 *                 Hidden on a lead that has moved on and never had a plan saved (lqHideBox — Faran X1 = A, 2026-12-08);
 *                 a moved-on lead WITH a saved plan shows it read-only, and a cell that could not be read still shows.
 *   #lq-why-card  "Why this priority": the priority reasons, then the AI's own view when it disagrees.
 *
 * The server half: services/leadPlanService (planBlock = the box's data, handle = the saves) and the pure rules in
 * services/leadPlanRules. A save costs 2 Monday calls; the page redraws from the save's answer and never
 * loads the lead again (only after "someone else changed it").
 *
 * The functions below are real functions: the page gets their source (fn.toString()) and the tests run the
 * very same code. They are pasted into a page script that lives inside a Node template literal, so inside
 * them: no backtick, no dollar-brace, no backslash (test/leadPlanUi.test.js checks).
 */

const rules = require('../services/leadPlanRules');

/** The chart wording the box shows (one place: leadPlanRules). */
const LQ_WORDS = {
  urgency: rules.URGENCY,
  readiness: rules.READINESS,
  next: rules.NEXT,
  lanes: rules.LANES,
};

const LEAD_PLAN_CSS = `
  /* The Lead plan box (Round 2) */
  .lq-row { display:grid; grid-template-columns:minmax(0,2fr) minmax(0,1fr); gap:16px; align-items:start; margin-bottom:14px; }
  @media (max-width:900px){ .lq-row { grid-template-columns:minmax(0,1fr); } }
  .lq-row.lq-solo { grid-template-columns:minmax(0,1fr); }
  .lq-l { display:block; font-size:11px; letter-spacing:.06em; text-transform:uppercase; color:#64748b; margin:12px 0 6px; font-weight:700; }
  .lq-grp { display:flex; flex-wrap:wrap; gap:6px; }
  .lq-b { min-height:44px; padding:8px 12px; border:1px solid var(--border, #e2e8f0); border-radius:8px; background:#fff; color:var(--navy, #1e3a5f); font:inherit; font-size:13px; font-weight:600; cursor:pointer; display:inline-flex; align-items:center; gap:6px; text-align:left; }
  .lq-b:hover:not(:disabled) { border-color:var(--navy, #1e3a5f); background:#f0f4f8; }
  .lq-b.on, .lq-b.on:hover:not(:disabled) { background:var(--navy, #1e3a5f); color:#fff; border-color:var(--navy, #1e3a5f); }
  .lq-b:disabled { opacity:.5; cursor:not-allowed; }
  .lq-tag { font-size:10.5px; font-weight:700; text-transform:uppercase; letter-spacing:.04em; padding:2px 6px; border-radius:10px; background:var(--st-grey-bg); color:var(--st-grey-fg); }
  .lq-two { display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:4px 16px; }
  #lq-person, #lq-due { width:100%; box-sizing:border-box; min-height:44px; border:1px solid #e2e8f0; border-radius:8px; padding:7px 10px; font:inherit; font-size:13px; color:var(--navy, #1e3a5f); background:#fff; }
  #lq-person:disabled, #lq-due:disabled { background:#f8fafc; color:#64748b; }
  .lq-sugg { font-size:12.5px; color:#475569; margin-top:6px; display:flex; flex-wrap:wrap; gap:6px; align-items:center; line-height:1.45; }
  .lq-sugg:empty { display:none; }
  .lq-sugg a { color:#1d4ed8; font-weight:600; }
  .lq-use { min-height:36px; padding:5px 10px; }
  .lq-rev { background:#fef2f2; border:1px solid #fecaca; color:#b91c1c; border-radius:8px; padding:10px 12px; font-size:13px; line-height:1.5; margin:2px 0 8px; }
  .lq-rev .btn { margin-top:8px; min-height:44px; }
  .lq-rev-done { display:inline-block; font-size:12.5px; font-weight:600; color:var(--st-green-fg); background:var(--st-green-bg); border-radius:8px; padding:6px 10px; margin:2px 0 6px; }
  .lq-line { font-size:13px; line-height:1.5; color:#334155; background:#f1f5f9; border:1px solid #e2e8f0; border-radius:8px; padding:8px 12px; margin-bottom:6px; }
  .lq-line a { color:#1d4ed8; font-weight:700; }
  .lq-acts { margin-top:12px; }
  .lq-acts .btn { min-height:44px; }
  .lq-foot { font-size:12px; color:#64748b; margin-top:10px; }
  .lq-sum { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-top:10px; font-size:12.5px; font-weight:600; color:var(--navy, #1e3a5f); }
  .lq-sum:empty { display:none; }
  .lq-go { border:0; background:none; padding:0; min-height:28px; font:inherit; font-size:12.5px; font-weight:700; color:#1d4ed8; text-decoration:underline; cursor:pointer; text-align:left; }
  .lq-od { color:var(--st-red-fg); }
  .lq-ai { margin-top:8px; font-size:13px; line-height:1.5; color:#334155; }
  .lq-dlg-why { font-size:13px; line-height:1.5; color:#b91c1c; }
  @media (max-width:900px){ #lq-person, #lq-due { font-size:16px; } .lq-use, .lq-go { min-height:44px; } }
`;

/**
 * The box and the "Why this priority" card (server-built; the page script fills them).
 * @param {{staffOpts:string, icon?:string, whyIcon?:string}} o  staffOpts = the roster <option>s (adminShared STAFF_OPTS)
 */
function leadPlanCardHtml(o) {
  const x = o || {};
  return `<div class="lq-row" id="lq-row">
      <div class="card lq-card" id="lq-card"><div class="card-t">${x.icon || ''} Lead plan</div>
        <div id="lq-state"></div>
        <div id="lq-rev"></div>
        <div class="lq-l" id="lq-urg-l">Urgency</div>
        <div class="lq-grp" id="lq-urg" role="radiogroup" aria-labelledby="lq-urg-l"></div>
        <div class="lq-l" id="lq-rdy-l">Readiness</div>
        <div class="lq-grp" id="lq-rdy" role="radiogroup" aria-labelledby="lq-rdy-l"></div>
        <div class="lq-l" id="lq-next-l">Next step</div>
        <div class="lq-grp" id="lq-next" role="radiogroup" aria-labelledby="lq-next-l"></div>
        <div class="lq-two">
          <div><label class="lq-l" for="lq-person">Who does it</label><select id="lq-person">${x.staffOpts || ''}</select><div class="lq-sugg" id="lq-sugg"></div></div>
          <div><label class="lq-l" for="lq-due">By when</label><input id="lq-due" type="date" max="9999-12-31"></div>
        </div>
        <div class="lq-acts"><button class="btn primary" id="lq-save" type="button">Save lead plan</button></div>
        <div id="lq-msg" class="act-msg" role="status"></div>
        <div class="lq-foot" id="lq-foot"></div>
      </div>
      <div class="card lq-why" id="lq-why-card"><div class="card-t">${x.whyIcon || ''} Why this priority</div><div id="lq-why"></div></div>
    </div>`;
}

/** The plan summary line's place: under the header chips. */
const LEAD_PLAN_SUMMARY_HTML = '<div class="lq-sum" id="lq-summary" aria-live="polite"></div>';

/** "Owner & where the client is": with the Lead plan on, the owner of an OPEN lead is changed only in the Lead plan box (one editor). */
const LEAD_OWNER_RO_HTML = `          <div class="al-l">Lead owner <span style="text-transform:none;letter-spacing:0;font-weight:400">(follows up on this lead)</span></div>
          <div style="font-size:13.5px;font-weight:600;color:var(--navy)" id="lead-owner-ro">—</div>
          <div class="muted" style="margin-top:2px" id="lead-owner-ro-hint">Change it in the Lead plan box at the top of the page (Who does it).</div>`;

/**
 * The owner part of "Owner & where the client is" with the Lead plan on: the read-only text above (shown first) and the
 * page's old owner select + Save owner, as it is with the switch off (selectHtml), hidden. lqOwnerLines shows the select
 * instead of the text on a lead that has moved on (d.leadMovedOn — the server allows saveLeadOwner there; Faran PA-Q1 = A).
 */
function leadOwnerHtml(selectHtml) {
  return `          <div id="lead-owner-ro-wrap">
${LEAD_OWNER_RO_HTML}
          </div>
          <div id="lead-owner-edit" style="display:none">
${selectHtml}
          </div>`;
}

/** The Webinar email card: shown unless the Marketing consent column says Opted in. A Declined / Unsubscribed send is refused by the server. */
const WEB_CONSENT_HTML = '<div id="web-consent" class="alert amber" role="status" style="display:none"><div>No marketing consent is recorded for this client — the website form does not ask for it yet. You can still send the webinar email.</div></div>';
// group 3 items 2+3: WEBINAR.consent is true for a Marketing consent "Opted in"; WEBINAR.consentLine (server words) replaces the text.
const WEB_CONSENT_RENDER_JS = "var wcn=document.getElementById('web-consent'); if(wcn){ wcn.style.display=(WEBINAR&&WEBINAR.consent!==true)?'':'none'; if(WEBINAR&&WEBINAR.consentLine&&wcn.firstChild) wcn.firstChild.textContent=WEBINAR.consentLine; }";
const WEB_CONSENT_ASK_JS = "if(WEBINAR.consent!==true) ask+=' (no marketing consent recorded)';";
/**
 * The old "Save owner" (a lead that has moved on) refused with 'use-plan': someone reopened the lead meanwhile, so the
 * server wants the change made in the box. The page loads the lead again, so the box (hidden on a moved-on lead with no
 * plan) comes back and the old select goes. Appended to the Save owner handler's answer only while the switch is on.
 */
const OWNER_USE_PLAN_JS = " else if(res&&res.j&&res.j.code==='use-plan'){ OWNER_DIRTY=false; load(); }";

// ── The page functions (their source goes on the page; the tests run them as they are) ──

function lqEsc(v) {
  return String(v == null ? '' : v).split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;');
}

/** The chip colour of a lane: orange is amber, "Getting information" and Closed are grey. */
function lqLaneClass(lane) {
  return lane === 'red' ? 'red' : lane === 'orange' ? 'amber' : lane === 'green' ? 'green' : lane === 'blue' ? 'blue' : 'grey';
}

/** Has anything been saved in the plan? */
function lqClassified(plan) {
  var p = plan || {};
  return !!(p.u || p.r || p.n || p.h);
}

/** Was nothing ever saved in the plan? Only an empty cell: read fine, rev 0, no part. A cell that could not be read is NOT this. */
function lqNoPlan(block) {
  var b = block || {}, p = b.plan || {}, k;
  if (b.state !== 'ok' || Number(b.rev) > 0) return false;
  for (k in p) { if (Object.prototype.hasOwnProperty.call(p, k) && k !== 'v' && k !== 'rev') return false; }
  return true;
}

/** Hide the box? A lead that has moved on (the box's own 'moved' state) with no plan ever saved (Faran X1 = A, 2026-12-08). */
function lqHideBox(block) {
  var b = block || {};
  return b.state === 'ok' && !(b.duty && b.duty.open) && lqNoPlan(b);
}

/** The box hidden or shown; with it hidden, "Why this priority" takes the whole row (lq-solo). */
function lqShowCard(doc, show) {
  var row = doc.getElementById('lq-row'), card = doc.getElementById('lq-card');
  if (card) card.style.display = show ? '' : 'none';
  if (row && row.classList) row.classList.toggle('lq-solo', !show);
}

/** The plan summary line (#lq-summary). block = the server's leadPlan block; words = LQ_WORDS. */
function lqSummaryHtml(block, words) {
  if (!block) return '';
  var w = words || {};
  if (block.state !== 'ok') return '<span class="chip grey">The lead plan could not be read</span>';
  var duty = block.duty || {}, plan = block.plan || {}, out = [];
  var owner = block.leadOwner || '';
  if (lqClassified(plan)) {
    if (block.lane) out.push('<span class="chip ' + lqLaneClass(block.lane) + '">' + lqEsc((w.lanes || {})[block.lane] || block.lane) + '</span>');
    var n = plan.n || {};
    var t = 'Next: ' + (n.val ? lqEsc((w.next || {})[n.val] || n.val) : 'not chosen yet');
    if (owner) t += ' — ' + lqEsc(owner);
    if (n.due) t += (owner ? ', ' : ' — ') + 'due ' + lqEsc(n.due);
    if (duty.open && duty.overdue) t += ' <b class="lq-od">Overdue</b>';
    out.push('<span class="lq-next">' + t + '</span>');
  } else if (duty.open) {
    out.push('<button type="button" class="lq-go" data-lq-go="1">Not classified yet: fill in the Lead plan below</button>');
  }
  if (duty.open && block.review && block.review.open) out.push('<span class="chip red">Review needed</span>');
  if (duty.open && (duty.basics || []).length) {
    out.push('<span class="chip amber">Missing: ' + lqEsc(duty.basics.map(function (b) { return String(b).toLowerCase(); }).join(', ')) + '</span>');
  }
  return out.join(' ');
}

/** The plan summary line with the Lead plan sheets on (LEAD_QUALIFY=on, Round 2 Part B): the same line, and a lead with
    nothing saved but a lane (an open deadline review: orange) shows that lane's chip before "Not classified yet" — so the
    lead page agrees with the Leads list. Put on the page only with Part B (LEAD_PLAN_ON_JS): the panel page never carries it. */
function lqSummaryHtmlOn(block, words) {
  if (!block || block.state !== 'ok' || lqClassified(block.plan || {}) || !(block.duty || {}).open || !block.lane) return lqSummaryHtml(block, words);
  var w = words || {};
  return '<span class="chip ' + lqLaneClass(block.lane) + '">' + lqEsc((w.lanes || {})[block.lane] || block.lane) + '</span> ' + lqSummaryHtml(block, words);
}

/** "Why this priority": the priority reasons, then the AI's own view when it disagrees. */
function lqWhyHtml(d) {
  var x = d || {}, h = '';
  if (x.priorityReasons) h += '<div class="longtext">' + lqEsc(x.priorityReasons) + '</div>';
  if (x.aiDisagrees === true && x.aiTierOpinion) h += '<div class="lq-ai"><b>The AI' + String.fromCharCode(8217) + 's view:</b> ' + lqEsc(x.aiTierOpinion) + '</div>';
  return h || '<div class="notyet">No priority reasons recorded.</div>';
}

/** One button group. off = { key: true } for buttons that cannot be pressed now; tag = the grey tag on the pressed one. */
function lqGroupHtml(g, keys, words, sel, tag, off) {
  var w = words || {}, f = off || {};
  return keys.map(function (k) {
    var on = k === sel;
    return '<button type="button" class="lq-b' + (on ? ' on' : '') + '" data-lq-g="' + lqEsc(g) + '" data-lq-v="' + lqEsc(k) + '" aria-pressed="' + (on ? 'true' : 'false') + '"' + (f[k] ? ' disabled' : '') + '>'
      + lqEsc(w[k] || k) + (on && tag ? '<span class="lq-tag">' + lqEsc(tag) + '</span>' : '') + '</button>';
  }).join('');
}

/** "Suggested: …" under Who does it. The Use buttons only fill the select (only while the box can be changed). */
function lqSuggHtml(sug, editable) {
  if (!sug || !sug.text) return '';
  var h = '<span>Suggested: ' + lqEsc((sug.names && sug.names.length ? sug.names.join(' or ') + ' — ' : '') + sug.text) + '</span>';
  if (sug.link && sug.link.href) h += ' <a href="' + lqEsc(sug.link.href) + '" target="_blank" rel="noopener">' + lqEsc(sug.link.label) + '</a>';
  if (editable && sug.names && sug.names.length) {
    h += sug.names.map(function (n) {
      return ' <button type="button" class="btn lq-use" data-lq-use="' + lqEsc(n) + '">' + (sug.names.length > 1 ? 'Use ' + lqEsc(n) : 'Use') + '</button>';
    }).join('');
  }
  return h;
}

/** The review box: open → the reasons with their dates (and the button); cleared → who and when (Toronto). */
function lqReviewHtml(review, editable) {
  var r = review || {};
  if (r.open) {
    return '<div class="lq-rev" role="alert"><b>Needs a person' + String.fromCharCode(8217) + 's review:</b> ' + lqEsc((r.why || []).join('; ')) + '. A person must review this lead before choosing Urgent or Standard.'
      + (editable ? '<div><button type="button" class="btn" data-lq-review="1">I have reviewed it</button></div>' : '') + '</div>';
  }
  if (r.clearedBy) return '<div class="lq-rev-done">Reviewed by ' + lqEsc(r.clearedBy) + (r.clearedAt ? ' · ' + lqEsc(String(r.clearedAt).slice(0, 10)) : '') + '</div>';
  return '';
}

/** Put the keyboard focus back on the button a person pressed, once its group is redrawn (g / v = its data-lq-g / data-lq-v). */
function lqFocusBtn(root, g, v) {
  if (!root || !root.querySelectorAll) return;
  var bs = root.querySelectorAll('[data-lq-v]'), i;
  for (i = 0; i < bs.length; i++) {
    if (bs[i].getAttribute('data-lq-g') === g && bs[i].getAttribute('data-lq-v') === v) { if (bs[i].focus) bs[i].focus(); return; }
  }
}

/**
 * The read-only owner text, its hint, and the "Lead owner" line of the Lead status card — all from one value.
 * movedOn (the detail's leadMovedOn, the server's own rule): the old owner select + Save owner instead of the text.
 */
function lqOwnerLines(doc, owner, hint, movedOn) {
  var ro = doc.getElementById('lead-owner-ro'); if (ro) ro.textContent = owner || 'Not set';
  var hi = doc.getElementById('lead-owner-ro-hint'); if (hi && hint) hi.textContent = hint;
  var rw = doc.getElementById('lead-owner-ro-wrap'), ew = doc.getElementById('lead-owner-edit');
  if (rw) rw.style.display = movedOn ? 'none' : '';
  if (ew) ew.style.display = movedOn ? '' : 'none';
  var st = doc.getElementById('c-status'), kvs = st && st.querySelectorAll ? st.querySelectorAll('.kv') : [], i;
  for (i = 0; i < kvs.length; i++) {
    var k = kvs[i].querySelector('.k'), v = kvs[i].querySelector('.v');
    if (k && v && k.textContent === 'Lead owner') v.textContent = owner || 'Not set';
  }
}

/** No box data (a slip on the server, or the box script did not start): the owner and the priority reasons still show; only the box is hidden. */
function lqBare(doc, d) {
  var x = d || {};
  var row = doc.getElementById('lq-row'), sum = doc.getElementById('lq-summary'), wy = doc.getElementById('lq-why');
  if (row) row.style.display = '';
  lqShowCard(doc, false);
  if (sum) sum.innerHTML = '';
  if (wy) wy.innerHTML = lqWhyHtml(x);
  lqOwnerLines(doc, x.leadOwner || '', 'The owner cannot be changed on this page for now.', x.leadMovedOn === true);
}

/**
 * The box. o: { leadId, doc, words, doAction(btn, action, confirm, value, msgId), actMsg(id, cls, text), viewer(cb),
 *   resetViewer(), dialog(opts), today(), reload(), updatesReload(), onSaved(answer) }
 * Returns { hydrate(d), draw(), save(btn), pick(group, value), openReview(), payload(), check(p), state() }.
 */
function tdotLeadPlan(o) {
  var doc = o.doc, W = o.words || {};
  var UNREAD = 'This lead' + String.fromCharCode(8217) + 's plan could not be read. Nothing was changed.';
  var MOVED = 'This lead has moved on (booked, retainer, case, or Not Wanted) — the plan is kept as it was.';
  var STALE = 'Someone else changed this lead' + String.fromCharCode(8217) + 's plan just now — the page has been refreshed.';
  var OWNER_HINT = 'Change it in the Lead plan box at the top of the page (Who does it).';
  var OWNER_UNREAD = 'The owner cannot be changed on this page for now.';
  var S = { d: null, block: null, rev: 0, sel: { u: '', r: '', n: '' }, src: { u: '', r: '', n: '' }, dirty: false, viewer: null, asked: false, revHtml: null, ownerFilled: '' };
  function el(id) { return doc.getElementById(id); }
  function block() { return S.block || {}; }
  function plan() { return block().plan || {}; }
  function savedNext() { var p = plan(); return (p.n && p.n.val) || ''; }
  function savedDue() { var p = plan(); return (p.n && p.n.due) || ''; }
  function allowed() { var m = block().allowedNextByCombo || {}; return (m[S.sel.u + '|' + S.sel.r] || []).slice(); }
  function prefillNext() { var m = block().prefillNextByCombo || {}; return m[S.sel.u + '|' + S.sel.r] || ''; }
  function reviewOpen() { return !!(block().review && block().review.open); }
  /* Who to suggest for the choices in the box now (the server worked each choice out; none listed = nobody). */
  function suggestion() {
    var b = block(), m = b.suggestedByChoice;
    if (!m) return b.suggested || null;
    var i = m[S.sel.u + '|' + S.sel.r + '|' + S.sel.n];
    return i == null ? null : (b.suggestions || [])[i] || null;
  }
  /* What the person may do here: 'unread' | 'moved' (the lead is not open) | 'wait' (who is looking, not known yet) | 'signin' | 'edit' */
  function mode() {
    var b = block();
    if (b.state !== 'ok') return 'unread';
    if (!(b.duty && b.duty.open)) return 'moved';
    if (!S.viewer) return 'wait';
    if (!S.viewer.signedIn) return 'signin';
    return 'edit';
  }
  function signInHref() { return '/q/auth/monday?returnTo=' + encodeURIComponent('/admin/lead/' + o.leadId); }
  function hasOption(sel, v) { return Array.prototype.some.call(sel.querySelectorAll('option'), function (op) { return op.getAttribute('value') === v; }); }
  function fill() {
    var b = block(), p = plan();
    S.rev = b.rev;
    if (reviewOpen()) { S.sel.u = 'review'; S.src.u = 'forced'; }
    else if (p.u && p.u.val) { S.sel.u = p.u.val; S.src.u = 'saved'; }
    else { S.sel.u = (b.prefill && b.prefill.urgency) || ''; S.src.u = S.sel.u ? 'prefill' : ''; }
    S.sel.r = (p.r && p.r.val) || ''; S.src.r = S.sel.r ? 'saved' : '';
    if (savedNext()) { S.sel.n = savedNext(); S.src.n = 'saved'; }
    else { S.sel.n = prefillNext(); S.src.n = S.sel.n ? 'prefill' : ''; }
    var ps = el('lq-person'), due = el('lq-due'), v = b.leadOwner || '';
    if (ps) {
      if (v && !hasOption(ps, v)) { var op = doc.createElement('option'); op.setAttribute('value', v); op.value = v; op.textContent = v; ps.appendChild(op); }
      ps.value = v;
    }
    S.ownerFilled = v;   /* the owner the select was filled from: Save sends a person only when the select moved from it */
    if (due) due.value = savedDue();
  }
  function tagOf(g) { return S.src[g] === 'prefill' ? 'suggested' : ''; }
  function draw() {
    var b = block(), m = mode(), edit = m === 'edit', i;
    var st = el('lq-state');
    if (st) {
      st.innerHTML = m === 'unread' ? '<div class="lq-line">' + lqEsc(UNREAD) + '</div>'
        : m === 'moved' ? '<div class="lq-line">' + lqEsc(MOVED) + '</div>'
        : m === 'signin' ? '<div class="lq-line"><a href="' + lqEsc(signInHref()) + '">Sign in with Monday to fill this in</a></div>' : '';
    }
    /* redrawn only when it changes: the review box is an alert, read out again each time it is put on the page */
    var rv = el('lq-rev'), rh = b.state === 'ok' ? lqReviewHtml(b.review, edit) : '';
    if (rv && rh !== S.revHtml) { rv.innerHTML = rh; S.revHtml = rh; }
    var keysU = ['urgent', 'standard', 'review'], keysR = ['ready', 'future', 'info'], keysN = allowed();
    var offU = {}, offR = {}, offN = {};
    if (S.sel.n && keysN.indexOf(S.sel.n) < 0) { keysN.push(S.sel.n); offN[S.sel.n] = true; }   /* saved earlier, no longer offered here */
    if (!edit) { for (i = 0; i < 3; i++) { offU[keysU[i]] = true; offR[keysR[i]] = true; } keysN.forEach(function (k) { offN[k] = true; }); }
    else if (reviewOpen()) { offU.urgent = true; offU.standard = true; }
    var gu = el('lq-urg'), gr = el('lq-rdy'), gn = el('lq-next');
    if (gu) gu.innerHTML = lqGroupHtml('u', keysU, W.urgency, S.sel.u, tagOf('u'), offU);
    if (gr) gr.innerHTML = lqGroupHtml('r', keysR, W.readiness, S.sel.r, tagOf('r'), offR);
    if (gn) gn.innerHTML = keysN.length ? lqGroupHtml('n', keysN, W.next, S.sel.n, tagOf('n'), offN) : '<span class="muted">Choose the urgency and readiness first.</span>';
    var sg = el('lq-sugg'); if (sg) sg.innerHTML = (m === 'unread' || m === 'moved') ? '' : lqSuggHtml(suggestion(), edit);
    var ps = el('lq-person'), due = el('lq-due'), sv = el('lq-save');
    if (ps) ps.disabled = !edit;
    if (due) { due.disabled = !edit; var t = o.today ? o.today() : ''; if (t) due.min = t; }
    if (sv) { sv.style.display = (m === 'unread' || m === 'moved') ? 'none' : ''; sv.disabled = !edit; }
    var ft = el('lq-foot');
    if (ft) ft.textContent = b.lastSaved ? ('Last saved by ' + (b.lastSaved.by || 'someone') + ' · ' + b.lastSaved.at) : (b.state === 'ok' ? 'Not saved yet.' : '');
  }
  function pick(g, v) {
    if (mode() !== 'edit') return false;
    if (g === 'u' && reviewOpen() && (v === 'urgent' || v === 'standard')) return false;
    S.sel[g] = v; S.src[g] = 'user'; S.dirty = true;
    if (g !== 'n') {
      if (S.sel.n && allowed().indexOf(S.sel.n) < 0) { S.sel.n = ''; S.src.n = ''; }
      if (!S.sel.n || S.src.n === 'prefill') { S.sel.n = prefillNext(); S.src.n = S.sel.n ? 'prefill' : ''; }
    }
    draw();
    return true;
  }
  /* What Save sends: the boxes as shown. The forced review is never sent (it is worked out, never stored); the date
     and the person only when changed (an overdue lead can change its urgency without moving its date). */
  function payload() {
    var out = { rev: S.rev };
    if (S.sel.u && S.src.u !== 'forced') out.urgency = S.sel.u;
    if (S.sel.r) out.readiness = S.sel.r;
    if (S.sel.n) out.next = S.sel.n;
    var due = el('lq-due'), ps = el('lq-person');
    var dv = due ? String(due.value || '') : savedDue();
    if (dv !== savedDue()) out.due = dv;
    var pv = ps ? String(ps.value || '') : S.ownerFilled;
    if (pv !== S.ownerFilled) { out.person = pv; out.ownerWas = S.ownerFilled; }
    return out;
  }
  /* The page's own checks (the server checks the same and more). */
  function check(p) {
    var next = p.next || savedNext(), due = p.due !== undefined ? p.due : savedDue(), today = o.today ? o.today() : '';
    if (!p.next && savedNext() && savedNext() !== 'close' && allowed().indexOf(savedNext()) < 0) return { msg: 'Choose a next step.', focus: '' };
    if (next && next !== 'close' && !due) return { msg: 'Choose by when.', focus: 'lq-due' };
    if (p.due && today && p.due < today) return { msg: 'Choose today or a later day.', focus: 'lq-due' };
    return null;
  }
  /* After a save or a review: redraw from the answer (no reload); someone else's change → reload; signed out → the link. */
  function answer(res, msgId) {
    var j = (res && res.j) || {};
    if (res && res.ok) {
      S.dirty = false;
      if (o.onSaved) o.onSaved(j);
      if (j.noted && o.updatesReload) o.updatesReload();
      return 'saved';
    }
    if (j.code === 'stale') {
      S.dirty = false;
      o.actMsg(msgId, 'err', (j.clash || !j.error) ? STALE : j.error + ' The page has been refreshed.');
      if (o.reload) o.reload();
      return 'stale';
    }
    if (j.loginUrl) { if (o.resetViewer) o.resetViewer(); S.viewer = { signedIn: false }; draw(); return 'signin'; }
    return 'error';
  }
  function save(btn) {
    if (mode() !== 'edit') return null;
    var p = payload(), bad = check(p);
    if (bad) { o.actMsg('lq-msg', 'err', bad.msg); var f = bad.focus ? el(bad.focus) : null; if (f && f.focus) f.focus(); return null; }
    var r = o.doAction(btn, 'leadPlanSave', null, JSON.stringify(p), 'lq-msg');
    if (!r) return null;
    return r.then(function (res) { return answer(res, 'lq-msg'); });
  }
  /* "I have reviewed it": the shared pop-up; the person chooses Urgent or Standard; ONE save records both. */
  function openReview() {
    if (mode() !== 'edit' || !reviewOpen() || !o.dialog) return null;
    var d = o.dialog({ labelledBy: 'lq-dlg-t', group: 'lq' }), to = '';
    var keys = ['urgent', 'standard'];
    d.box.innerHTML = '<h3 id="lq-dlg-t">Review this lead</h3>'
      + '<p class="lq-dlg-why">' + lqEsc((block().review.why || []).join('; ')) + '</p>'
      + '<div class="lq-l" id="lq-dlg-l">Urgency after your review</div>'
      + '<div class="lq-grp" id="lq-dlg-grp" role="radiogroup" aria-labelledby="lq-dlg-l">' + lqGroupHtml('h', keys, W.urgency, '', '', {}) + '</div>'
      + '<div id="lq-dlg-msg" class="act-msg" role="status"></div>'
      + '<div class="tdlg-actions"><button type="button" class="btn" data-x>Cancel</button><button type="button" class="btn primary" data-go>Confirm</button></div>';
    var grp = d.box.querySelector('[role="radiogroup"]'), go = d.box.querySelector('[data-go]'), x = d.box.querySelector('[data-x]');
    if (x) x.onclick = function () { d.tryClose('x'); };
    grp.addEventListener('click', function (e) {
      var b = e && e.target && e.target.closest ? e.target.closest('[data-lq-v]') : null;
      if (!b || d.busy) return;
      to = b.getAttribute('data-lq-v'); d.dirty = true;
      grp.innerHTML = lqGroupHtml('h', keys, W.urgency, to, '', {});
      lqFocusBtn(grp, 'h', to);   /* the focus stays in the pop-up, on the choice just made */
    });
    go.onclick = function () {
      if (!to) { o.actMsg('lq-dlg-msg', 'err', 'Choose Urgent or Standard.'); return; }
      var id = d.openId;
      /* sig = the reasons shown in this box: a reason added since is refused, never marked reviewed unseen */
      var r = o.doAction(go, 'leadPlanClearReview', null, JSON.stringify({ rev: S.rev, to: to, sig: String(block().review.sig || '') }), 'lq-dlg-msg');
      if (!r) return;
      d.setBusy(true);
      r.then(function (res) {
        d.setBusy(false);
        var j = (res && res.j) || {}, here = d.still(id);
        if ((res && res.ok) || j.code === 'stale') {
          if (here) d.close(true);
          answer(res, 'lq-msg');
          if (res && res.ok) o.actMsg('lq-msg', 'ok', j.message || 'Review done.');
          return;
        }
        if (j.loginUrl) {
          answer(res, 'lq-msg');
          var em = here ? el('lq-dlg-msg') : null;
          if (em) em.innerHTML = lqEsc(j.error || 'Sign in with Monday first.') + ' <a href="' + lqEsc(signInHref()) + '">Sign in with Monday</a>';
        }
      });
    };
    return d;
  }
  function hydrate(d) {
    S.d = d;
    var row = el('lq-row'), sum = el('lq-summary');
    if (!d || !d.leadPlan) { lqBare(doc, d); return; }
    if (row) row.style.display = '';
    /* moved on with no plan ever saved: no box ("Why this priority" and the owner select still show) */
    lqShowCard(doc, !lqHideBox(d.leadPlan));
    S.block = d.leadPlan;
    if (!S.dirty) fill();   /* never overwrite half-made choices (their rev stays: a change by someone else is refused, not lost) */
    var wy = el('lq-why'); if (wy) wy.innerHTML = lqWhyHtml(d);
    var bm = mode();
    /* a lead that has moved on shows the old owner select instead (leadMovedOn); the hint is for an open lead's text */
    lqOwnerLines(doc, S.block.leadOwner || '', (bm === 'unread' || bm === 'moved') ? OWNER_UNREAD : OWNER_HINT, d.leadMovedOn === true);
    if (sum) sum.innerHTML = lqSummaryHtml(S.block, W);
    if (!S.viewer && !S.asked && o.viewer) { S.asked = true; o.viewer(function (v) { S.viewer = v || { signedIn: false }; draw(); }); }
    draw();
  }
  /* Bound once: the parts are redrawn, the handlers stay. */
  function onPick(e) {
    var b = e && e.target && e.target.closest ? e.target.closest('[data-lq-v]') : null;
    if (!b || b.disabled || b.hasAttribute('disabled')) return;
    var g = b.getAttribute('data-lq-g'), v = b.getAttribute('data-lq-v');
    /* the groups are redrawn: put the keyboard focus back on the same choice */
    if (pick(g, v)) lqFocusBtn(el(g === 'u' ? 'lq-urg' : g === 'r' ? 'lq-rdy' : 'lq-next'), g, v);
  }
  ['lq-urg', 'lq-rdy', 'lq-next'].forEach(function (id) { var g = el(id); if (g) g.addEventListener('click', onPick); });
  var psel = el('lq-person'), pdue = el('lq-due'), psave = el('lq-save'), psug = el('lq-sugg'), prev = el('lq-rev'), psum = el('lq-summary');
  if (psel) psel.addEventListener('change', function () { S.dirty = true; });
  if (pdue) { pdue.addEventListener('change', function () { S.dirty = true; }); pdue.addEventListener('input', function () { S.dirty = true; }); }
  if (psave) psave.addEventListener('click', function () { save(psave); });
  if (psug) psug.addEventListener('click', function (e) {
    var b = e && e.target && e.target.closest ? e.target.closest('[data-lq-use]') : null;
    if (!b || mode() !== 'edit' || !psel) return;
    var v = b.getAttribute('data-lq-use');
    if (!hasOption(psel, v)) return;
    psel.value = v; S.dirty = true;   /* fills only: nothing is saved until Save */
  });
  if (prev) prev.addEventListener('click', function (e) {
    var b = e && e.target && e.target.closest ? e.target.closest('[data-lq-review]') : null;
    if (b) openReview();
  });
  if (psum) psum.addEventListener('click', function (e) {
    var b = e && e.target && e.target.closest ? e.target.closest('[data-lq-go]') : null;
    var c = b ? el('lq-card') : null;
    if (c && c.style.display !== 'none' && c.scrollIntoView) c.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  return { hydrate: hydrate, draw: draw, save: save, pick: pick, openReview: openReview, payload: payload, check: check, state: function () { return S; } };
}

/** The page's own hook-up (needs the lead page's doAction, actMsg, load, render, LEAD_DETAIL and the shared pop-up code). */
function leadPlanBoot(words) {
  try {
    return tdotLeadPlan({
      leadId: LEAD_ID, doc: document, words: words,
      doAction: doAction, actMsg: actMsg, viewer: tdotBlViewer,
      resetViewer: function () { TDOT_BL.viewer = null; },
      dialog: tdotDialogNew, today: tdotTorontoDay,
      reload: function () { load(); },
      updatesReload: function () { var r = window.tdotUpdatesReload_updw; if (typeof r === 'function') r(); },
      /* only the box, the summary line and the owner lines are redrawn — never the whole page: render() would put back
         older copies of things saved since the page loaded (the invite text, the consultant, "invite sent") */
      onSaved: function (ans) {
        if (LEAD_DETAIL && ans && ans.leadPlan) { LEAD_DETAIL.leadPlan = ans.leadPlan; LEAD_DETAIL.leadOwner = ans.leadOwner || ''; hydrateLeadPlan(LEAD_DETAIL); }
        else load();
      }
    });
  } catch (e) { return null; }
}

// ── Closing a lead (B-close, Round 2 Part B, 2026-12-09) ─────────────────────
// Put on the page ONLY with Part B (LEAD_QUALIFY=on), through leadPlanJs(): the panel page carries LEAD_PLAN_JS exactly as
// on 101eec0 (spec v4 §0.12). With Part B the box's own source gets a few build-time swaps (CLOSE_SWAPS) that call
// these functions: the 'closed' state, the closure line, the Close window and Reopen. The Close window, Reopen and the
// "send anyway?" asks need closing switched on when the page was built (LQC.close).

/** The words of the closed lead's box (the reasons) and whether closing was on when the page was built. */
function lqcWords(close) { return { reasons: rules.reasonWords(!!close), close: !!close }; }

/** The state line of the box with a closure on record (block.closure). cur = the line the box drew; m = its mode. */
function lqcStateHtml(b, m, cur, viewer, href) {
  var c = b && b.closure;
  if (!c) return cur;
  var line = (c.by ? ' by ' + lqEsc(c.by) : '') + (c.at ? ' on ' + lqEsc(String(c.at).slice(0, 10)) : '') + ': ' + lqEsc(c.words || c.reason || '')
    + (c.reason === 'other' && c.text ? '. Other: ' + lqEsc(c.text) : '');
  if (m === 'closed') {
    var h = '<div class="lq-line lq-closed" role="status"><b>Closed</b>' + line + '</div>';
    if (LQC.close) {
      if (viewer && viewer.signedIn) h += '<div class="lq-acts"><button type="button" class="btn" data-lq-reopen="1">Reopen</button></div>';
      else if (viewer) h += '<div class="lq-line"><a href="' + lqEsc(href) + '">Sign in with Monday to reopen</a></div>';
    }
    return h;
  }
  if (m === 'moved') return cur + '<div class="lq-line">Closed earlier' + line + '.</div>';
  if (!b.closeEnabled && c.inForce === false && m !== 'unread') {
    /* closing switched off with a closure left (spec v3 §5.3, PB-Q3 = A) */
    return cur + '<div class="lq-line">Closed earlier' + line + '. Closing is switched off, so this lead is treated as open, but its booking reminders stay stopped. Changing the urgency, readiness or next step and saving removes the closure for good.</div>';
  }
  return cur;
}

/** The plan summary of a closed lead (the closure in force): a grey "Closed" chip and "by X · day" instead of "Next: Close". */
function lqSummaryHtmlClosed(block, words) {
  var b = block || {}, c = b.closure;
  if (b.state !== 'ok' || !c || !(b.duty && b.duty.closed)) return lqSummaryHtmlOpen(block, words);
  var t = (c.by ? 'by ' + lqEsc(c.by) : '') + (c.at ? (c.by ? ' · ' : '') + lqEsc(String(c.at).slice(0, 10)) : '');
  return '<span class="chip grey">Closed</span>' + (t ? ' <span class="lq-next">' + t + '</span>' : '');
}

/** Is the lead on this page closed in the Lead plan (the closure in force)? For the "send anyway?" asks. */
function lqIsClosed() {
  return !!(LEAD_DETAIL && LEAD_DETAIL.leadPlan && LEAD_DETAIL.leadPlan.duty && LEAD_DETAIL.leadPlan.duty.closed);
}

/**
 * The Close window and Reopen, made inside tdotLeadPlan (by a build-time swap) with its own parts:
 * x = { o, S, W, el, block, mode, answer, signInHref }. Binds Reopen on #lq-state. Returns { openClose, reopen }.
 */
function lqcMake(x) {
  var o = x.o, S = x.S, APOS = String.fromCharCode(8217);
  var REOPEN_ASK = 'Reopen this lead? It goes back to its category and stage on the Leads list. Booking reminders that are still due may go out again.';
  function openClose() {
    if (x.mode() !== 'edit' || !LQC.close || !o.dialog) return null;
    var b = x.block(), d = o.dialog({ labelledBy: 'lq-cl-t', group: 'lq' }), reason = '';
    var keys = ['not-viable', 'other'];
    var lines = '<p class="lq-cl-line">No email is sent. Contact the client yourself if they should hear from us.</p>'
      + '<p class="lq-cl-line">Booking reminders stop.</p>';
    if (b.followUpStays) lines += '<p class="lq-cl-line">This lead' + APOS + 's Follow-Up date stays and will still show as due. Change the Outcome too if they should not be followed up.</p>';
    if (b.review && b.review.open) lines += '<p class="lq-dlg-why">This lead has a deadline warning: ' + lqEsc((b.review.why || []).join('; ')) + '. Closing it records that you looked at it.</p>';
    if (S.dirty) lines += '<p class="lq-cl-line">Your other changes in the box are not saved by closing.</p>';
    d.box.innerHTML = '<h3 id="lq-cl-t">Close this lead</h3>'
      + '<div class="lq-l" id="lq-cl-l">Reason</div>'
      + '<div class="lq-grp" id="lq-cl-grp" role="radiogroup" aria-labelledby="lq-cl-l">' + lqGroupHtml('c', keys, LQC.reasons, '', '', {}) + '</div>'
      + '<div id="lq-cl-other" style="display:none"><label class="lq-l" for="lq-cl-text">Say why</label><textarea id="lq-cl-text" rows="3" maxlength="200"></textarea></div>'
      + lines
      + '<div id="lq-cl-msg" class="act-msg" role="status"></div>'
      + '<div class="tdlg-actions"><button type="button" class="btn" data-x>Cancel</button><button type="button" class="btn primary" data-go>Close lead</button></div>';
    var grp = d.box.querySelector('[role="radiogroup"]'), go = d.box.querySelector('[data-go]'), cx = d.box.querySelector('[data-x]');
    var other = d.box.querySelector('#lq-cl-other'), ta = d.box.querySelector('#lq-cl-text');
    if (cx) cx.onclick = function () { d.tryClose('x'); };
    if (ta) ta.addEventListener('input', function () { d.dirty = true; });
    grp.addEventListener('click', function (e) {
      var bt = e && e.target && e.target.closest ? e.target.closest('[data-lq-v]') : null;
      if (!bt || d.busy) return;
      reason = bt.getAttribute('data-lq-v'); d.dirty = true;
      grp.innerHTML = lqGroupHtml('c', keys, LQC.reasons, reason, '', {});
      if (other) other.style.display = reason === 'other' ? '' : 'none';
      lqFocusBtn(grp, 'c', reason);
    });
    go.onclick = function () {
      if (d.busy) return;
      if (!reason) { o.actMsg('lq-cl-msg', 'err', 'Choose a reason.'); return; }
      var text = reason === 'other' && ta ? String(ta.value || '').trim() : '';
      if (reason === 'other' && text.length < 3) { o.actMsg('lq-cl-msg', 'err', 'Say why (at least 3 characters).'); if (ta && ta.focus) ta.focus(); return; }
      var id = d.openId;
      var r = o.doAction(go, 'leadClose', null, JSON.stringify({ rev: S.rev, reason: reason, text: text }), 'lq-cl-msg');
      if (!r) return;
      d.setBusy(true);
      r.then(function (res) {
        d.setBusy(false);
        var j = (res && res.j) || {}, here = d.still(id);
        if ((res && res.ok) || j.code === 'stale') {
          if (here) d.close(true);
          x.answer(res, 'lq-msg');
          if (res && res.ok) o.actMsg('lq-msg', 'ok', j.message || 'Lead closed.');
          return;
        }
        if (j.loginUrl) {
          x.answer(res, 'lq-msg');
          var em = here ? x.el('lq-cl-msg') : null;
          if (em) em.innerHTML = lqEsc(j.error || 'Sign in with Monday first.') + ' <a href="' + lqEsc(x.signInHref()) + '">Sign in with Monday</a>';
        }
      });
    };
    return d;
  }
  function reopen(btn) {
    if (x.mode() !== 'closed' || !LQC.close || !S.viewer || !S.viewer.signedIn) return null;
    var r = o.doAction(btn, 'leadReopen', REOPEN_ASK, JSON.stringify({ rev: S.rev }), 'lq-msg');
    if (!r) return null;
    return r.then(function (res) { return x.answer(res, 'lq-msg'); });
  }
  var st = x.el('lq-state');
  if (st) st.addEventListener('click', function (e) {
    var bt = e && e.target && e.target.closest ? e.target.closest('[data-lq-reopen]') : null;
    if (bt) reopen(bt);
  });
  return { openClose: openClose, reopen: reopen };
}

/** The build-time swaps of the box's source with Part B (each text must be there exactly once; checked at load). */
const CLOSE_SWAPS = [
  ["    if (!(b.duty && b.duty.open)) return 'moved';",
    "    if (b.duty && b.duty.closed) return 'closed';\n    if (!(b.duty && b.duty.open)) return 'moved';"],
  ["      st.innerHTML = m === 'unread' ?", "      st.innerHTML = lqcStateHtml(b, m, m === 'unread' ?"],
  ["'\">Sign in with Monday to fill this in</a></div>' : '';", "'\">Sign in with Monday to fill this in</a></div>' : '', S.viewer, signInHref());"],
  ["var sg = el('lq-sugg'); if (sg) sg.innerHTML = (m === 'unread' || m === 'moved')",
    "var sg = el('lq-sugg'); if (sg) sg.innerHTML = (m === 'unread' || m === 'moved' || m === 'closed')"],
  ["if (sv) { sv.style.display = (m === 'unread' || m === 'moved')",
    "if (sv) { sv.style.display = (m === 'unread' || m === 'moved' || m === 'closed')"],
  ["(bm === 'unread' || bm === 'moved')", "(bm === 'unread' || bm === 'moved' || bm === 'closed')"],
  ["    S.sel[g] = v; S.src[g] = 'user'; S.dirty = true;",
    "    if (g === 'n' && v === 'close' && LQC.close) { LQX.openClose(); return false; }\n    S.sel[g] = v; S.src[g] = 'user'; S.dirty = true;"],
  ["    if (next && next !== 'close' && !due) return",
    "    if (p.next === 'close' && p.due) return { msg: 'Close has no date. Choose another next step to set a date.', focus: 'lq-due' };\n    if (next && next !== 'close' && !due) return"],
  ['  function hydrate(d) {',
    '  var LQX = lqcMake({ o: o, S: S, W: W, el: el, block: block, mode: mode, answer: answer, signInHref: signInHref });\n  function hydrate(d) {'],
  ['  return { hydrate: hydrate, draw: draw,', '  return { openClose: LQX.openClose, reopen: LQX.reopen, hydrate: hydrate, draw: draw,'],
];
/** The boot's onSaved also takes the answer's leadMovedOn (sent while closing is on): the owner area swaps at once. */
const BOOT_SWAPS = [
  ["LEAD_DETAIL.leadOwner = ans.leadOwner || '';",
    "LEAD_DETAIL.leadOwner = ans.leadOwner || ''; if (typeof ans.leadMovedOn === 'boolean') LEAD_DETAIL.leadMovedOn = ans.leadMovedOn;"],
];
function swapAll(src, swaps, name) {
  let out = src;
  for (const [from, to] of swaps) {
    const n = out.split(from).length - 1;
    if (n !== 1) throw new Error(`leadPlanUi: ${name} swap text found ${n} times: ${from.slice(0, 50)}`);
    out = out.split(from).join(to);
  }
  return out;
}

/** "This lead is closed — send anyway?" (idea 2): the booking invite and the webinar email ask first, on the lead page and the consultation page. */
const CLOSED_SEND_ASK = 'This lead is closed in the Lead plan — send anyway? It stays closed and no reminders follow. Reopen it if you are working on it again.';
/** The ask, put at the top of a send handler on the lead page (only with closing on at page build). */
const CLOSED_SEND_JS = "if(lqIsClosed() && !confirm(" + JSON.stringify(CLOSED_SEND_ASK) + ")) return;";
/** The lead page's reminder line, with closing on at page build. */
const CLOSED_REMINDER_SENTENCE = ' Closing the lead in the Lead plan stops them too.';

const NL = '\n';
const LEAD_PLAN_FUNCTIONS = [lqEsc, lqLaneClass, lqClassified, lqNoPlan, lqHideBox, lqShowCard, lqSummaryHtml, lqWhyHtml, lqGroupHtml, lqSuggHtml, lqReviewHtml, lqFocusBtn, lqOwnerLines, lqBare, tdotLeadPlan];
const WORDS_JSON = JSON.stringify(LQ_WORDS);
// The words go into a page script: plain text only (no tag, no backslash) — checked here, once.
if (/[<\\`]|\$\{/.test(WORDS_JSON)) throw new Error('leadPlanUi: the Lead plan words must be plain text');
const LEAD_PLAN_JS = '/* ── The Lead plan box (leadPlanUi.js) ── */' + NL
  + LEAD_PLAN_FUNCTIONS.map(function (f) { return f.toString(); }).join(NL) + NL
  + 'var LQ = (' + leadPlanBoot.toString() + ')(' + WORDS_JSON + ');' + NL
  /* a slip in the box never stops the rest of the lead page from drawing */
  /* without the box the owner and the priority reasons still show (lqBare) */
  + 'function hydrateLeadPlan(d){ if(!LQ){ try{ lqBare(document,d); }catch(e){} return; } try{ LQ.hydrate(d); }catch(e){ if(typeof console!=="undefined"&&console.warn) console.warn("Lead plan box: "+(e&&e.message)); try{ lqBare(document,d); }catch(e2){} } }' + NL;
/** With Part B (LEAD_QUALIFY=on) only, after LEAD_PLAN_JS: the summary line that agrees with the Leads list. Never on the panel page. */
const LEAD_PLAN_ON_JS = '/* ── the Lead plan summary with the Leads list sheets (leadPlanUi.js) ── */' + NL
  + 'var lqSummaryHtmlOff = lqSummaryHtml;' + NL
  + lqSummaryHtmlOn.toString().split('lqSummaryHtml(block, words)').join('lqSummaryHtmlOff(block, words)') + NL
  + 'lqSummaryHtml = lqSummaryHtmlOn;' + NL;

const CLOSE_FUNCTIONS = [lqcStateHtml, lqcMake];
/** With closing on at page build, the Close window offers every reason the page carries (LQC.reasons, in their order —
    "Resolved without a consultation" among them). Closing off: lqcMake exactly as before (it never opens then). */
const CLOSE_KEYS_SWAPS = [["    var keys = ['not-viable', 'other'];", '    var keys = Object.keys(LQC.reasons);']];
const CLOSE_FUNCTIONS_CLOSE_SRC = CLOSE_FUNCTIONS.map((f) => (f === lqcMake ? swapAll(f.toString(), CLOSE_KEYS_SWAPS, 'lqcMake') : f.toString()));
const LEAD_PLAN_FUNCTIONS_ON = LEAD_PLAN_FUNCTIONS.map((f) => (f === tdotLeadPlan ? swapAll(f.toString(), CLOSE_SWAPS, 'tdotLeadPlan') : f.toString()));
const BOOT_ON_SRC = swapAll(leadPlanBoot.toString(), BOOT_SWAPS, 'leadPlanBoot');

/**
 * The lead page's Lead plan script.
 *   panel (on false): LEAD_PLAN_JS exactly as on 101eec0.
 *   Part B (on true): the box with the closing swaps, the closure line read-only, the summary that agrees with the list,
 *   and — with close (closing on at page build) — the Close window, Reopen and lqIsClosed for the "send anyway?" asks.
 */
function leadPlanJs(o) {
  const x = o || {};
  if (!x.on) return LEAD_PLAN_JS;
  const lqc = JSON.stringify(lqcWords(!!x.close));
  if (/[<\\`]|\$\{/.test(lqc)) throw new Error('leadPlanUi: the closing words must be plain text');
  return '/* ── The Lead plan box (leadPlanUi.js) ── */' + NL
    + 'var LQC = ' + lqc + ';' + NL
    + LEAD_PLAN_FUNCTIONS_ON.join(NL) + NL
    + (x.close ? CLOSE_FUNCTIONS_CLOSE_SRC : CLOSE_FUNCTIONS.map((f) => f.toString())).join(NL) + NL
    + (x.close ? lqIsClosed.toString() + NL : '')
    + 'var LQ = (' + BOOT_ON_SRC + ')(' + WORDS_JSON + ');' + NL
    + 'function hydrateLeadPlan(d){ if(!LQ){ try{ lqBare(document,d); }catch(e){} return; } try{ LQ.hydrate(d); }catch(e){ if(typeof console!=="undefined"&&console.warn) console.warn("Lead plan box: "+(e&&e.message)); try{ lqBare(document,d); }catch(e2){} } }' + NL
    + LEAD_PLAN_ON_JS
    + '/* ── a closed lead' + String.fromCharCode(8217) + 's summary (leadPlanUi.js) ── */' + NL
    + 'var lqSummaryHtmlOpen = lqSummaryHtml;' + NL
    + lqSummaryHtmlClosed.toString() + NL
    + 'lqSummaryHtml = lqSummaryHtmlClosed;' + NL;
}

module.exports = {
  LQ_WORDS, LEAD_PLAN_CSS, LEAD_PLAN_JS, LEAD_PLAN_ON_JS, lqSummaryHtmlOn, leadPlanJs, lqcWords, lqcStateHtml, lqcMake, lqSummaryHtmlClosed, lqIsClosed,
  CLOSE_SWAPS, CLOSE_KEYS_SWAPS, CLOSE_FUNCTIONS_CLOSE_SRC, BOOT_SWAPS, CLOSED_SEND_ASK, CLOSED_SEND_JS, CLOSED_REMINDER_SENTENCE, CLOSE_FUNCTIONS, LEAD_PLAN_SUMMARY_HTML, LEAD_OWNER_RO_HTML, leadOwnerHtml,
  WEB_CONSENT_HTML, WEB_CONSENT_RENDER_JS, WEB_CONSENT_ASK_JS, OWNER_USE_PLAN_JS,
  leadPlanCardHtml, LEAD_PLAN_FUNCTIONS, leadPlanBoot,
  lqEsc, lqLaneClass, lqClassified, lqNoPlan, lqHideBox, lqShowCard, lqSummaryHtml, lqWhyHtml, lqGroupHtml, lqSuggHtml, lqReviewHtml, lqFocusBtn, lqOwnerLines, lqBare, tdotLeadPlan,
};
