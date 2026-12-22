'use strict';

/**
 * The System page (step 1 of the System plan, owner 2026-12-22 "approve all ★"): see everything in one place, READ ONLY.
 *
 *   GET /admin/system?tab=switches|health|jobs|monday|prices|people|reminders|links   (no tab = switches)
 *
 * NAMED admins only (signed in with Monday AND on ADMIN_EMAILS — the shared team key alone is refused, as a header or
 * as ?key=); the gate is the app's own (server.js namedAdminCheck). Never cached. Switch SYSTEM_PAGE (off | on, default
 * off): off — the router is never entered, so every method gets the ordinary "not found", as if the page did not exist.
 *
 * What it reads: the app's own memory only — the settings it was started with (an allow-list, config/systemSwitches.js,
 * never process.env wholesale), the jobs' last runs (services/jobRuns.js), the Monday call meter, the Square price
 * reading the app already holds (no refresh is started), and the people lists. NO Monday read, NO Square call, NO file
 * read — except the Reminder texts tab, which asks services/docReminderTemplates for the texts through its own
 * 30-minute copy (at most one Monday read every 30 minutes, none while the copy is fresh), and only when that tab is
 * opened. Nothing on the page changes anything: no form, no button, no script.
 *
 * Never shown: a key, token or secret, a board / column / user / team-member / location / variation id, the Case
 * Access Token, OneDrive Folder Id or Client Account Id — the switch list shows only allow-listed names, and a value
 * that does not look like a plain short word or number is shown as "set (not shown)".
 */

const WHAT = 'see the System page';
const TABS = Object.freeze([
  ['switches', 'Switches'],
  ['health', 'Health'],
  ['jobs', 'Scheduled jobs'],
  ['monday', 'Monday usage'],
  ['prices', 'Prices'],
  ['people', 'Who can do what'],
  ['reminders', 'Reminder texts'],
  ['links', 'Links'],
]);

const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const num = (n) => Number(n || 0).toLocaleString('en-CA');

function on() {
  try { return require('../../config/features').systemPageOn() === true; } catch (_) { return false; }
}

/** A Toronto time for an ISO text or epoch ms ('' = never). */
function when(v) {
  if (v == null || v === '') return '';
  const ms = typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(ms)) return '';
  try { return require('../utils/torontoTime').torontoTime(ms); } catch (_) { return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'; }
}

