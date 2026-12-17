'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const seed = require('../data/seed.json');
const { createStore } = require('../src/store.js');
const { createAssistantTools } = require('../src/assistant-tools.js');
const assistantApi = require('../src/assistant.js');
const proposalsApi = require('../src/proposals.js');
const selectors = require('../src/selectors.js');
const shiftPlan = require('../src/shift-plan.js');

const CLOCK = () => '2026-12-17T09:00:00.000Z';
const PROMPT = "Propose a plan to move half of today's reservations to other days";

function setup(currentSeed = seed) {
  const store = createStore(currentSeed, { now: CLOCK });
  const tools = createAssistantTools({ store });
  const assistant = assistantApi.createAssistant({ getTools: () => tools });
  return { store, tools, assistant };
}

function activeOn(state, date) {
  return state.reservations.filter((row) => (row.status === 'confirmed' || row.status === 'held')
    && row.start <= date && row.end >= date);
}

function miniSeed({ reservations, equipment }) {
  return {
    version: 1,
    meta: { anchorDate: '2026-12-17' },
    equipment: equipment || [{
      stockId: 'LGT-001', name: 'LED panel', brand: 'T', category: 'lighting',
      quantityOwned: 1, location: 'Shelf A', maintenance: 'ok',
    }],
    customers: [{
      id: 'CUS-1', name: 'Nordlys Film', contact: { email: 'n@example.test', phone: '1' },
      clientType: 'agency', history: {},
    }],
    reservations,
  };
}

describe('shift plan builder', () => {
  test('moves half (rounded up) of the reservations active on the studio date', () => {
    const state = { ...seed, events: [] };
    const date = seed.meta.anchorDate;
    const before = activeOn(state, date);
    const plan = shiftPlan.buildShiftPlan(state, { date, fraction: 0.5 });
    assert.equal(plan.ok, true);
    assert.equal(plan.found, true);
    assert.equal(plan.activeCount, before.length);
    assert.equal(plan.targetCount, Math.ceil(before.length / 2));
    assert.equal(plan.actions.length, plan.selectedCount);
    assert.ok(plan.actions.length >= 1 && plan.actions.length <= plan.targetCount);
    const activeIds = new Set(before.map((row) => row.id));
    for (const action of plan.actions) {
      assert.equal(action.type, 'move');
      assert.ok(activeIds.has(action.reservationId), action.reservationId);
      // The target range leaves the date.
      assert.equal(action.to.start <= date && action.to.end >= date, false, action.reservationId);
    }
    assert.equal(new Set(plan.actions.map((row) => row.reservationId)).size, plan.actions.length);
    assert.ok(plan.actionLabels.length === plan.actions.length);
  });

  test('is deterministic and does not mutate the state it reads', () => {
    const state = { ...seed, events: [] };
    const snapshot = structuredClone(state);
    const date = seed.meta.anchorDate;
    const first = shiftPlan.buildShiftPlan(state, { date, fraction: 0.5 });
    const second = shiftPlan.buildShiftPlan(state, { date, fraction: 0.5 });
    assert.deepEqual(first.actions, second.actions);
    assert.deepEqual(first.selected, second.selected);
    assert.deepEqual(state, snapshot);
  });

  test('all moves apply together without creating or worsening a conflict', () => {
    const state = { ...seed, events: [] };
    const plan = shiftPlan.buildShiftPlan(state, { date: seed.meta.anchorDate, fraction: 1 });
    assert.equal(plan.ok, true);
    const draft = { ...state, reservations: structuredClone(state.reservations) };
    for (const action of plan.actions) {
      const row = draft.reservations.find((reservation) => reservation.id === action.reservationId);
      row.start = action.to.start;
      row.end = action.to.end;
    }
    const before = new Map(selectors.conflicts(state).map((conflict) => [conflict.id, conflict]));
    for (const after of selectors.conflicts(draft)) {
      const previous = before.get(after.id);
      assert.ok(previous, `new conflict ${after.id}`);
      assert.ok(after.overBy <= previous.overBy, `worsened ${after.id}`);
    }
  });

  test('reports an empty date honestly', () => {
    const state = { ...seed, events: [] };
    const plan = shiftPlan.buildShiftPlan(state, { date: '2026-09-01', fraction: 0.5 });
    assert.equal(plan.ok, true);
    assert.equal(plan.found, false);
    assert.equal(plan.actions.length, 0);
    assert.match(plan.summary, /No confirmed or held reservations/);
  });

  test('caps at the requested share on a mini seed and skips immovable rows', () => {
    const currentSeed = miniSeed({
      equipment: [
        { stockId: 'LGT-001', name: 'LED panel', brand: 'T', category: 'lighting', quantityOwned: 1, location: 'Shelf A', maintenance: 'ok' },
        { stockId: 'LGT-002', name: 'Retired panel', brand: 'T', category: 'lighting', quantityOwned: 1, location: 'Shelf B', maintenance: 'retired' },
      ],
      reservations: [
        { id: 'RX-0', customerId: 'CUS-1', start: '2026-12-17', end: '2026-12-17', status: 'confirmed', items: [{ stockId: 'LGT-002', quantity: 1 }] },
        { id: 'RX-1', customerId: 'CUS-1', start: '2026-12-16', end: '2026-12-17', status: 'confirmed', items: [{ stockId: 'LGT-001', quantity: 1 }] },
        { id: 'RX-2', customerId: 'CUS-1', start: '2026-12-17', end: '2026-12-17', status: 'held', items: [{ stockId: 'LGT-001', quantity: 1 }] },
        { id: 'RX-3', customerId: 'CUS-1', start: '2026-12-17', end: '2026-12-18', status: 'confirmed', items: [{ stockId: 'LGT-001', quantity: 1 }] },
        { id: 'RX-4', customerId: 'CUS-1', start: '2026-12-17', end: '2026-12-17', status: 'cancelled', items: [{ stockId: 'LGT-001', quantity: 1 }] },
      ],
    });
    const state = { ...currentSeed, events: [] };
    const half = shiftPlan.buildShiftPlan(state, { date: '2026-12-17', fraction: 0.5 });
    assert.equal(half.activeCount, 4, 'cancelled rows are not active');
    assert.equal(half.targetCount, 2);
    assert.equal(half.actions.length, 2);
    assert.equal(half.skipped.length, 1);
    assert.equal(half.skipped[0].reservationId, 'RX-0');
    const all = shiftPlan.buildShiftPlan(state, { date: '2026-12-17', fraction: 1 });
    assert.equal(all.targetCount, 4);
    assert.equal(all.actions.length, 3);
    assert.equal(all.skipped.length, 1);
  });
});

