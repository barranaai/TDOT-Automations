'use strict';

/**
 * The per-consultant table on Summary → Reporting (round 3 step 6) — its switch and who may see it.
 *
 *   REPORT_CONSULTANTS = off | on     Unset, empty or any other word = off. Off: the route answers
 *                                     as if it did not exist and the Summary page is the page it was.
 *   REPORT_VIEWERS = a comma list of Monday sign-in emails (spaces and capitals do not matter).
 *                                     EMPTY by default = only the named admins (ADMIN_EMAILS).
 *
 * WHO sees the table: a person signed in with Monday whose email is on REPORT_VIEWERS, or a named
 * admin. The shared team key says nothing about who is at the keyboard, so it never counts — and
 * nobody is added to ADMIN_EMAILS for this (that list also allows deleting and undoing).
 *
 * Both settings are read on every call (not at load), so a Render change and the tests take
 * effect without a restart.
 */

/** Is the per-consultant table switched on? Only the word "on". */
function on(env = process.env) {
  return String(env.REPORT_CONSULTANTS == null ? '' : env.REPORT_CONSULTANTS).trim().toLowerCase() === 'on';
}

/** The emails on REPORT_VIEWERS, lower case, blanks dropped. */
function viewerEmails(env = process.env) {
  return String(env.REPORT_VIEWERS == null ? '' : env.REPORT_VIEWERS).split(',')
    .map((e) => String(e || '').trim().toLowerCase()).filter(Boolean);
}

/**
 * May this person see the table? PURE (the settings and the admin rule are handed in).
 * @param {?{name?:string,email?:string}} staff  the Monday sign-in (staffAuth.tryStaffAuth), or null
 * @param {(email:string)=>boolean} isAdminEmail the named-admin rule (caseAccess.isAdminEmail)
 * @returns {{ok:true} | {ok:false, status:number, error:string, loginUrl?:string}}
 */
function viewerCheck(staff, isAdminEmail, env = process.env) {
  const email = typeof (staff && staff.email) === 'string' ? staff.email.trim().toLowerCase() : '';
  if (!email) {
    return { ok: false, status: 401, loginUrl: '/q/auth/monday',
      error: 'Sign in with Monday to see the per-consultant table — the shared team key doesn’t say who you are.' };
  }
  let admin = false;
  try { admin = isAdminEmail(email) === true; } catch (_) { /* not known = not an admin */ }
  if (admin || viewerEmails(env).includes(email)) return { ok: true };
  return { ok: false, status: 403, error: 'The per-consultant table is for its listed viewers only.' };
}

module.exports = { on, viewerEmails, viewerCheck };
