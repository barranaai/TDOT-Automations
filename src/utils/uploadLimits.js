'use strict';

/**
 * One place for the client document-upload limits, so the two upload routes
 * (the client portal and the documents page) and their page scripts can never
 * disagree about what is allowed.
 *
 * 50 MB (owner decision 2026-09-29): long scanned PDFs run 20–40 MB. Uploads
 * are buffered in memory on their way to OneDrive, so the size limit comes
 * with a budget on the BYTES in flight at once (by declared Content-Length):
 * many small files pass together, very large ones take turns. Past the
 * budget the page is told to retry (it does so by itself) instead of the
 * server running out of memory.
 *
 * The budget is 100 MB — two full-size files, or twenty 5 MB ones. A file
 * costs up to TWICE its size for a moment (multer's memory storage collects
 * the chunks, then joins them into one buffer), so 100 MB in flight can peak
 * near 200 MB on top of the app itself (measured 2026-09-29: two 50 MB files
 * in flight cost 210 MB); that has to fit the smallest Render instance
 * (512 MB). Raise it only together with the instance size.
 */
const MAX_UPLOAD_MB = 50;
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const MAX_IN_FLIGHT_BYTES = 100 * 1024 * 1024;
// A request may take this long to arrive in full (Node's default is 5 minutes —
// too short for 50 MB on a slow phone connection). Applied in server.js.
const UPLOAD_REQUEST_TIMEOUT_MS = 15 * 60 * 1000;

// The pages send the file and nothing else. Without a cap the upload parser keeps
// every text field of the form in memory (any number, 1 MB each), outside the
// budget below: one request of a few hundred of them ran the app out of memory
// (measured 2026-12-28). 20 short fields is far more than any page sends.
const FORM_FIELD_LIMITS = { fields: 20, fieldSize: 64 * 1024 };

const TOO_BIG_MESSAGE = `That file is over ${MAX_UPLOAD_MB} MB. Please split it into smaller files, or scan it at a lower quality, and try again.`;
const BUSY_MESSAGE = 'Several uploads are in progress right now. Please try again in a minute.';
// The file reached OneDrive but the checklist row could not be marked. The
// client must NOT be told to try again: a second upload stores a second copy.
// The service retries the status write by itself (documentFormService).
const SAVED_NOT_MARKED_MESSAGE = 'Your file was saved. Our checklist could not be updated just now — it will be marked as received automatically. Please do not upload it again.';

let _inFlightBytes = 0;

/** The size a request declares; an absent or absurd header counts as a full-size file. */
function declaredBytes(req) {
  const n = parseInt(req && req.headers && req.headers['content-length'], 10);
  if (!Number.isFinite(n) || n <= 0) return MAX_UPLOAD_BYTES;
  return Math.min(n, MAX_UPLOAD_BYTES + 1024 * 1024);   // multer refuses anything larger anyway
}

/** Would uploadSlot tell this request "busy" right now? Takes nothing. */
function busyNow(req) {
  return _inFlightBytes > 0 && _inFlightBytes + declaredBytes(req) > MAX_IN_FLIGHT_BYTES;
}

/**
 * Express middleware: keeps the bytes buffered at once under MAX_IN_FLIGHT_BYTES.
 * Runs BEFORE multer. A lone upload is always admitted, whatever it declares.
 */
function uploadSlot(req, res, next) {
  const size = declaredBytes(req);
  if (busyNow(req)) {
    return res.status(503).json({ success: false, error: BUSY_MESSAGE, retriable: true });
  }
  // The connection can already be gone: it closed while an access check in
  // front of this was still waiting on Monday. Its 'close' has been and will
  // not come again, so a place taken now would be held until the app restarts
  // (two of those and every upload is told "busy" for good). Nobody is left
  // to answer: take nothing and stop here.
  if (res.destroyed || (req && req.socket && req.socket.destroyed)) return;
  _inFlightBytes += size;
  let released = false;
  const socket = req && req.socket && typeof req.socket.once === 'function' ? req.socket : null;
  const release = () => {
    if (released) return;
    released = true;
    _inFlightBytes -= size;
    if (socket) socket.removeListener('close', release);   // the connection may go on to carry more requests
  };
  res.on('finish', release);
  res.on('close', release);   // the client went away mid-upload
  // An upload sent as the second request on a connection has no connection of
  // its own until the first is answered: if it closes before that, neither of
  // the two above ever comes and its place was held until a restart.
  if (socket) socket.once('close', release);
  next();
}

/** Wrap a multer single-file middleware so its errors come back as the JSON the pages expect. */
function friendlyUpload(multerSingle, tag) {
  return (req, res, next) => {
    multerSingle(req, res, (err) => {
      if (!err) return next();
      const tooBig = err.code === 'LIMIT_FILE_SIZE';
      console.warn(`[${tag}] multer error:`, err.code || err.message);
      res.status(tooBig ? 413 : 400).json({
        success: false,
        error: tooBig ? TOO_BIG_MESSAGE : 'There was a problem with that upload — please try again.',
      });
    });
  };
}

module.exports = {
  MAX_UPLOAD_MB, MAX_UPLOAD_BYTES, MAX_IN_FLIGHT_BYTES, UPLOAD_REQUEST_TIMEOUT_MS, TOO_BIG_MESSAGE, BUSY_MESSAGE,
  SAVED_NOT_MARKED_MESSAGE, FORM_FIELD_LIMITS,
  busyNow, uploadSlot, friendlyUpload, declaredBytes,
  _inFlightBytes: () => _inFlightBytes,
};