describe('assistant replan flow', () => {
  test('the demo phrase is parsed as a replan intent', () => {
    assert.equal(assistantApi.parseIntent(PROMPT), 'replan');
    assert.equal(assistantApi.parseIntent("move all of today's reservations to other days"), 'replan');
    assert.equal(assistantApi.parseIntent("shift 50% of today's bookings"), 'replan');
    assert.equal(assistantApi.parseIntent('Cancel RX-1001'), 'cancel');
    assert.equal(assistantApi.parseIntent('Book 1 × LGT-004 for Nordlys Film from 2027-02-01 to 2027-02-02'), 'create');
  });

  test('proposes a plan, waits for confirmation and stages only after yes', () => {
    const { store, assistant } = setup();
    const before = structuredClone(store.getState());
    const ask = assistant.handle(PROMPT);
    assert.equal(ask.status, 'ok');
    assert.equal(ask.intent, 'replan');
    assert.equal(ask.pending.type, 'confirm-shift');
    assert.ok(ask.toolCalls.some((call) => call.name === 'propose_shift_plan'));
    assert.match(ask.text, /Move \d+ of \d+ reservation/);
    assert.match(ask.text, /Nothing has moved yet/);
    assert.deepEqual(store.getState(), before);

    const done = assistant.handle('yes');
    assert.equal(done.status, 'ok');
    assert.ok(done.toolCalls.some((call) => call.name === 'create_shift_proposal'));
    assert.match(done.text, /RP-SHIFT-2026-12-17/);
    assert.ok(done.actions.some((action) => action.type === 'open-operations'));
    const state = store.getState();
    assert.deepEqual(state.reservations, before.reservations);
    const staged = state.events.filter((event) => event.type === 'plan.proposed');
    assert.equal(staged.length, 1);
    assert.equal(staged[0].proposal.actions.length, ask.pending.plan.actions.length);

    const proposal = proposalsApi.buildProposals(state).find((row) => row.id === 'RP-SHIFT-2026-12-17');
    assert.ok(proposal);
    assert.equal(proposal.reason, 'requested');
    assert.equal(proposal.status, 'pending');
    assert.equal(proposal.feasibility, 'feasible');
    assert.equal(proposal.actions.length, staged[0].proposal.actions.length);
  });

  test('answering no stops without staging anything', () => {
    const { store, assistant } = setup();
    assistant.handle(PROMPT);
    const stopped = assistant.handle('no');
    assert.match(stopped.text, /Stopped/);
    assert.equal(stopped.pending, null);
    assert.equal(store.getState().events.length, 0);
  });

  test('approving the staged proposal applies every move in one write', () => {
    const { store, assistant } = setup();
    assistant.handle(PROMPT);
    assistant.handle('yes');
    const staged = store.getState().events.find((event) => event.type === 'plan.proposed');
    const moves = staged.proposal.actions;
    const originals = new Map(moves.map((action) => [action.reservationId, { ...action.from }]));
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });
    const approved = store.approveProposal(staged.proposal.id);
    assert.equal(approved.ok, true);
    assert.equal(notifications, 1);
    const after = store.getState();
    for (const action of moves) {
      const row = after.reservations.find((reservation) => reservation.id === action.reservationId);
      assert.equal(row.start, action.to.start);
      assert.equal(row.end, action.to.end);
      assert.notDeepEqual({ start: row.start, end: row.end }, originals.get(action.reservationId));
    }
    const date = seed.meta.anchorDate;
    for (const row of after.reservations) {
      if (!moves.some((action) => action.reservationId === row.id)) continue;
      assert.equal(row.start <= date && row.end >= date, false, row.id);
    }
    const decided = proposalsApi.buildProposals(after).find((row) => row.id === staged.proposal.id);
    assert.equal(decided.status, 'approved');
    assert.equal(decided.actions.length, moves.length);
  });

  test('rejecting the staged proposal leaves every reservation unchanged', () => {
    const { store, assistant } = setup();
    assistant.handle(PROMPT);
    assistant.handle('yes');
    const before = structuredClone(store.getState().reservations);
    const id = store.getState().events.find((event) => event.type === 'plan.proposed').proposalId;
    const rejected = store.rejectProposal(id);
    assert.equal(rejected.ok, true);
    assert.deepEqual(store.getState().reservations, before);
    const live = proposalsApi.buildProposals(store.getState()).find((row) => row.id === id);
    assert.equal(live.status, 'rejected');
  });
});

