'use strict';

/**
 * The category words, in both spellings (decisions 12, 13; step 0c).
 *   TODAY  today's words, READ from leadPlanRules (never copied)
 *   DEMO   the demo's words — the new Leads page always uses these (decision 12)
 *   ORDER  the tab order of decision 9 (leadPlanRules.HOME_ORDER is not changed)
 *   spelling()  'demo' only when LEADS_NEW_LOOK is on AND ready (two spellings during preview, owner 12-19); else 'today'
 */

const rules = require('../src/services/leadPlanRules');

const ORDER = Object.freeze(['none', 'urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'getting-info']);

const TODAY = Object.freeze(ORDER.reduce((o, id) => { o[id] = rules.HOME_WORDS[id]; return o; }, {}));

const DEMO = Object.freeze({
  none: 'New & unreviewed',
  'urgent-ready': 'Urgent and Ready',
  'urgent-unclear': 'Urgent and Unclear',
  'standard-ready': 'Standard and Ready',
  future: 'Future Potential',
  'no-fit': 'No Current Service Fit',
  'getting-info': 'Getting information',
});

function spelling() {
  const g = require('../src/services/leadsNewLook');
  return g.mode() === 'on' && g.ready() ? 'demo' : 'today';
}

function words(which) { return (which || spelling()) === 'demo' ? DEMO : TODAY; }

module.exports = { ORDER, TODAY, DEMO, spelling, words };
