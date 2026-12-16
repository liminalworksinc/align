const test = require('node:test');
const assert = require('node:assert/strict');
const { seed, boundedBody, view, renderedSelection, renderedRule, reduce, observeAlert } = require('./preview.js');

const decide = (state, actor, type = 'accept', selection = renderedSelection(state)) => reduce(state, actor, { type, selection });
const revoke = (state, actor, rule = renderedRule(state)) => reduce(state, actor, { type: 'revoke', rule });

test('pending and denied have no effect; active rule does not override either status', () => {
  const state = seed();
  assert.equal(view(state, 'author').status, 'pending');
  assert.equal(view(state, 'author').rule, 'active');
  const { state: denied } = decide(state, 'author', 'deny');
  assert.deepEqual(denied, { ...state, inbox: { ...state.inbox, decision: 'denied' } });
  assert.equal(view(denied, 'author').status, 'denied');
  assert.equal(view(denied, 'author').canDecide, false);
  assert.equal(decide(denied, 'author').state, denied);
  assert.equal(reduce(denied, 'author', { type: 'send' }).state, denied);
  assert.equal(state.inbox.decision, 'pending');
});

test('only the exact author sees request text and can accept or deny, including if someone claims a role', () => {
  const state = seed();
  for (const actor of ['owner', 'other', 'model', 'toString', undefined]) {
    assert.equal(view(state, actor).body, null);
    assert.equal(view(state, actor).canDecide, false);
    assert.equal(decide(state, actor).state, state);
    assert.equal(decide(state, actor, 'deny').state, state);
  }
  const forged = { ...renderedSelection(state), authorId: 'person_ren' };
  assert.equal(decide(state, 'owner', 'accept', forged).state, state);
  const { state: accepted } = decide(state, 'author');
  assert.deepEqual(accepted, { ...state, inbox: { ...state.inbox, decision: 'accepted' } });
  assert.equal(view(accepted, 'author').status, 'accepted');
  assert.equal(decide(accepted, 'author').state, accepted);
  assert.equal(reduce(accepted, 'author', { type: 'grant_transfer' }).state, accepted);
});

test('stale, rebound, or changed selections fail closed before and after a gesture', () => {
  for (const [scenario, status] of [['stale', 'expired'], ['recipient', 'changed'], ['rebound', 'changed']]) {
    const state = seed(scenario);
    assert.equal(view(state, 'author').status, status);
    assert.equal(view(state, 'author').body, null);
    assert.equal(decide(state, 'author').state, state);
    assert.equal(decide(state, 'author', 'deny').state, state);
  }
  const { state: accepted } = decide(seed(), 'author');
  for (const patch of [{ sourceEpoch: 9 }, { selectionRevision: 2 }, { body: 'Different synthetic text' }, { authorId: 'person_cam' }]) {
    assert.equal(view({ ...accepted, current: { ...accepted.current, ...patch } }, 'author').status, 'changed');
  }
  assert.equal(view({ ...accepted, now: accepted.inbox.expiresAt }, 'author').status, 'expired');
});

test('every recipient field and each exact selection binding must still match when deciding', () => {
  const state = seed();
  for (const patch of [{ id: 'other' }, { provider: 'Other' }, { account: 'Other' }, { retention: 'Other' }, { revision: 9 }, { readers: ['Ivy'] }]) {
    const selection = renderedSelection(state);
    Object.assign(selection.recipient, patch);
    assert.equal(decide(state, 'author', 'accept', selection).state, state);
    const changed = { ...state, current: { ...state.current, recipient: selection.recipient } };
    assert.equal(view(changed, 'author').status, 'changed');
    assert.equal(view(changed, 'author').rule, 'unavailable');
  }
  for (const patch of [{ workstreamId: 'ws_other' }, { workspaceId: 'other' }, { capability: 'other' }, { body: 'Other' }, { sourceSessionId: 'sess_other' }]) {
    assert.equal(decide(state, 'author', 'deny', { ...renderedSelection(state), ...patch }).state, state);
  }
});

