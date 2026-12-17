'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const seed = require('../data/seed.json');
const { createStore } = require('../src/store.js');
const { createAssistantTools } = require('../src/assistant-tools.js');
const assistantApi = require('../src/assistant.js');
const policy = require('../src/policy.js');

const CLOCK = () => '2026-11-24T09:00:00.000Z';

function setup(currentSeed = seed) {
  const store = createStore(currentSeed, { now: CLOCK });
  const tools = createAssistantTools({ store });
  const assistant = assistantApi.createAssistant({ getTools: () => tools });
  return { store, tools, assistant };
}

const STANDARD = {
  code: 'STANDARD',
  label: 'Standard rental terms',
  depositPercent: 30,
  refundSchedule: [
    { clauseId: '4.1', minDaysBeforeStart: 14, refundPercent: 100, title: '14+ days', text: 'Full refund.' },
    { clauseId: '4.2', minDaysBeforeStart: 7, refundPercent: 50, title: '7-13 days', text: 'Half refund.' },
    { clauseId: '4.3', minDaysBeforeStart: 0, refundPercent: 0, title: '<7 days', text: 'No refund.' },
  ],
  clauses: {
    deposit: { clauseId: '5.1', title: 'Deposit', text: 'A 30% deposit confirms the booking.' },
    fee: { clauseId: '4.4', title: 'Change fees', text: 'Late changes may incur a fee.' },
    liability: { clauseId: '6.1', title: 'Damage and liability', text: 'Customer is liable for damage.' },
    contract: { clauseId: '2.1', title: 'Rental agreement', text: 'The signed agreement governs.' },
  },
};

const FLEX = {
  code: 'FLEX',
  label: 'Flex rental terms',
  depositPercent: 20,
  refundSchedule: [
    { clauseId: '4.1', minDaysBeforeStart: 7, refundPercent: 100, title: '7+ days', text: 'Full refund.' },
    { clauseId: '4.2', minDaysBeforeStart: 3, refundPercent: 50, title: '3-6 days', text: 'Half refund.' },
    { clauseId: '4.3', minDaysBeforeStart: 0, refundPercent: 0, title: '<3 days', text: 'No refund.' },
  ],
  clauses: STANDARD.clauses,
};

function miniSeed(start, { terms = STANDARD, extraReservations = [] } = {}) {
  return {
    version: 1,
    meta: { anchorDate: '2026-11-24' },
    equipment: [{
      stockId: 'LGT-001', name: 'LED panel', brand: 'T', category: 'lighting',
      quantityOwned: 5, location: 'Shelf A', maintenance: 'ok',
    }],
    customers: [{
      id: 'CUS-1', name: 'Nordlys Film', contact: { email: 'n@example.test', phone: '1' },
      clientType: 'agency', terms, history: {},
    }],
    reservations: [{
      id: 'RX-5001', customerId: 'CUS-1', start, end: start,
      status: 'confirmed', items: [{ stockId: 'LGT-001', quantity: 1 }],
    }, ...extraReservations],
  };
}

