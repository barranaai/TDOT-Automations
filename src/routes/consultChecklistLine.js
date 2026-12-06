'use strict';

/**
 * The checklist line on the consultation record (2026-12-06, switch CONSULT_CHECKLIST):
 * a Ready pill, an Agreement chip and a Payment chip, in one line under the header.
 *
 * The server sends the facts (consultantPortalService.consultChecklist); this turns them
 * into the line's HTML. The Ready word is the Consultations list's own word (the
 * server takes it from the list's row builder, which is the one place that asks the Ready
 * rule), and "Consultation over" is the list's own rule (listSpecs.js), so the record and
 * the list say the same thing.
 *
 * Display only: nothing is blocked, written or emailed. It shows what the app has on
 * record now, so a client who paid outside the app reads "No payment recorded" — the
 * words say "recorded" on purpose.
 *
 * Plain browser JavaScript injected with Function#toString (like listSpecs.js): it refers
 * to nothing outside itself. Never throws. Anything missing or not understood gives ''
 * and the page hides the line — a half-filled line is worse than none.
 */

/* eslint-disable no-var */

/* k = the payload's "checklist" object; esc = the page's escHtml. Returns the line's HTML, or '' to hide it. */
function consultChecklistHtml(k, esc) {
  try {
    if (!k || typeof k !== 'object' || typeof esc !== 'function') return '';
    var has = function (o, w) { return Object.prototype.hasOwnProperty.call(o, w); };
    var chip = function (tone, key, text, tip) {
      return '<span class="chip ' + tone + '"' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' + (key ? '<span class="pk">' + esc(key) + '</span> ' : '') + esc(text) + '</span>';
    };

    /* Ready: the list's word, in full words. Once the consultation is over it reads "Consultation over", as the list does. */
    var READY = { ready: ['green', 'Ready'], agreement: ['amber', 'Agreement not signed'], form: ['amber', 'Form not in'],
      both: ['red', 'Agreement and form missing'], notsent: ['amber', 'Not sent'], notasked: ['grey', 'Not asked'] };
    var w = typeof k.ready === 'string' ? k.ready : '';
    if (!has(READY, w)) return '';
    var r = k.over === true ? ['grey', 'Consultation over'] : READY[w];

    /* Agreement: the consultation agreement, as recorded. */
    var a = k.agreement;
    if (!a || typeof a !== 'object') return '';
    var day = /^\d{4}-\d{2}-\d{2}/.test(String(a.date == null ? '' : a.date)) ? String(a.date).slice(0, 10) : '';
    var AG = { signed: ['green', day ? 'Signed ' + day : 'Signed'], sent: ['blue', 'Sent, not signed'],
      none: ['grey', 'No agreement on record'], notasked: ['grey', 'Not asked'] };
    if (typeof a.state !== 'string' || !has(AG, a.state)) return '';

    /* Payment: the consultation fee, as recorded. "No payment recorded" is red only when the server says so
       (alert) — never on a direct consultation, where the fee may be saved unpaid on purpose. */
    var p = k.payment;
    if (!p || typeof p !== 'object') return '';
    var HOW = { app: 'Online (app)', cash: 'Cash', 'e-transfer': 'E-transfer', square: 'Square', invoice: 'Invoice', other: 'Other' };
    var how = (typeof p.method === 'string' && has(HOW, p.method)) ? HOW[p.method] : '';
    var PAY = { paid: ['green', how ? 'Paid · ' + how : 'Paid'], waived: ['grey', 'Waived'],
      none: [p.alert === true ? 'red' : 'grey', 'No payment recorded'] };
    if (typeof p.state !== 'string' || !has(PAY, p.state)) return '';

    /* the hover text explains "Ready"; it does not belong on "Consultation over" */
    return chip(r[0], '', r[1], k.over === true ? '' : 'Ready = the consultation agreement is signed and the pre-consultation form is in.') +
      chip(AG[a.state][0], 'Agreement', AG[a.state][1]) +
      chip(PAY[p.state][0], 'Payment', PAY[p.state][1]) +
      '<span class="ckl-note">Shows what is recorded in the app now, not the state at meeting time.</span>';
  } catch (e) { return ''; }
}

/* The page's own step, called AFTER render() and never from inside it: a slip here must not replace the record with
   "Failed to load". d = the record's payload. No "checklist" in it (the switch is off on the server that answered, or an
   older copy of the app answered during a deploy) = the page stays exactly the old page: no line, the old card title.
   doc = the page's document, esc = its escHtml (both passed in, so tests can run this without a browser). */
