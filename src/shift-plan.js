/*
 * Batch shift planner: move a share of the reservations active on a given
 * date to other free date ranges. Pure functions, deterministic order, no
 * writes. Every candidate move is checked against the evolving draft so moves
 * in the same batch do not collide with each other, and the final draft is
 * re-checked so the batch cannot create or worsen a conflict.
 *
 * Loaded as a classic script after selectors.js. Node reads it through
 * module.exports; the browser reads it from globalThis.RentalShiftPlan.
 */
(function () {
  'use strict';

  const selectors = typeof module !== 'undefined'
    ? require('./selectors.js')
    : globalThis.RentalSelectors;

  const { toDay } = typeof module !== 'undefined'
    ? require('./validation.js')
    : globalThis.RentalValidation;

  const now = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? () => performance.now()
    : () => Date.now();

  function clone(value) {
    return typeof structuredClone === 'function'
      ? structuredClone(value)
      : JSON.parse(JSON.stringify(value));
  }

  const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

  function activeOn(reservation, date) {
    if (reservation.status !== 'confirmed' && reservation.status !== 'held') return false;
    return reservation.start <= date && reservation.end >= date;
  }

  function overlapsDate(row, date) {
    return row.start <= date && row.end >= date;
  }

  /**
   * Build a verified batch shift plan for reservations active on `date`.
   * @param {object} state store state { equipment, customers, reservations }
   * @param {{date: string, fraction?: number, maxShift?: number}} options
   */
  function buildShiftPlan(state, options = {}) {
    const started = now();
    const date = options.date;
    const fraction = Number.isFinite(options.fraction) && options.fraction > 0 && options.fraction <= 1
      ? options.fraction
      : 0.5;
    const maxShift = Number.isInteger(options.maxShift) && options.maxShift > 0 ? options.maxShift : 60;

    if (typeof date !== 'string' || !ISO_DATE.test(date) || toDay(date) === null) {
      return { ok: false, code: 'validation', error: `Invalid date "${String(date)}"; expected a real YYYY-MM-DD date.` };
    }

    const active = state.reservations
      .filter((reservation) => activeOn(reservation, date))
      .sort((a, b) => b.start.localeCompare(a.start) || a.id.localeCompare(b.id));
    const targetCount = active.length === 0 ? 0 : Math.max(1, Math.ceil(active.length * fraction));
    const actions = [];
    const actionLabels = [];
    const selected = [];
    const skipped = [];

    if (active.length === 0) {
      return {
        ok: true,
        found: false,
        date,
        fraction,
        activeCount: 0,
        targetCount: 0,
        selectedCount: 0,
        actions,
        actionLabels,
        selected,
        skipped,
        feasibility: 'none',
        summary: `No confirmed or held reservations are active on ${date}.`,
        detail: 'There is nothing to move on that date.',
        solverMs: now() - started,
      };
    }

    const draft = clone(state);
    const customersById = new Map((state.customers || []).map((customer) => [customer.id, customer]));

    for (const original of active) {
      if (actions.length >= targetCount) break;
      const reservation = draft.reservations.find((row) => row.id === original.id);
      if (!reservation) continue;
      const alternatives = selectors.freeDateAlternatives(draft, {
        start: reservation.start,
        end: reservation.end,
        items: reservation.items,
        excludeReservationId: reservation.id,
        limit: maxShift,
        maxShift,
      });
      const target = alternatives.find((row) => !overlapsDate(row, date));
      if (!target) {
        skipped.push({
          reservationId: reservation.id,
          reason: `no free range that leaves ${date} within ${maxShift} days`,
        });
        continue;
      }
      const customer = customersById.get(reservation.customerId);
      const from = { start: reservation.start, end: reservation.end };
      const action = {
        type: 'move',
        reservationId: reservation.id,
        from,
        to: { start: target.start, end: target.end },
        shift: target.shift,
      };
      reservation.start = target.start;
      reservation.end = target.end;
      actions.push(action);
      actionLabels.push(`Move ${reservation.id} from ${from.start} to ${from.end} to ${target.start} to ${target.end}`);
      selected.push({
        reservationId: reservation.id,
        customerName: customer ? customer.name : reservation.customerId,
        from,
        to: action.to,
        shift: target.shift,
      });
    }

    if (actions.length > 0) {
      const beforeById = new Map(selectors.conflicts(state).map((conflict) => [conflict.id, conflict]));
      for (const after of selectors.conflicts(draft)) {
        const before = beforeById.get(after.id);
        if (!before) {
          return { ok: false, code: 'unsafe', error: `The candidate shifts would create a new conflict for ${after.stockId}.` };
        }
        if (after.overBy > before.overBy) {
          return { ok: false, code: 'unsafe', error: `The candidate shifts would worsen the ${after.stockId} conflict.` };
        }
      }
    }

    const skippedText = skipped.length
      ? ` ${skipped.length} reservation(s) had no free range that leaves ${date} within ${maxShift} days.`
      : '';
    const summary = actions.length
      ? `Move ${actions.length} of ${active.length} reservation(s) active on ${date} to other dates.`
      : `No reservation active on ${date} can move to another date within ${maxShift} days.`;
    const detail = `${summary}${skippedText} Every move keeps the reservation's full item set and is verified against the live stock; nothing changes until a human approves.`;

    return {
      ok: true,
      found: actions.length > 0,
      date,
      fraction,
      activeCount: active.length,
      targetCount,
      selectedCount: actions.length,
      actions,
      actionLabels,
      selected,
      skipped,
      feasibility: actions.length ? 'feasible' : 'none',
      summary,
      detail,
      solverMs: now() - started,
    };
  }

  const api = { buildShiftPlan };

  if (typeof module !== 'undefined') {
    module.exports = api;
  } else {
    globalThis.RentalShiftPlan = api;
  }
})();
