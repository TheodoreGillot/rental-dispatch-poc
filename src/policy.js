/*
 * Contract policy helpers for money and contract questions. Pure functions:
 * they read a customer's terms record and return the relevant clause, with no
 * state writes and no decisions. Used by the assistant tools and tests.
 *
 * Loaded as a classic script after validation.js. Node reads it through
 * module.exports; the browser reads it from globalThis.RentalPolicy.
 */
(function () {
  'use strict';

  const { daysBetween } = typeof module !== 'undefined'
    ? require('./validation.js')
    : globalThis.RentalValidation;

  const CATEGORY_PATTERNS = [
    ['refund', /\b(refund|refunds|refunded|reimburse\w*|money back)\b/i],
    ['deposit', /\b(deposit|deposits)\b/i],
    ['fee', /\b(fee|fees|charge|charges|cost|costs|pay|payment|bill|billed|price|invoice|penalt\w*)\b/i],
    ['liability', /\b(liab\w*|damage\w*|insurance|loss|stolen|accident)\b/i],
    ['contract', /\b(contract|clause|terms|agreement|policy|policies|notice)\b/i],
  ];

  const CATEGORY_LABELS = {
    refund: 'Refund question',
    deposit: 'Deposit question',
    fee: 'Fee question',
    liability: 'Liability question',
    contract: 'Contract question',
  };

  /** Classify a money or contract message into one policy category. */
  function classifyQuestion(text) {
    const value = String(text || '');
    for (const [category, pattern] of CATEGORY_PATTERNS) {
      if (pattern.test(value)) return category;
    }
    return 'contract';
  }

  function categoryLabel(category) {
    return CATEGORY_LABELS[category] || CATEGORY_LABELS.contract;
  }

  /** Whole days from the studio anchor date to the reservation start date. */
  function daysBeforeStart(anchorDate, start) {
    const difference = daysBetween(anchorDate, start);
    return difference === null ? null : difference;
  }

  /** The refund schedule row that applies at a given number of days before start. */
  function refundTier(terms, days) {
    const schedule = terms && Array.isArray(terms.refundSchedule) ? terms.refundSchedule : [];
    if (days === null || days === undefined || schedule.length === 0) return null;
    const ordered = [...schedule].sort((a, b) => b.minDaysBeforeStart - a.minDaysBeforeStart);
    return ordered.find((row) => days >= row.minDaysBeforeStart) || ordered[ordered.length - 1];
  }

  function noTermsClause() {
    return {
      clauseId: null,
      title: 'No terms on file',
      text: 'No rental terms are recorded for this customer; a human dispatcher will check the signed contract.',
      refundPercent: null,
    };
  }

  /**
   * Pick the clause that matches the question category and booking timing.
   * Returns the clause text plus the refund percentage for the current tier
   * when one applies. Never decides the outcome.
   */
  function resolveClause(terms, category, days) {
    if (!terms) return noTermsClause();
    const tier = refundTier(terms, days);
    const clauses = terms.clauses || {};

    if (category === 'refund') {
      if (tier) {
        return {
          clauseId: tier.clauseId,
          title: tier.title,
          text: tier.text,
          refundPercent: tier.refundPercent,
        };
      }
      const schedule = Array.isArray(terms.refundSchedule) ? terms.refundSchedule : [];
      return {
        clauseId: schedule.length ? schedule[0].clauseId : null,
        title: 'Cancellation schedule',
        text: schedule.length
          ? schedule.map((row) => `Clause ${row.clauseId}: ${row.text}`).join(' ')
          : 'The cancellation schedule is not recorded for this customer.',
        refundPercent: null,
      };
    }

    if (category === 'deposit') {
      const base = clauses.deposit || clauses.contract || noTermsClause();
      return {
        clauseId: base.clauseId,
        title: base.title,
        text: base.text,
        refundPercent: tier ? tier.refundPercent : null,
        tierClauseId: tier ? tier.clauseId : null,
        tierText: tier ? tier.text : null,
      };
    }

    const picked = clauses[category] || clauses.contract || noTermsClause();
    return {
      clauseId: picked.clauseId || null,
      title: picked.title || 'Contract clause',
      text: picked.text || 'The clause text is not recorded for this customer.',
      refundPercent: tier ? tier.refundPercent : null,
    };
  }

  const api = {
    classifyQuestion,
    categoryLabel,
    daysBeforeStart,
    refundTier,
    resolveClause,
  };

  if (typeof module !== 'undefined') {
    module.exports = api;
  } else {
    globalThis.RentalPolicy = api;
  }
})();
