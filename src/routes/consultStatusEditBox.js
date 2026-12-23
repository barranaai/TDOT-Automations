'use strict';

// "✎ Edit" on the consultation record's Case status card (switch CONSULT_STATUS_EDIT, 2026-12-23).
// The functions below are emitted into the record page as they are written (Function.prototype.toString), so they
// follow the inline-script rules: single quotes and concatenation only — no backtick, no dollar-brace, no backslash.
// They use the page's own helpers: payOverlay / payTitle / payEsc / tdotPayViewer / payTypedName / paySaveName
// (the shared payment box, adminShared), doAction / setMsg (the record page). The look is the Consultation fee box.
// Switched off, buildDetailHTML emits none of this (not the button, not the box).

/* eslint-disable no-undef, no-var */

const CONSULT_STATUS_EDIT_BUTTON = '<button class="btn" id="btn-cs-edit" type="button" style="margin-left:auto;display:none" title="Correct the Booking status or the consultation date">✎ Edit</button>';

function csEditFill(d) {
  var btn = document.getElementById('btn-cs-edit');
  if (!btn) return;
  var se = d && d.statusEdit;
  btn.style.display = (se && se.on) ? '' : 'none';
}

function csSlotDay(d) { return String((d && d.bookedSlot) || '').split(' ')[0]; }

function openConsultStatusEdit(d) {
  var se = (d && d.statusEdit) || {};
  var labels = Array.isArray(se.labels) ? se.labels : null;
  if (!labels) { setMsg('The booking status choices could not be read from Monday just now, so the case status cannot be edited. Try again in a few minutes.', 'err'); return; }
  tdotPayViewer(function (v) {
    var dlg = payOverlay();
    var curStatus = String(d.bookingStatus || '') || 'Not Yet';
    var inList = labels.indexOf(curStatus) !== -1;
    var curHeld = String(d.consultationHeld || '');
    var slot = String(d.bookedSlot || '');
    var opts = (inList ? '' : '<option value="" selected>Keep as it is (' + payEsc(curStatus) + ')</option>') +
      labels.map(function (l) { return '<option value="' + payEsc(l) + '"' + (inList && l === curStatus ? ' selected' : '') + '>' + payEsc(l) + '</option>'; }).join('');
    var h = payTitle('Edit case status', false) +
      '<div class="paym-client">For <b>' + payEsc(d.name || 'this client') + '</b>' + (slot ? ' · booked time ' + payEsc(slot) : '') + '</div>' +
      '<div class="paym-warn">This does not move or cancel the booking in Square — change it there too.</div>' +
      '<label for="cs-status">Booking status</label>' +
      '<select id="cs-status" style="width:100%;padding:8px 10px;border:1px solid #e2e8f0;border-radius:8px;font-size:13px;font-family:inherit;box-sizing:border-box">' + opts + '</select>' +
      '<label for="cs-held">Consultation held <span class="paym-muted">(the consultation date)</span></label>' +
      '<input id="cs-held" type="date" value="' + payEsc(curHeld) + '">' +
      '<div class="paym-warn" id="cs-slot-warn" style="display:none">The Consultations list, reminders and calendar still use the booked time — move the booked time as well if the consultation moved.</div>' +
      (v.signedIn
        ? '<div class="paym-muted" style="margin-top:10px">Recorded as <b>' + payEsc(v.name) + '</b> (signed in with Monday).</div>'
        : '<label for="cs-by">Your name</label><input id="cs-by" type="text" maxlength="60" value="' + payEsc(payTypedName()) + '">') +
      '<div class="paym-err" role="alert"></div>' +
      '<div class="paym-actions"><button type="button" class="paym-btn" data-x>Cancel</button>' +
      '<button type="button" class="paym-btn primary" data-go>Save change</button></div>';
    dlg.box.innerHTML = h;
    dlg.box.querySelector('[data-x]').onclick = dlg.close;
    var stEl = dlg.box.querySelector('#cs-status'), heldEl = dlg.box.querySelector('#cs-held'), warnEl = dlg.box.querySelector('#cs-slot-warn');
    var initStatus = stEl ? stEl.value : '';
    function syncWarn() {
      if (!warnEl || !heldEl) return;
      var day = csSlotDay(d);
      warnEl.style.display = (day && heldEl.value && heldEl.value !== curHeld && heldEl.value !== day) ? '' : 'none';
    }
    if (heldEl) { heldEl.oninput = syncWarn; heldEl.onchange = syncWarn; syncWarn(); }
    dlg.box.querySelector('[data-go]').onclick = function () {
      var err = dlg.box.querySelector('.paym-err');
      var byEl = dlg.box.querySelector('#cs-by'); var by = byEl ? byEl.value.trim() : (v.name || '');
      if (!by) { err.textContent = 'Enter your name — it is recorded with the change.'; if (byEl) byEl.focus(); return; }
      var payload = {};
      if (stEl && stEl.value && stEl.value !== initStatus) payload.bookingStatus = stEl.value;
      if (heldEl && heldEl.validity && heldEl.validity.badInput) { err.textContent = 'Finish typing the consultation date.'; heldEl.focus(); return; }
      var held = heldEl ? String(heldEl.value || '') : curHeld;
      if (held !== curHeld) {
        if (!held) { err.textContent = 'The consultation date can be changed but not cleared.'; heldEl.focus(); return; }
        payload.consultationHeld = held;
      }
      if (!payload.bookingStatus && !payload.consultationHeld) { err.textContent = 'No change.'; return; }
      if (byEl) paySaveName(by);
      dlg.close();
      doAction('editConsultStatus', JSON.stringify(payload), null, by);
    };
    setTimeout(function () { var f = stEl || dlg.box.querySelector('[data-go]'); if (f) f.focus(); }, 30);
  });
}

const CONSULT_STATUS_EDIT_JS = [csEditFill, csSlotDay, openConsultStatusEdit].map((f) => f.toString()).join('\n');

module.exports = { CONSULT_STATUS_EDIT_BUTTON, CONSULT_STATUS_EDIT_JS };
