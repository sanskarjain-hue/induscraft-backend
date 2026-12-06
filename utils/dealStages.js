// Deal stages, old and new.
//
// In June 2026 the stages were renamed (Lead -> New Inquiry, Design & Concept -> Warm,
// Quoted -> Negotiation). A one-off migration route was added then, but any deal it missed
// still carries an old name: such a deal was left out of every open-deal figure, didn't show
// in Leads at all, and couldn't be saved (the old name fails validation).
// Rather than rely on that migration, old names are read as their new ones everywhere:
//   - the Deal model renames them when a deal is loaded and before it is saved;
//   - plain (lean) queries ask for the old names too (withLegacy) and rename each row (normalizeStage).
const LEGACY = { "Lead": "New Inquiry", "Design & Concept": "Warm", "Quoted": "Negotiation" };

const normalizeStage = s => LEGACY[s] || s;

/** The stages plus every old name that now means one of them, for a { $in: ... } query. */
function withLegacy(stages) {
  return [...stages, ...Object.keys(LEGACY).filter(old => stages.includes(LEGACY[old]))];
}

/** Renames the stage on plain deal objects in place; returns the list. */
function normalizeDeals(list) {
  for (const d of list) if (d && LEGACY[d.stage]) d.stage = LEGACY[d.stage];
  return list;
}

module.exports = { LEGACY, normalizeStage, withLegacy, normalizeDeals };