describe('store.stagePlanProposal validation', () => {
  test('rejects unknown reservations, non-move actions, duplicates and unchanged dates', () => {
    const store = createStore(seed, { now: CLOCK });
    assert.equal(store.stagePlanProposal({ date: seed.meta.anchorDate, actions: [] }).ok, false);
    const unknown = store.stagePlanProposal({
      date: seed.meta.anchorDate,
      actions: [{ type: 'move', reservationId: 'RX-9999', to: { start: '2027-01-01', end: '2027-01-02' } }],
    });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /No reservation RX-9999/);
    const swap = store.stagePlanProposal({
      date: seed.meta.anchorDate,
      actions: [{ type: 'swap', reservationId: 'RX-1001', fromStockId: 'LGT-019', toStockId: 'LGT-020', quantity: 1 }],
    });
    assert.equal(swap.ok, false);
    const row = store.getState().reservations.find((reservation) => reservation.id === 'RX-1001');
    const same = store.stagePlanProposal({
      date: seed.meta.anchorDate,
      actions: [{ type: 'move', reservationId: row.id, to: { start: row.start, end: row.end } }],
    });
    assert.equal(same.ok, false);
    const stale = store.stagePlanProposal({
      date: seed.meta.anchorDate,
      actions: [{
        type: 'move',
        reservationId: row.id,
        from: { start: '2027-01-01', end: '2027-01-02' },
        to: { start: '2027-02-01', end: '2027-02-02' },
      }],
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'stale');
    const duplicate = store.stagePlanProposal({
      date: seed.meta.anchorDate,
      actions: [
        { type: 'move', reservationId: row.id, to: { start: '2027-02-01', end: '2027-02-02' } },
        { type: 'move', reservationId: row.id, to: { start: '2027-03-01', end: '2027-03-02' } },
      ],
    });
    assert.equal(duplicate.ok, false);
    assert.equal(store.getState().events.length, 0);
  });

  test('rejects a move that would overbook the target dates and writes nothing', () => {
    const currentSeed = miniSeed({
      reservations: [
        { id: 'RX-1', customerId: 'CUS-1', start: '2026-12-17', end: '2026-12-18', status: 'confirmed', items: [{ stockId: 'LGT-001', quantity: 1 }] },
        { id: 'RX-2', customerId: 'CUS-1', start: '2026-12-20', end: '2026-12-21', status: 'confirmed', items: [{ stockId: 'LGT-001', quantity: 1 }] },
      ],
    });
    const store = createStore(currentSeed, { now: CLOCK });
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });
    const result = store.stagePlanProposal({
      date: '2026-12-17',
      actions: [{
        type: 'move',
        reservationId: 'RX-1',
        from: { start: '2026-12-17', end: '2026-12-18' },
        to: { start: '2026-12-20', end: '2026-12-21' },
      }],
    });
    assert.equal(result.ok, false);
    assert.equal(notifications, 0);
    assert.equal(store.getState().events.length, 0);
  });

  test('staged plan ids increment when the same date is requested again', () => {
    const { store, assistant } = setup();
    assistant.handle(PROMPT);
    assistant.handle('yes');
    assistant.handle(PROMPT);
    assistant.handle('yes');
    const ids = store.getState().events
      .filter((event) => event.type === 'plan.proposed')
      .map((event) => event.proposal.id);
    assert.deepEqual(ids, ['RP-SHIFT-2026-12-17', 'RP-SHIFT-2026-12-17-2']);
  });
});
