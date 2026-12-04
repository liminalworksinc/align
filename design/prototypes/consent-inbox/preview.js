/* Standalone fixture state, deliberately not a production import or authorization API. */
const ConsentDeskPreview = (() => {
  const BODY_BYTES = 4096;
  const MAX_MICROS = 1_000_000_000_000;
  const MAX_EPOCH = 2_147_483_647;
  const evidenceKeys = ['reading_1', 'reading_2'];
  const alertKinds = ['budget_50', 'budget_80', 'budget_soft', 'budget_100'];
  const actors = Object.freeze({
    author: Object.freeze({ id: 'person_ivy', label: 'Ivy · request author', kind: 'person' }),
    owner: Object.freeze({ id: 'person_ren', label: 'Ren · workspace owner', kind: 'person' }),
    other: Object.freeze({ id: 'person_cam', label: 'Cam · another person', kind: 'person' }),
    model: Object.freeze({ id: 'model_fixture', label: 'Model · no decision rights', kind: 'model' }),
  });
  const scenarios = Object.freeze({
    current: 'Current selection', recipient: 'Recipient changed', stale: 'Selection expired',
    rebound: 'Source session changed', revoked: 'Rule already revoked',
  });
  const fixtureBody = 'Proposed docs fix: update the example setting to match the compatibility guide.\n' +
    'Example literal: <local-note>documentation only</local-note>';
  const recipient = {
    id: 'fixture_review', provider: 'Example Review Desk', account: 'Synthetic team',
    readers: ['Ivy', 'Ren'], retention: 'Fixture memory only', revision: 1,
  };
  const scopeFields = ['authorId', 'workspaceId', 'workstreamId', 'capability'];
  const recipientFields = ['id', 'provider', 'account', 'retention', 'revision'];
  const selectionFields = ['id', 'sourceSessionId', 'sourceEpoch', 'selectionRevision', 'expiresAt'];
  const initialTime = 1_800_000_000_000;

  // The caller supplies decoded, fictional text only. This is a size check, not sanitization.
  function boundedBody(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > BODY_BYTES || !value.isWellFormed()) return null;
    const bytes = new TextEncoder().encode(value).byteLength;
    return bytes <= BODY_BYTES ? { text: value, bytes } : null;
  }

  function seed(scenario = 'current') {
    if (!Object.hasOwn(scenarios, scenario)) throw new RangeError('Unknown fixture scenario');
    const selection = {
      id: 'req_docs_fix', sourceSessionId: 'sess_docs', sourceEpoch: 3, selectionRevision: 1,
      expiresAt: initialTime + 60_000, authorId: actors.author.id, workspaceId: 'workspace_demo',
      workstreamId: 'ws_docs', capability: 'fixture_doc_selection', recipient: structuredClone(recipient), body: fixtureBody,
    };
    const state = {
      now: scenario === 'stale' ? selection.expiresAt : initialTime,
      ownerId: actors.owner.id, workstreamId: selection.workstreamId, current: structuredClone(selection),
      inbox: { ...selection, decision: 'pending' },
      rule: {
        id: 'rule_docs_review', authorId: selection.authorId, workspaceId: selection.workspaceId, workstreamId: selection.workstreamId,
        capability: selection.capability, recipient: structuredClone(recipient), expiresAt: initialTime + 3_600_000,
        state: scenario === 'revoked' ? 'revoked' : 'active',
      },
      session: {
        id: selection.sourceSessionId, epoch: selection.sourceEpoch, phase: 'reviewing', hookHealth: 'unverified', stop: 'not_requested',
      },
      budget: { epoch: 4, limitMicros: 5_000_000 },
      alerts: [{ workstreamId: selection.workstreamId, epoch: 4, kind: 'budget_80', state: 'open', evidence: ['reading_1'] }],
    };
    if (scenario === 'recipient') state.current.recipient = { ...state.current.recipient, revision: 2, retention: 'Revised fixture terms' };
    if (scenario === 'rebound') state.session.epoch = ++state.current.sourceEpoch;
    return state;
  }

  const equalFields = (a, b, fields) => Boolean(a && b && fields.every(key => a[key] != null && a[key] === b[key]));
  function exactRecipient(a, b) {
    return equalFields(a, b, recipientFields) && Array.isArray(a.readers) && Array.isArray(b.readers) &&
      a.readers.length > 0 && a.readers.length === b.readers.length && a.readers.every((name, i) => name === b.readers[i]);
  }
  const exactScope = (a, b) => equalFields(a, b, scopeFields) && exactRecipient(a.recipient, b.recipient);
  const exactSelection = (a, b) => equalFields(a, b, selectionFields) && exactScope(a, b);
  const isFresh = (now, expires) => Number.isSafeInteger(now) && Number.isSafeInteger(expires) && now < expires;
  const isPerson = (actor, id) => actor?.kind === 'person' && actor.id === id;
  const getActor = key => Object.hasOwn(actors, key) ? actors[key] : null;

  function inboxStatus(state) {
    const { inbox, current, now, session } = state;
    if (!boundedBody(inbox.body)) return 'unavailable';
    if (!isFresh(now, inbox.expiresAt)) return 'expired';
    if (!exactSelection(inbox, current) || inbox.body !== current.body ||
        current.sourceSessionId !== session.id || current.sourceEpoch !== session.epoch) return 'changed';
    return ['pending', 'accepted', 'denied'].includes(inbox.decision) ? inbox.decision : 'unavailable';
  }

  // Qualification to display a rule against the fixture's current scope is not permission.
  function ruleStatus(state) {
    const { rule, now, current } = state;
    if (rule.state === 'revoked') return 'revoked';
    if (rule.state !== 'active' || !exactScope(rule, current)) return 'unavailable';
    return isFresh(now, rule.expiresAt) ? 'active' : 'expired';
  }

  function view(state, actorKey) {
    const actor = getActor(actorKey);
    const author = isPerson(actor, state.inbox.authorId);
    const owner = isPerson(actor, state.ownerId);
    const status = inboxStatus(state);
    return {
      status, rule: ruleStatus(state), body: author && ['pending', 'accepted', 'denied'].includes(status) ? boundedBody(state.inbox.body) : null,
      canDecide: author && status === 'pending', canRevoke: isPerson(actor, state.rule.authorId) && state.rule.state === 'active',
      canStop: owner && state.session.stop === 'not_requested', canTopUp: owner,
    };
  }

  // These are freshness snapshots, not tokens. UI controls only dispatch local display events.
  function renderedSelection(state) {
    const { decision, ...selection } = state.inbox;
    return structuredClone(selection);
  }
  function renderedRule(state) { return structuredClone(state.rule); }

  function reduce(state, actorKey, action) {
    const actor = getActor(actorKey);
    const refuse = reason => ({ state, reason });
    const update = patch => ({ state: { ...state, ...patch }, reason: 'preview_changed' });
    switch (action?.type) {
      case 'accept':
      case 'deny':
        if (!isPerson(actor, state.inbox.authorId)) return refuse('author_only');
        if (inboxStatus(state) !== 'pending' || !exactSelection(action.selection, state.inbox) || action.selection.body !== state.inbox.body) return refuse('not_current');
        return update({ inbox: { ...state.inbox, decision: action.type === 'accept' ? 'accepted' : 'denied' } });
      case 'revoke':
        if (!isPerson(actor, state.rule.authorId)) return refuse('author_only');
        if (state.rule.state !== 'active' || !equalFields(action.rule, state.rule, ['id', 'expiresAt']) || !exactScope(action.rule, state.rule)) return refuse('not_current');
        return update({ rule: { ...state.rule, state: 'revoked' } });
      case 'stop':
        if (!isPerson(actor, state.ownerId)) return refuse('owner_only');
        if (state.session.stop !== 'not_requested' || action.sessionId !== state.session.id || action.epoch !== state.session.epoch) return refuse('not_current');
        return update({ session: { ...state.session, stop: 'requested_unconfirmed' } });
      case 'top_up': {
        if (!isPerson(actor, state.ownerId)) return refuse('owner_only');
        const { budget } = state;
        if (action.workstreamId !== state.workstreamId || action.epoch !== budget.epoch || budget.epoch >= MAX_EPOCH) return refuse('not_current');
        const amount = action.amountMicros;
        if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_MICROS - budget.limitMicros) return refuse('invalid_amount');
        return update({ budget: { epoch: budget.epoch + 1, limitMicros: budget.limitMicros + amount },
          alerts: state.alerts.map(alert => alert.epoch === budget.epoch ? { ...alert, state: 'resolved' } : alert) });
      }
      default: return refuse('unknown_action');
    }
  }

  // Static fixture observations only; not sourced from a model, ledger, or current session.
  function observeAlert(state, observation) {
    const { workstreamId, epoch, kind, evidence } = observation;
    if (workstreamId !== state.workstreamId || epoch !== state.budget.epoch || !alertKinds.includes(kind) || !evidenceKeys.includes(evidence)) return state;
    const episode = state.alerts.find(alert => alert.workstreamId === workstreamId && alert.epoch === epoch && alert.kind === kind);
    if (!episode) return { ...state, alerts: [...state.alerts, { workstreamId, epoch, kind, state: 'open', evidence: [evidence] }] };
    if (episode.state === 'resolved' || episode.evidence.includes(evidence)) return state;
    return { ...state, alerts: state.alerts.map(alert => alert === episode ? { ...alert, evidence: [...alert.evidence, evidence] } : alert) };
  }

  return Object.freeze({ actors, scenarios, seed, boundedBody, view, renderedSelection, renderedRule, reduce, observeAlert });
})();

if (typeof module !== 'undefined') module.exports = ConsentDeskPreview;