test('revoke is author-only and bound to the rendered rule; revoked rules stay inert', () => {
  const state = seed();
  for (const actor of ['owner', 'other', 'model']) assert.equal(revoke(state, actor).state, state);
  for (const patch of [{ id: 'rule_other' }, { workstreamId: 'ws_other' }, { authorId: 'person_cam' }, { workspaceId: 'other' }, { capability: 'other' }]) {
    assert.equal(revoke(state, 'author', { ...renderedRule(state), ...patch }).state, state);
    if (!patch.id) assert.equal(view({ ...state, current: { ...state.current, ...patch } }, 'author').rule, 'unavailable');
  }
  const { state: revoked } = revoke(state, 'author');
  assert.deepEqual(revoked, { ...state, rule: { ...state.rule, state: 'revoked' } });
  assert.equal(view(revoked, 'author').rule, 'revoked');
  assert.equal(view(revoked, 'author').canRevoke, false);
  assert.equal(view(revoked, 'author').status, 'pending');
  assert.equal(revoke(revoked, 'author').state, revoked);
  assert.equal(reduce(revoked, 'author', { type: 'apply_rule' }).state, revoked);
  assert.equal(view({ ...state, now: state.rule.expiresAt }, 'author').rule, 'expired');
});

test('bounded UTF-8 text is not interpreted or coerced and bad text fails closed', () => {
  assert.equal(boundedBody('a'.repeat(4096)).bytes, 4096);
  assert.equal(boundedBody('é'.repeat(2048)).bytes, 4096);
  assert.equal(boundedBody('🙂'.repeat(1024)).bytes, 4096);
  for (const body of ['a'.repeat(4097), 'é'.repeat(2049), '🙂'.repeat(1025), '\ud800', '', {}, null]) {
    assert.equal(boundedBody(body), null);
    const original = seed();
    const state = { ...original, inbox: { ...original.inbox, body } };
    assert.equal(view(state, 'author').body, null);
    assert.equal(decide(state, 'author').state, state);
  }
  assert.equal(boundedBody('<local-note>literal</local-note>').text, '<local-note>literal</local-note>');
});

test('owner STOP is bound to the current session epoch and does not claim exit', () => {
  const state = seed();
  const stop = { type: 'stop', sessionId: state.session.id, epoch: state.session.epoch };
  for (const actor of ['author', 'model', 'other']) assert.equal(reduce(state, actor, stop).state, state);
  assert.equal(reduce(state, 'owner', { ...stop, epoch: 1 }).state, state);
  assert.equal(reduce(state, 'owner', { ...stop, sessionId: 'sess_other' }).state, state);
  const { state: stopped } = reduce(state, 'owner', stop);
  assert.deepEqual(stopped, { ...state, session: { ...state.session, stop: 'requested_unconfirmed' } });
  assert.equal(reduce(stopped, 'owner', stop).state, stopped);
});

test('top-up is owner-only and epoch-bound and does not change permissions', () => {
  const state = seed();
  const topUp = { type: 'top_up', workstreamId: state.workstreamId, epoch: state.budget.epoch, amountMicros: 2_000_000 };
  for (const actor of ['author', 'model', 'other']) assert.equal(reduce(state, actor, topUp).state, state);
  for (const amountMicros of [0, -1, 1.5, Infinity, '5000', 1_000_000_000_000]) {
    assert.equal(reduce(state, 'owner', { ...topUp, amountMicros }).state, state);
  }
  assert.equal(reduce(state, 'owner', { ...topUp, workstreamId: 'ws_other' }).state, state);
  const { state: updated } = reduce(state, 'owner', topUp);
  assert.deepEqual(updated, { ...state, budget: { epoch: 5, limitMicros: 7_000_000 },
    alerts: [{ ...state.alerts[0], state: 'resolved' }] });
  assert.equal(reduce(updated, 'owner', topUp).state, updated);
});

test('alerts deduplicate by workstream, epoch and milestone without counting observation replay', () => {
  const state = seed();
  const observation = { workstreamId: state.workstreamId, epoch: state.budget.epoch, kind: 'budget_80', evidence: 'reading_1' };
  assert.equal(observeAlert(state, observation), state);
  assert.equal(observeAlert(state, { ...observation, workstreamId: 'ws_other' }), state);
  const additional = observeAlert(state, { ...observation, evidence: 'reading_2' });
  assert.equal(additional.alerts.length, 1);
  assert.deepEqual(additional.alerts[0].evidence, ['reading_1', 'reading_2']);
  assert.equal(observeAlert(additional, { ...observation, evidence: 'reading_2' }), additional);
  const { state: advanced } = reduce(additional, 'owner', { ...observation, type: 'top_up', amountMicros: 1 });
  assert.equal(observeAlert(advanced, observation), advanced);
  const next = observeAlert(advanced, { ...observation, epoch: 5 });
  assert.deepEqual(next.alerts.map(({ epoch, state }) => [epoch, state]), [[4, 'resolved'], [5, 'open']]);
});