describe('contract policy', () => {
  test('classifies money and contract questions', () => {
    assert.equal(policy.classifyQuestion('Do we refund the deposit?'), 'refund');
    assert.equal(policy.classifyQuestion('Is the deposit refundable later?'), 'deposit');
    assert.equal(policy.classifyQuestion('Is there a late fee?'), 'fee');
    assert.equal(policy.classifyQuestion('Who pays for damaged gear?'), 'liability');
    assert.equal(policy.classifyQuestion('What does the contract say?'), 'contract');
  });

  test('picks the refund tier from the days before start', () => {
    assert.equal(policy.refundTier(STANDARD, 16).clauseId, '4.1');
    assert.equal(policy.refundTier(STANDARD, 14).clauseId, '4.1');
    assert.equal(policy.refundTier(STANDARD, 13).clauseId, '4.2');
    assert.equal(policy.refundTier(STANDARD, 7).clauseId, '4.2');
    assert.equal(policy.refundTier(STANDARD, 6).clauseId, '4.3');
    assert.equal(policy.refundTier(STANDARD, 0).clauseId, '4.3');
    assert.equal(policy.refundTier(FLEX, 7).refundPercent, 100);
    assert.equal(policy.refundTier(FLEX, 3).refundPercent, 50);
    assert.equal(policy.refundTier(FLEX, 2).refundPercent, 0);
    assert.equal(policy.refundTier(STANDARD, null), null);
  });

  test('resolveClause returns the matching clause and refund percentage', () => {
    const refund = policy.resolveClause(STANDARD, 'refund', 10);
    assert.equal(refund.clauseId, '4.2');
    assert.equal(refund.refundPercent, 50);
    const deposit = policy.resolveClause(STANDARD, 'deposit', 10);
    assert.equal(deposit.clauseId, '5.1');
    assert.equal(deposit.refundPercent, 50);
    const fee = policy.resolveClause(STANDARD, 'fee', 10);
    assert.equal(fee.clauseId, '4.4');
    const none = policy.resolveClause(null, 'refund', 10);
    assert.equal(none.clauseId, null);
    assert.match(none.text, /human dispatcher/);
  });

  test('every seeded customer carries terms with a refund schedule and clauses', () => {
    for (const customer of seed.customers) {
      assert.ok(customer.terms, customer.id);
      assert.ok(customer.terms.code && customer.terms.label, customer.id);
      assert.ok(Number.isFinite(customer.terms.depositPercent), customer.id);
      assert.ok(customer.terms.refundSchedule.length >= 2, customer.id);
      for (const row of customer.terms.refundSchedule) {
        assert.ok(row.clauseId && row.title && row.text, customer.id);
        assert.ok(Number.isFinite(row.minDaysBeforeStart) && Number.isFinite(row.refundPercent), customer.id);
      }
      for (const key of ['deposit', 'fee', 'liability', 'contract']) {
        assert.ok(customer.terms.clauses[key], `${customer.id}.${key}`);
      }
    }
    const codes = new Set(seed.customers.map((customer) => customer.terms.code));
    assert.deepEqual([...codes].sort(), ['FLEX', 'STANDARD', 'STRICT']);
  });
});

describe('store.createHandoff', () => {
  test('appends one event, notifies once and leaves reservations untouched', () => {
    const store = createStore(seed, { now: CLOCK });
    const before = structuredClone(store.getState().reservations);
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });
    const result = store.createHandoff({
      question: 'Do we refund the deposit?',
      category: 'refund',
      reservationId: 'RX-1012',
      customerId: 'CUS-001',
      customerName: 'Nordlys Film',
      clauseId: '4.1',
      clauseTitle: 'Cancellation — 14 or more days before start',
      clauseText: 'Full refund.',
      refundPercent: 100,
      summary: 'Refund question for RX-1012 routed to a human dispatcher',
    });
    assert.equal(result.ok, true);
    assert.equal(result.handoff.id, 'HO-1001');
    assert.equal(result.handoff.status, 'awaiting-dispatch');
    assert.equal(notifications, 1);
    const state = store.getState();
    assert.deepEqual(state.reservations, before);
    const handoffs = state.events.filter((event) => event.type === 'handoff.created');
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].handoff.id, 'HO-1001');
    assert.equal(handoffs[0].reservationId, 'RX-1012');
  });

  test('validates the question and the reservation id without writing', () => {
    const store = createStore(seed, { now: CLOCK });
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });
    const empty = store.createHandoff({ question: '   ', category: 'refund' });
    assert.equal(empty.ok, false);
    assert.equal(empty.code, 'validation');
    const unknown = store.createHandoff({ question: 'Refund?', category: 'refund', reservationId: 'RX-9999' });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /No reservation RX-9999/);
    assert.equal(store.getState().events.length, 0);
    assert.equal(notifications, 0);
  });

  test('hand-off ids increment per created event', () => {
    const store = createStore(seed, { now: CLOCK });
    const first = store.createHandoff({ question: 'Refund?', category: 'refund', reservationId: 'RX-1012' });
    const second = store.createHandoff({ question: 'Late fee?', category: 'fee', reservationId: 'RX-1012' });
    assert.equal(first.handoff.id, 'HO-1001');
    assert.equal(second.handoff.id, 'HO-1002');
  });
});

