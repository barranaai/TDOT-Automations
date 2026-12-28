'use strict';

/**
 * Form fields stay FLAT: a text field whose NAME has a "[" or a "]" in it never reaches the upload reader's
 * field handling. It counts as not sent — no answer of its own, no log line. Files are untouched, and a
 * plain name sent twice is still a list of both values, exactly as before.
 *
 * WHAT THIS STOPS. The upload reader (multer) hands every text field to a small library (append-field)
 * that NESTS bracketed names: "a[5]" makes a list with a value at place 5, "a[b]" makes an object. So one
 * small form could do this, on any upload address, the public intake form included (2026-12-28):
 *   - "a[4294967294]" makes a list four thousand million places long with one value in it. Whatever walks
 *     that list next does not come back for a minute or more, and for that long the app answers NOBODY
 *     (one process serves everyone). The intake route walked it.
 *   - then "a[b]" makes the library itself walk that list, inside the reader, before any of our code runs —
 *     so no check in a route can catch it. The same after a plain name sent twice.
 *   - "a[1000000]" made the intake form's stored copy 12 MB (an ordinary one is about 1 KB).
 * No page of ours sends a bracketed name: the intake form's fields are plain names, and the upload pages
 * send one file and nothing else.
 *
 * A dropped field is still COUNTED by the reader (fields, parts), so it cannot be used to slip past a limit.
 *
 * HOW, AND WHAT IT LEANS ON. multer has no setting for this, and its reader is made inside the call, so
 * there is one place to stand: multer hands the request to its reader with req.pipe(reader), after it has
 * attached its own listeners. For the length of that ONE call, this wrapper answers req.pipe itself: it
 * takes the reader it is handed, makes the reader skip "field" events with a bracketed name, and then
 * pipes as usual. req.pipe is put back at once (also when multer never pipes: a request that is not a
 * form, or one it refuses).
 * It leans on two things of the libraries, and on nothing else:
 *   1. multer calls req.pipe(<its reader>) during the middleware call itself (make-middleware.js, last line);
 *   2. the reader (busboy) announces a text field with reader.emit('field', <name>, ...).
 * If a later version of either changes that, nothing here throws and uploads work as before — but bracketed
 * names would get through again. test/intakeFormFreeze.test.js runs this against the REAL multer and fails
 * loudly if that ever happens.
 *
 * NEVER THROWS where a throw cannot be caught: the only code that runs inside the reader's own events is
 * the name test below (two indexOf calls on a string). A throw there would stop the whole app
 * (src/server.js exits on an uncaught exception).
 */

const hasBracket = (name) => typeof name === 'string' && (name.indexOf('[') !== -1 || name.indexOf(']') !== -1);

/** Makes this reader skip text fields with a bracketed name. Everything else it announces is passed on untouched. */
function dropBracketedFields(reader) {
  try {
    if (!reader || typeof reader.emit !== 'function') return;
    const emit = reader.emit;
    reader.emit = function flatFieldsEmit(event, name) {
      if (event === 'field' && hasBracket(name)) return false;   // as if no listener had been there
      return emit.apply(this, arguments);
    };
  } catch (_) { /* never in the way of an upload */ }
}

/**
 * Wraps a multer middleware (upload.single('file'), upload.fields([...]), ...). Same call, same answers,
 * same req.body and req.file(s) — minus the text fields with a bracketed name.
 */
function flatFormFields(upload) {
  return function flatFormFieldsUpload(req, res, next) {
    const pipe = req.pipe;
    const hadOwn = Object.prototype.hasOwnProperty.call(req, 'pipe');
    let armed = true;
    const disarm = () => {
      if (!armed) return;
      armed = false;
      if (hadOwn) req.pipe = pipe; else delete req.pipe;
    };
    req.pipe = function flatFieldsPipe(reader) {
      disarm();
      dropBracketedFields(reader);
      return pipe.apply(this, arguments);
    };
    try {
      // multer calls next() itself, at once, for a request that is not a form: req.pipe is back before that.
      return upload(req, res, function flatFieldsNext() { disarm(); return next.apply(this, arguments); });
    } finally {
      disarm();
    }
  };
}

module.exports = { flatFormFields, hasBracket };