function consultChecklistFill(d, doc, esc) {
  var k = (d && typeof d === 'object' && d.checklist && typeof d.checklist === 'object') ? d.checklist : null;
  /* 1. the line */
  try {
    var el = doc.getElementById('c-ckl');
    if (el) { var h = k ? consultChecklistHtml(k, esc) : ''; el.innerHTML = h; el.hidden = !h; }
  } catch (e) { try { var x = doc.getElementById('c-ckl'); if (x) { x.innerHTML = ''; x.hidden = true; } } catch (e2) { /* nothing more to do */ } }
  /* 2. the card "AI triage notes" is called "AI briefing" — apart from the line, so one failing never stops the other */
  try {
    if (!k) return;
    var t = doc.getElementById('c-ai-t'), box = doc.getElementById('c-ai');
    if (!t || !box) return;
    t.textContent = 'AI briefing';
    var any = !!(d.aiTalkingPoints || d.aiComplianceFlags || d.priorityReasons);
    if (!any) { box.innerHTML = '<div class="notyet">No AI briefing: this client did not come through the website form.</div>'; return; }
    /* "Written by AI" is said only when something in the card was: the priority reasons come from fixed rules, not from AI */
    if (!(d.aiTalkingPoints || d.aiComplianceFlags)) return;
    if (String(box.innerHTML).indexOf('ckl-ai-note') === -1) box.innerHTML = '<div class="ckl-ai-note">Written by AI when the client filled the website form. Not checked by staff.</div>' + box.innerHTML;
  } catch (e) { /* the card stays as render() left it */ }
}

/* The look of the two grey notes, apart from the line's layout, so the lead page (which has the AI card but no line)
   can take just this. --st-grey-fg is #334155 (adminShared.js), on the white card of either page: about 10:1. */
const CONSULT_AI_NOTE_CSS = `
  /* the two notes are warnings staff must be able to read: the dark grey of the grey chips, not the page's faint grey */
  .ckl-note, .ckl-ai-note { font-size:12px; color:var(--st-grey-fg); }
  .ckl-ai-note { margin-bottom:8px; }`;

const CONSULT_CHECKLIST_CSS = `
  /* The checklist line (CONSULT_CHECKLIST): under the header, outside it — the header's own pills are not repeated */
  .ckl { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin:0 0 14px; padding:0 4px; }
  .ckl[hidden] { display:none; }` + CONSULT_AI_NOTE_CSS;

const CONSULT_CHECKLIST_HTML = '<div class="ckl" id="c-ckl" hidden></div>';

/* The script text the page adds when the switch is on. */
const CONSULT_CHECKLIST_JS = consultChecklistHtml.toString() + '\n' + consultChecklistFill.toString();

/* ── The lead page's AI card (same switch) ──
   The lead page shows the same three fields in its own card, so it carries the same grey line under the same rule.
   The sentence is written ONCE, inside consultChecklistFill above (that function is sent to the browser as text and
   may refer to nothing outside itself); here it is read out of that text, so the two pages cannot drift apart.
   Not found (someone reworded the code around it) = '' = no line on the lead page, never a broken page. */
const CONSULT_AI_NOTE_HTML = (/<div class="ckl-ai-note">[^<']*<\/div>/.exec(consultChecklistFill.toString()) || [''])[0];

/* d = the lead's payload. Gives the grey line only when something AI-written is shown (talking points or compliance
   flags); the priority reasons come from fixed rules, so a card with only those — or an empty card — gets ''.
   A cell holding only spaces or a line break shows nothing, so it does not count as text.
   Plain browser JavaScript, sent with Function#toString; CONSULT_AI_NOTE is the page's own var (below). Never throws. */
function consultLeadAiNote(d) {
  try {
    if (!d || typeof d !== 'object' || typeof CONSULT_AI_NOTE !== 'string') return '';
    var has = function (v) { return !!v && /\S/.test(String(v)); };
    return (has(d.aiTalkingPoints) || has(d.aiComplianceFlags)) ? CONSULT_AI_NOTE : '';
  } catch (e) { return ''; }
}

/* What the lead page adds to its script when the switch is on. JSON.stringify makes the sentence a safe script string. */
const CONSULT_LEAD_AI_NOTE_JS = 'var CONSULT_AI_NOTE=' + JSON.stringify(CONSULT_AI_NOTE_HTML) + ';\n' + consultLeadAiNote.toString();

module.exports = { consultChecklistHtml, consultChecklistFill, consultLeadAiNote, CONSULT_CHECKLIST_CSS, CONSULT_AI_NOTE_CSS, CONSULT_CHECKLIST_HTML,
  CONSULT_CHECKLIST_JS, CONSULT_AI_NOTE_HTML, CONSULT_LEAD_AI_NOTE_JS };