describe('assistant hand-off flow', () => {
  test('a refund question with a booking reference routes with context and writes only a hand-off', () => {
    const { store, assistant } = setup();
    const before = structuredClone(store.getState());
    const response = assistant.handle('The client cancelled, do we refund the deposit for RX-1012?');
    assert.equal(response.status, 'ok');
    assert.match(response.text, /human dispatcher/);
    assert.match(response.text, /RX-1012/);
    assert.match(response.text, /Iris Pell/);
    assert.match(response.text, /clause 4\.1/i);
    assert.match(response.text, /100% refund/);
    assert.match(response.text, /Nothing was changed/);
    assert.ok(response.toolCalls.some((call) => call.name === 'get_handoff_context'));
    assert.ok(response.toolCalls.some((call) => call.name === 'create_handoff'));
    assert.ok(response.actions.some((action) => action.type === 'open-operations'));

    const after = store.getState();
    assert.deepEqual(after.reservations, before.reservations);
    const handoffs = after.events.filter((event) => event.type === 'handoff.created');
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].handoff.reservationId, 'RX-1012');
    assert.equal(handoffs[0].handoff.clauseId, '4.1');
    assert.equal(handoffs[0].handoff.refundPercent, 100);
    assert.equal(handoffs[0].handoff.daysBeforeStart, 36);
  });

  test('an unspecified booking asks which one, then resolves on the follow-up', () => {
    const { store, assistant } = setup();
    const ask = assistant.handle('The client cancelled, do we refund the deposit?');
    assert.equal(ask.status, 'ok');
    assert.match(ask.text, /human dispatcher/);
    assert.match(ask.text, /Which booking/);
    assert.equal(ask.pending.type, 'collect-handoff');
    assert.equal(store.getState().events.length, 0);

    const done = assistant.handle('RX-1012');
    assert.equal(done.status, 'ok');
    assert.match(done.text, /HO-1001/);
    assert.match(done.text, /clause 4\.1/i);
    const handoffs = store.getState().events.filter((event) => event.type === 'handoff.created');
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].handoff.question, 'The client cancelled, do we refund the deposit?');
    assert.equal(handoffs[0].handoff.reservationId, 'RX-1012');
  });

  test('a customer name with several open bookings asks for the id and writes nothing', () => {
    const { store, assistant } = setup();
    const response = assistant.handle('Do we refund Nordlys Film?');
    assert.equal(response.status, 'ok');
    assert.match(response.text, /several open reservations/);
    assert.match(response.text, /RX-1068/);
    assert.match(response.text, /RX-1200/);
    assert.equal(response.pending.type, 'collect-handoff');
    assert.equal(store.getState().events.length, 0);
  });

  test('an unknown reservation id is an error and writes nothing', () => {
    const { store, assistant } = setup();
    const response = assistant.handle('Refund RX-9999?');
    assert.equal(response.status, 'error');
    assert.match(response.text, /No reservation RX-9999/);
    assert.match(response.text, /human dispatcher/);
    assert.equal(store.getState().events.length, 0);
  });

  test('the refund tier follows the booking date and the customer terms', () => {
    for (const [start, terms, expectedClause, expectedPercent] of [
      ['2026-12-08', STANDARD, '4.1', 100],
      ['2026-12-04', STANDARD, '4.2', 50],
      ['2026-11-29', STANDARD, '4.3', 0],
      ['2026-12-04', FLEX, '4.1', 100],
      ['2026-11-30', FLEX, '4.2', 50],
      ['2026-11-26', FLEX, '4.3', 0],
    ]) {
      const { store, assistant } = setup(miniSeed(start, { terms }));
      const response = assistant.handle('Do we refund the deposit for RX-5001?');
      assert.equal(response.status, 'ok', start);
      const handoff = store.getState().events.find((event) => event.type === 'handoff.created').handoff;
      assert.equal(handoff.clauseId, expectedClause, start);
      assert.equal(handoff.refundPercent, expectedPercent, start);
      assert.match(response.text, new RegExp(`clause ${expectedClause.replace('.', '\\.')}`));
    }
  });

  test('a single open booking can be resolved by customer name', () => {
    const { store, assistant } = setup(miniSeed('2026-12-08'));
    const response = assistant.handle('Do we refund Nordlys Film?');
    assert.equal(response.status, 'ok');
    assert.match(response.text, /clause 4\.1/i);
    const handoff = store.getState().events.find((event) => event.type === 'handoff.created').handoff;
    assert.equal(handoff.reservationId, 'RX-5001');
    assert.equal(handoff.customerName, 'Nordlys Film');
  });
});
