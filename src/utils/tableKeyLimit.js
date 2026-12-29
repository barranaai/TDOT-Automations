'use strict';

/**
 * The longest key a dynamic-table cell can have (2026-12-29).
 *
 * The form page saves each cell as "…-tbl-{tableId}-r{N}-{column}"; the longest
 * such key the 23 form pages can make is about 110 characters. The patterns
 * that read the table id back out of a key ("-tbl-", then the shortest id that
 * is followed by "-r{N}-") take time that grows with the SQUARE of the key's
 * length when the key is made of "-tbl-" over and over: 96,000 characters took
 * 1 second, 384,000 took 16 — and a saved key is whatever a request sent. The
 * app answers nobody meanwhile.
 *
 * So a key longer than this is not a table cell's key, and no such pattern is
 * run on it. Every key a form page makes is read exactly as before.
 * Used by: questionnairePdfService (parseTableId), questionnaireCarryOverService
 * (rekeyTableCell), questionnaireCrossFormPrefill (planCrossFormPrefill).
 */
const MAX_TABLE_KEY_CHARS = 1000;

module.exports = { MAX_TABLE_KEY_CHARS };