function ago(ms, now) {
  if (!Number.isFinite(ms)) return '';
  const m = Math.round((now - ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

// ─── What each tab shows (PURE apart from the module reads named) ────────────

/** A switch value as it may be shown: a plain short word / number / date, else "set (not shown)". */
function shownValue(raw) {
  if (raw == null) return { text: 'not set', set: false };
  const v = String(raw).trim();
  if (!v) return { text: 'not set (empty)', set: false };
  if (/^[A-Za-z0-9][A-Za-z0-9 ._:+-]{0,23}$/.test(v) && !/\d{7,}/.test(v)) return { text: v, set: true };
  return { text: 'set (not shown)', set: true };
}

/** A list setting: how many entries, never the entries themselves (the people lists are on their own tab). */
function listValue(raw) {
  if (raw == null) return { text: 'not set', set: false };
  const n = String(raw).split(/[,;]/).map((x) => x.trim()).filter(Boolean).length;
  if (!n) return { text: 'not set (empty)', set: false };
  return { text: `${n} ${n === 1 ? 'entry' : 'entries'}`, set: true, list: true };
}

function switchesData(env) {
  const reg = require('../../config/systemSwitches');
  const rows = reg.SHOWN.map((r) => ({ ...r, value: r.kind === 'list' ? listValue(env[r.name]) : shownValue(env[r.name]) }));
  const areas = [];
  for (const r of rows) if (!areas.includes(r.area)) areas.push(r.area);
  return { areas: areas.map((a) => ({ area: a, rows: rows.filter((r) => r.area === a) })), hiddenCount: reg.HIDDEN.length };
}

function jobsData() {
  const { JOBS } = require('../../config/systemJobs');
  const seen = new Map(require('../services/jobRuns').snapshot().map((r) => [r.key, r]));
  const rows = JOBS.map((j) => ({ ...j, run: seen.get(j.key) || null }));
  const extra = [...seen.values()].filter((r) => !JOBS.some((j) => j.key === r.key)).map((r) => ({ key: r.key, name: r.key, when: '', sw: '', run: r }));
  return rows.concat(extra);
}

function mondayData(env) {
  const meter = require('../services/mondayCallMeter');
  const mode = meter.mode();
  const out = { mode, today: null, countingSince: null, bulkStopAt: shownValue(env.LEADS_BULK_STOP_AT_TOTAL), bulkDaily: shownValue(env.LEADS_BULK_DAILY_CALLS) };
  if (mode !== 'count') return out;
  const snap = meter.snapshot();
  const day = String(snap.now || '').slice(0, 10);
  const d = (snap.days || []).find((x) => x.day === day) || null;
  out.countingSince = snap.countingSince;
  out.today = d ? { day, total: d.total, limited: (d['daily-limit'] || 0) + (d['rate-limited'] || 0), gapMinutes: d.gapMinutes, top: d.labels.slice(0, 8).map((l) => ({ label: l.label, total: l.total })) } : { day, total: 0, limited: 0, gapMinutes: 0, top: [] };
  return out;
}

function pricesData() {
  const st = require('../services/consultPriceService').status();
  return {
    enabled: st.enabled, switchText: st.switch, environment: st.environment,
    lastOkAt: st.lastOkAt, lastError: st.lastError ? String(st.lastError).slice(0, 140) : '', lastErrorAt: st.lastErrorAt,
    options: st.options.map((o) => ({ consultant: o.consultant, durationMin: o.durationMin, inUseCents: o.inUseCents, codeCents: o.codeCents, source: o.source, readAt: o.readAt, rejected: o.rejected })),
  };
}

/**
 * The Health tab (step 2): the outside services' last ok / last fail, from memory only — services/serviceHealth.js plus
 * the states the app already holds (Square prices, the info@ reader's last run, the Otter reader, the meter). It never
 * calls a service, never reads Monday or a file, and never shows error text: fixed words and status numbers only.
 */
function healthData(env) {
  const ask = (fn) => { try { return fn(); } catch (_) { return null; } };
  const sh = require('../services/serviceHealth');
  const cards = sh.snapshot();
  const prices = ask(() => {
    const st = require('../services/consultPriceService').status();
    const fromSquare = st.options.filter((o) => o.source === 'square').length;
    return { enabled: st.enabled, lastOkAt: st.lastOkAt, lastErrorAt: st.lastErrorAt, fromSquare, total: st.options.length };
  });
  const info = ask(() => {
    const r = require('../services/emailLeadsService').lastRun();
    const c = r.counts || null;
    return { enabled: r.enabled, running: r.running, at: r.at, ok: r.ok, lastOkAt: r.lastOkAt,
      counts: c ? { lead: Number(c.lead) || 0, notes: (Number(c['lead-note']) || 0) + (Number(c['case-note']) || 0), failed: Number(c.failed) || 0 } : null };
  });
  const otter = ask(() => {
    const st = require('../services/otterReaderService').status();
    const l = st.lastRun || {};
    return { mode: String(st.mode || ''), running: !!st.running, at: l.at || null, ok: l.ok == null ? null : !!l.ok };
  });
  const meter = ask(() => {
    const m = require('../services/mondayCallMeter').mode();
    if (m !== 'count') return { counting: false, today: null };
    const d = mondayData(env);
    return { counting: true, today: d.today ? d.today.total : 0 };
  });
  return { startedAt: sh.startedAt(), cards, prices, info, otter, meter };
}

function listOf(raw) {
  return String(raw == null ? '' : raw).split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
}

function peopleData(env) {
  const tryList = (fn) => { try { return fn(); } catch (_) { return []; } };
  const consultants = tryList(() => Object.values(require('../../config/consultantRouting').CONSULTANTS).map((c) => c.name).filter(Boolean));
  return [
    { what: 'Named admins — careful delete, undo or correct a payment, this page', who: listOf(env.ADMIN_EMAILS), setting: 'ADMIN_EMAILS', empty: 'Nobody' },
    { what: 'Delete leads only (no case)', who: tryList(() => require('../../config/leadDelete').allowedEmails()), setting: 'LEAD_DELETE_EMAILS', empty: 'Nobody' },
    { what: 'Attach files to a new client', who: tryList(() => require('../../config/staffAttachments').allowedEmails()), setting: 'STAFF_ATTACHMENT_EMAILS', empty: 'Nobody' },
    { what: 'See the per-consultant report table (as well as named admins)', who: tryList(() => require('../../config/reportViewers').viewerEmails(env)), setting: 'REPORT_VIEWERS', empty: 'Only the named admins' },
    { what: 'See the new Leads look while it is in preview', who: tryList(() => require('../services/leadsNewLook').viewerEmails()), setting: 'LEADS_NEW_LOOK_VIEWERS', empty: 'Nobody' },
    { what: 'Consultants', who: consultants, setting: 'the app (consultant routing)', empty: 'None' },
    { what: 'Staff names in the pickers ("Added by", lead owner)', who: tryList(() => require('../../config/portalStaff').staffRoster()), setting: 'PORTAL_STAFF (plus the consultants)', empty: 'None' },
  ];
}

async function remindersData() {
  const t = require('../services/docReminderTemplates');
  let templates = {};
  let problem = '';
  try { templates = await t.loadTemplates(); } catch (_) { problem = 'The reminder texts could not be read just now.'; }
  try { if (!problem) problem = (t.boardProblems() || []).join(' '); } catch (_) { /* none */ }
  problem = require('../services/jobRuns').cleanError(problem);   // a board id, address or token in the text is masked
  const rows = (t.ROW_NAMES || []).map((n) => templates[n]).filter(Boolean).map((x) => ({ name: x.name, subject: x.subject, body: x.body, source: x.source }));
  const ask = (fn) => { try { return fn(); } catch (_) { return null; } };
  const feat = require('../../config/features');
  return {
    rows, problem,
    docAuto: ask(() => require('../services/docReminderService').isAutoEnabled() === true),
    docHour: ask(() => require('../services/docReminderService').autoHour()),
    booking: ask(() => require('../services/bookingRemindersService').enabled() === true),
    booking3: ask(() => feat.bookingReminder3On() === true),
    booking3From: ask(() => feat.bookingReminder3From()) || '',
  };
}

// ─── The page (built on the server — it carries no script) ───────────────────

const CSS = `
:root{--ink:#1d2939;--muted:#5b6b82;--line:#dfe4ec;--bg:#f6f7fa;--card:#fff;--accent:#1f4e8c;--ok:#146c43;--warn:#9a5b00;--bad:#b42318}
*{box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;margin:0;color:var(--ink);background:var(--bg);font-size:14px;line-height:1.45}
header{background:var(--card);border-bottom:1px solid var(--line);padding:16px 24px}
h1{font-size:20px;margin:0}header p{margin:4px 0 0;color:var(--muted)}
nav{display:flex;flex-wrap:wrap;gap:4px;padding:0 24px;background:var(--card);border-bottom:1px solid var(--line)}
nav a{padding:10px 12px;color:var(--muted);text-decoration:none;border-bottom:2px solid transparent;font-weight:500}
nav a:hover{color:var(--ink)}nav a[aria-current="page"]{color:var(--accent);border-bottom-color:var(--accent)}
nav a:focus-visible,main a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
main{padding:16px 24px 40px;max-width:1400px}
h2{font-size:15px;margin:22px 0 8px}p.k{color:var(--muted);margin:4px 0 12px;max-width:80ch}
.wrap{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:6px}
table{border-collapse:collapse;width:100%;min-width:860px}
td.w{min-width:240px}td.t{white-space:nowrap}th,td{border-bottom:1px solid var(--line);padding:7px 10px;text-align:left;vertical-align:top}
th{background:#eef1f6;font-weight:600;font-size:13px}tr:last-child td{border-bottom:0}
td.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}code{font-size:12px;background:#eef1f6;padding:1px 4px;border-radius:3px}
.pill{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;font-weight:600;white-space:nowrap}
.p-on{background:#e3f4ea;color:var(--ok)}.p-off{background:#eef1f6;color:var(--muted)}.p-bad{background:#fdecea;color:var(--bad)}.p-warn{background:#fdf3e1;color:var(--warn)}
.muted{color:var(--muted)}pre{white-space:pre-wrap;font-family:inherit;margin:6px 0 0;max-width:90ch}
ul.plain{margin:0;padding-left:18px}
`;

function pill(text, kind) { return `<span class="pill p-${kind}">${esc(text)}</span>`; }

function valuePill(v) {
  if (!v.set) return pill(v.text, 'off');
  if (v.list) return `<span class="muted">${esc(v.text)}</span>`;
  const w = v.text.toLowerCase();
  if (/^(off|0|false|no|disabled?)$/.test(w)) return pill(v.text, 'off');
  if (/^(on|1|true|yes|count|record)$/.test(w)) return pill(v.text, 'on');
  if (/^(preview|report|panel)$/.test(w)) return pill(v.text, 'warn');
  return `<code>${esc(v.text)}</code>`;
}

function switchesHtml(d) {
  const block = (a) => `<h2>${esc(a.area)}</h2><div class="wrap"><table><tr><th>Setting</th><th>Now</th><th>What it does</th><th>When not set</th></tr>${a.rows.map((r) =>
    `<tr><td><code>${esc(r.name)}</code></td><td class="t">${valuePill(r.value)}</td><td class="w">${esc(r.meaning)}</td><td class="muted">${esc(r.whenUnset)}</td></tr>`).join('')}</table></div>`;
  return `<p class="k">The settings the app was started with. They are changed in Render (by Faran) and take effect after the save there. Read only — nothing here changes anything. ${num(d.hiddenCount)} other settings hold keys, ids or addresses and are never shown.</p>${d.areas.map(block).join('')}`;
}

function jobsHtml(rows, startedAt, now) {
  const res = (r) => {
    if (!r) return pill('not run since the app started', 'off');
    if (r.running) return pill('running now', 'warn');
    return r.result === 'failed' ? pill('failed', 'bad') : pill('finished', 'on');
  };
  const body = rows.map((j) => {
    const r = j.run;
    const last = r && r.lastStart ? `${esc(when(r.lastStart))} <span class="muted">(${esc(ago(Date.parse(r.lastStart), now))})</span>` : '';
    const took = r && r.lastMs != null ? `${(r.lastMs / 1000).toFixed(r.lastMs < 10000 ? 1 : 0)} s` : '';
    const err = r && r.error ? `<div class="muted">${esc(r.error)}</div>` : '';
    return `<tr><td class="w">${esc(j.name)}</td><td>${esc(j.when)}</td><td>${j.sw ? `<code>${esc(j.sw)}</code>` : '<span class="muted">always</span>'}</td><td class="t">${last}</td><td class="n">${r ? num(r.runs) : ''}</td><td class="n">${took}</td><td>${res(r)}${err}</td></tr>`;
  }).join('');
  return `<p class="k">Every job the app runs on a timer. The record is kept in memory only, so it starts empty when the app restarts (last start: ${esc(when(startedAt))}). "Finished" means the job ended; most jobs note their own problems in the app's log rather than failing. A switched-off job still starts on time and stops at once.</p>
<div class="wrap"><table><tr><th>Job</th><th>How often</th><th>Switch</th><th>Last started</th><th>Runs</th><th>Took</th><th>Last result</th></tr>${body}</table></div>`;
}

function mondayHtml(d) {
  const lines = `<p class="k">Bulk changes on the Leads page stop when the app's Monday calls for the day reach <b>${esc(d.bulkStopAt.set ? d.bulkStopAt.text : 'not set — bulk changes are refused')}</b>; bulk changes may use at most <b>${esc(d.bulkDaily.set ? d.bulkDaily.text : '500 (not set)')}</b> calls a day.</p>`;
  if (d.mode !== 'count') return `<p class="k">The Monday call meter is off (<code>MONDAY_CALL_METER</code>), so there are no counts to show.</p>${lines}`;
  const t = d.today;
  const top = t.top.length ? `<div class="wrap"><table><tr><th>Biggest causes today</th><th>Calls</th></tr>${t.top.map((l) => `<tr><td>${esc(l.label)}</td><td class="n">${num(l.total)}</td></tr>`).join('')}</table></div>` : '<p class="k">Nothing counted yet today.</p>';
  return `<p class="k">Calls the app sent to Monday today (${esc(t.day)}, Monday's day runs 00:00–24:00 UTC). Monday's own count stays the reference.</p>
<div class="wrap"><table><tr><th>Today so far</th><th>Refused by Monday (limit)</th><th>Not counted</th><th>Counting since</th></tr>
<tr><td class="n"><b>${num(t.total)}</b></td><td class="n">${t.limited ? pill(num(t.limited), 'bad') : '0'}</td><td class="n">${t.gapMinutes ? `${num(t.gapMinutes)} min` : '—'}</td><td>${esc(when(d.countingSince))}</td></tr></table></div>
${lines}<h2>Where today's calls came from</h2>${top}<p class="k"><a href="/admin/monday-calls">All days, every cause →</a></p>`;
}

function pricesHtml(d) {
  const money = (c) => (c == null ? '' : `$${(Number(c) / 100).toFixed(2)}`);
  const head = d.enabled
    ? `<p class="k">The prices in use, from the last reading of Square the app already holds — opening this page does not ask Square. Prices are changed in Square. Last good reading: ${esc(when(d.lastOkAt) || 'none yet')}${d.lastError ? ` · last problem ${esc(when(d.lastErrorAt))}: ${esc(d.lastError)}` : ''}.</p>`
    : `<p class="k">Prices from Square are off (${esc(d.switchText)}): the app's own prices are used.</p>`;
  const rows = d.options.map((o) => `<tr><td>${esc(o.consultant)}</td><td class="n">${esc(o.durationMin)} min</td><td class="n"><b>${money(o.inUseCents)}</b></td><td>${o.source === 'square' ? pill('Square', 'on') : pill("app's own", 'off')}${o.rejected ? ` <span class="muted">Square's price not used: ${esc(o.rejected)}</span>` : ''}</td><td class="n muted">${money(o.codeCents)}</td><td>${esc(when(o.readAt))}</td></tr>`).join('');
  return `${head}<p class="k">How Square itself is doing (prices, payments, bookings) is on the <a href="/admin/system?tab=health">Health tab →</a></p><div class="wrap"><table><tr><th>Consultant</th><th>Length</th><th>Price in use (before HST)</th><th>From</th><th>App's own price</th><th>Read</th></tr>${rows}</table></div>`;
}

const HEALTH_PILL = { green: ['worked', 'on'], amber: ['failed, worked since', 'warn'], red: ['last call failed', 'bad'], grey: ['not used since the app last started', 'off'] };

function healthHtml(d, now) {
  const t = (v) => (v ? `${esc(when(v))} <span class="muted">(${esc(ago(Date.parse(v), now))})</span>` : '<span class="muted">—</span>');
  const extra = {
    monday: () => (d.meter && d.meter.counting ? `Monday calls counted today: <b>${num(d.meter.today)}</b>` : ''),
    square: () => {
      const p = d.prices;
      if (!p) return '';
      if (!p.enabled) return "Prices: Square prices are off, the app's own prices are used.";
      return `Prices: ${num(p.fromSquare)} of ${num(p.total)} from Square · last good reading ${t(p.lastOkAt)}${p.lastErrorAt ? ` · last problem ${t(p.lastErrorAt)}` : ''} · <a href="/admin/system?tab=prices">price list →</a>`;
    },
    infomail: () => {
      const i = d.info;
      if (!i) return '';
      if (!i.enabled) return `Last run: ${pill('switched off', 'off')}`;
      if (!i.at) return 'Last run: <span class="muted">not run since the app last started</span>';
      const c = i.counts ? ` · ${num(i.counts.lead)} new lead(s), ${num(i.counts.notes)} note(s), ${num(i.counts.failed)} given up` : '';
      return `Last run ${t(i.at)}: ${i.ok === false ? pill('did not work', 'bad') : pill('worked', 'on')}${c}${i.running ? ' · running now' : ''} · last run that worked ${t(i.lastOkAt)}`;
    },
    otter: () => {
      const o = d.otter;
      if (!o) return '';
      const m = o.mode === 'on' ? pill('on', 'on') : o.mode === 'report' ? pill('preview only', 'warn') : pill('switched off', 'off');
      const last = o.at ? ` · last run ${t(o.at)}: ${o.ok === false ? pill('did not work', 'bad') : pill('worked', 'on')}` : ' · not run since the app last started';
      return `Reader: ${m}${last}${o.running ? ' · running now' : ''}`;
    },
  };
  const card = (c) => {
    const rows = c.parts.map((p) => {
      const [label, kind] = HEALTH_PILL[p.colour] || HEALTH_PILL.grey;
      const why = p.lastWords ? `${esc(p.lastWords)}${p.lastStatus ? ` <span class="muted">(status ${esc(p.lastStatus)})</span>` : ''}` : '';
      const state = p.stateWords ? ` ${pill(p.stateWords, 'warn')} <span class="muted">since ${esc(when(p.stateAt))}</span>` : '';
      const limit = p.limitAt ? `<div class="muted">Today's calls used up at ${esc(when(p.limitAt))}</div>` : '';
      return `<tr><td>${esc(p.title)}</td><td>${pill(label, kind)}${state}</td><td class="t">${t(p.lastOkAt)}</td><td class="t">${t(p.lastFailAt)}</td><td>${why}${limit}</td><td class="n">${num(p.okCount)}</td><td class="n">${num(p.failCount)}</td></tr>`;
    }).join('');
    const x = extra[c.service] ? extra[c.service]() : '';
    const [cl, ck] = HEALTH_PILL[c.colour] || HEALTH_PILL.grey;
    return `<h2>${esc(c.title)} ${pill(cl, ck)}</h2>${x ? `<p class="k">${x}</p>` : ''}<div class="wrap"><table><tr><th>Part</th><th>Now</th><th>Last worked</th><th>Last failed</th><th>Last result</th><th>Worked</th><th>Failed</th></tr>${rows}</table></div>`;
  };
  return `<p class="k">Each outside service the app uses: when it last worked and when it last failed, with the reason in plain words. Counts are since the app last started (${esc(when(d.startedAt))}); the record is kept in memory only. Opening this page asks no service anything. Green: the last call worked. Amber: a call failed, but it has worked since. Red: the last call failed. Grey: not used since the app last started, or off.</p>${d.cards.map(card).join('')}`;
}

function peopleHtml(rows) {
  return `<p class="k">Who the app lets do what. These lists are set in Render (by Faran). Sign-in is always with Monday — the shared team key alone never counts for these.</p>
<div class="wrap"><table><tr><th>What</th><th>Who</th><th>Set by</th></tr>${rows.map((r) =>
    `<tr><td>${esc(r.what)}</td><td>${r.who.length ? `<ul class="plain">${r.who.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : `<span class="muted">${esc(r.empty)}</span>`}</td><td><code>${esc(r.setting)}</code></td></tr>`).join('')}</table></div>`;
}

function remindersHtml(d) {
  const st = (v) => (v === true ? pill('on', 'on') : v === false ? pill('off', 'off') : pill('unknown', 'warn'));
  const intro = `<p class="k">The missing-documents reminder emails. The texts are edited on the Monday board "Reminder Templates"; the app reads it at most every 30 minutes.</p>
<div class="wrap"><table><tr><th>Reminder</th><th>Now</th><th>When</th></tr>
<tr><td>Missing-documents reminders, sent automatically</td><td>${st(d.docAuto)}</td><td>${d.docHour == null ? '' : `Daily at ${esc(d.docHour)}:00 Toronto`}</td></tr>
<tr><td>Booking-invite reminders (48 hours and 5 days)</td><td>${st(d.booking)}</td><td>Checked hourly</td></tr>
<tr><td>Third booking reminder (7 days)</td><td>${st(d.booking3)}</td><td>${d.booking3From ? `For invites from ${esc(d.booking3From)}` : ''}</td></tr>
</table></div>`;
  const prob = d.problem ? `<p class="k">${pill('note', 'warn')} ${esc(d.problem)}</p>` : '';
  const rows = d.rows.map((r) => `<h2>${esc(r.name)} <span class="muted" style="font-weight:400">— ${r.source === 'board' ? 'from the Monday board' : "the app's built-in text"}</span></h2><div class="wrap" style="padding:10px 12px"><b>Subject:</b> ${esc(r.subject)}<pre>${esc(r.body)}</pre></div>`).join('');
  return intro + prob + (rows || '<p class="k">No texts.</p>');
}

function linksHtml(meterOn) {
  const items = [
    ['/admin/engines', 'Engine Controls', 'run the engines by hand, the activity log, utilities'],
    meterOn ? ['/admin/monday-calls', 'Monday calls', 'every day, every cause'] : null,
    ['/admin/report-email/status', 'Weekly report email — status', ''],
    ['/admin/guide', 'Staff guide', 'how the app works, step by step'],
  ].filter(Boolean);
  return `<div class="wrap"><table>${items.map(([h, t, s]) => `<tr><td><a href="${esc(h)}">${esc(t)}</a></td><td class="muted">${esc(s)}</td></tr>`).join('')}</table></div>`;
}

function pageHtml({ tab, body, version, startedAt }) {
  const nav = TABS.map(([k, label]) => `<a href="/admin/system?tab=${k}"${k === tab ? ' aria-current="page"' : ''}>${esc(label)}</a>`).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>System — TDOT</title><style>${CSS}</style></head><body>
<header><h1>System</h1><p>Read only · app version <code>${esc(version)}</code> · running since ${esc(when(startedAt))} · <a href="/admin/leads">Back to Leads</a></p></header>
<nav aria-label="System sections">${nav}</nav><main>${body}</main></body></html>`;
}

function deniedPage(message, loginUrl) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>System — TDOT</title></head><body style="font-family:sans-serif;margin:24px">
<p>${esc(message)}</p>${loginUrl ? `<p><a href="${esc(loginUrl)}">Sign in with Monday</a></p>` : ''}</body></html>`;
}

async function page(req, res, next, deps) {
  if (!on()) return next();
  res.set('Cache-Control', 'private, no-store');
  const r = deps.namedAdminCheck(req, WHAT);
  if (!r.ok) return res.status(r.status).type('html').send(deniedPage(r.error, r.loginUrl ? `${r.loginUrl}?returnTo=${encodeURIComponent('/admin/system')}` : ''));
  const env = (deps && deps.env) || process.env;
  const now = Date.now();
  const startedAt = now - Math.round(process.uptime() * 1000);
  const tab = TABS.some(([k]) => k === req.query.tab) ? req.query.tab : 'switches';
  let body;
  try {
    if (tab === 'switches') body = switchesHtml(switchesData(env));
    else if (tab === 'health') body = healthHtml(healthData(env), now);
    else if (tab === 'jobs') body = jobsHtml(jobsData(), startedAt, now);
    else if (tab === 'monday') body = mondayHtml(mondayData(env));
    else if (tab === 'prices') body = pricesHtml(pricesData());
    else if (tab === 'people') body = peopleHtml(peopleData(env));
    else if (tab === 'reminders') body = remindersHtml(await remindersData());
    else body = linksHtml(require('../services/mondayCallMeter').mode() === 'count');
  } catch (_) {
    body = '<p class="k">This section could not be shown just now. Nothing was changed.</p>';
  }
  const version = shownValue(String(env.RENDER_GIT_COMMIT || '').slice(0, 7)).text;
  res.type('html').send(pageHtml({ tab, body, version, startedAt }));
}

/**
 * The address, for server.js: app.use('/admin/system', router(deps)). With the switch off the router is never entered —
 * every method, OPTIONS included, gets the ordinary "not found", as if it did not exist.
 */
function router(deps) {
  const r = require('express').Router();
  r.get('/', (req, res, next) => { page(req, res, next, deps).catch(next); });
  return function systemPageGate(req, res, next) { return on() ? r(req, res, next) : next(); };
}

module.exports = { router, page, shownValue, listValue, switchesData, jobsData, mondayData, pricesData, peopleData, remindersData, healthData, healthHtml, TABS };
