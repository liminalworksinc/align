/* The page contacts nothing; only the fictional in-memory reducer handles these gestures. */
(() => {
  const desk = ConsentDeskPreview;
  const $ = id => document.getElementById(id);
  const text = (id, value) => { $(id).textContent = value; };
  let state = desk.seed();
  let actor = 'author';
  let scenario = 'current';
  const statuses = {
    pending: 'Awaiting author', accepted: 'Accepted · preview only', denied: 'Denied · no effect',
    expired: 'Expired', changed: 'Selection changed', unavailable: 'Unavailable',
  };
  const ruleStatuses = { active: 'Active fixture rule', revoked: 'Revoked', expired: 'Expired', unavailable: 'Does not match' };
  const notes = {
    pending: 'Pending has no effect. Only the author can record a choice for this exact selection.',
    accepted: 'Gesture recorded in memory only. No grant was created, no action was queued, and nothing was sent.',
    denied: 'Nothing was sent or queued. This selection cannot fall back to a standing rule.',
    expired: 'The selection expired. Its text and decision controls are unavailable.',
    changed: 'The current binding no longer matches. Do not reuse the earlier selection or choice.',
    unavailable: 'No bounded selection is available.',
  };
  const milestones = { budget_50: '50% of fixture budget', budget_80: '80% of fixture budget', budget_soft: 'Soft budget', budget_100: '100% of fixture budget' };

  function options(id, entries) {
    const select = $(id);
    select.replaceChildren(...entries.map(([key, label]) => new Option(label, key)));
  }
  function badge(id, label, mood = '') {
    text(id, label);
    $(id).className = ['badge', mood].filter(Boolean).join(' ');
  }
  function dollars(micros) {
    const whole = Math.floor(micros / 1_000_000);
    const fraction = String(micros % 1_000_000).padStart(6, '0').replace(/0{1,4}$/, '');
    return `$${whole.toLocaleString('en-US')}.${fraction}`;
  }
  function render() {
    const view = desk.view(state, actor);
    const { recipient } = state.inbox;
    const badgeMood = view.status === 'accepted' ? 'safe' : view.status === 'pending' ? '' : 'warn';
    badge('request-status', statuses[view.status], badgeMood);
    text('recipient', `${recipient.provider} · ${recipient.account} · rev ${recipient.revision}`);
    text('readers', recipient.readers.join(', '));
    text('retention', recipient.retention);
    $('change-notice').hidden = scenario !== 'recipient';
    text('change-notice', scenario === 'recipient' ? `Current recipient record is revision ${state.current.recipient.revision}: ${state.current.recipient.retention}.` : '');
    $('body-preview').hidden = !view.body;
    text('body-size', view.body ? `${view.body.bytes.toLocaleString('en-US')} / 4,096 UTF-8 bytes` : '');
    // Insert literal text only. A fictional markup example stays visible as text.
    text('request-body', view.body?.text ?? '');
    const actorNote = !view.body && view.status === 'pending' ? ' The preview text is visible only in the author view.' : '';
    text('request-note', notes[view.status] + actorNote);
    $('request-actions').hidden = !view.canDecide;
    const selection = view.canDecide ? desk.renderedSelection(state) : null;
    $('accept').onclick = () => apply({ type: 'accept', selection }, 'Accepted in preview only. Nothing was sent.');
    $('deny').onclick = () => apply({ type: 'deny', selection }, 'Denied. No action was taken.');

    badge('rule-status', ruleStatuses[view.rule], view.rule === 'active' ? 'safe' : 'warn');
    text('rule-scope', `${desk.actors.author.label.split(' · ')[0]} · Example workspace / Docs workstream · Docs selection · ${state.rule.recipient.provider} rev ${state.rule.recipient.revision}`);
    $('revoke').hidden = !view.canRevoke;
    const rule = desk.renderedRule(state);
    $('revoke').onclick = () => apply({ type: 'revoke', rule }, 'Fixture rule revoked. It cannot match again.');

    badge('session-phase', state.session.phase);
    text('hook-health', state.session.hookHealth === 'unverified' ? 'Unverified · no proof of hook coverage' : state.session.hookHealth);
    text('session-epoch', String(state.session.epoch));
    text('stop-result', state.session.stop === 'not_requested' ? 'Not requested' : 'Requested in preview · unconfirmed');
    $('stop').hidden = !view.canStop;
    const { id: sessionId, epoch } = state.session;
    $('stop').onclick = () => apply({ type: 'stop', sessionId, epoch }, 'STOP requested in preview. Exit and containment unconfirmed.');

    badge('budget-epoch', `Epoch ${state.budget.epoch}`);
    text('budget-limit', dollars(state.budget.limitMicros));
    $('top-up').hidden = !view.canTopUp;
    const topUp = { type: 'top_up', epoch: state.budget.epoch, workstreamId: state.workstreamId, amountMicros: 2_000_000 };
    $('top-up').onclick = () => apply(topUp, 'Fixture limit increased by $2.00. Prior-epoch alerts resolved. No permission changed.');

    const openCount = state.alerts.filter(episode => episode.state === 'open').length;
    badge('alert-count', `${openCount} open`, openCount ? 'warn' : '');
    $('alerts').replaceChildren(...state.alerts.map(episode => {
      const row = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = milestones[episode.kind];
      row.append(title, ` · ${episode.state} · epoch ${episode.epoch} · ${episode.evidence.length} distinct observation${episode.evidence.length === 1 ? '' : 's'}`);
      return row;
    }));
  }

  function apply(action, message) {
    const focused = document.activeElement;
    const result = desk.reduce(state, actor, action);
    state = result.state;
    render();
    if (focused.tagName === 'BUTTON' && focused.closest('[hidden]')) {
      $('announcement').tabIndex = -1;
      $('announcement').focus();
    }
    text('announcement', result.reason === 'preview_changed' ? message : 'Preview action refused. Nothing changed.');
  }

  options('actor', Object.entries(desk.actors).map(([key, value]) => [key, value.label]));
  options('scenario', Object.entries(desk.scenarios));
  $('actor').addEventListener('change', event => {
    actor = event.target.value;
    render();
    text('announcement', 'Fictional view changed. No permissions changed.');
  });
  $('scenario').addEventListener('change', event => {
    scenario = event.target.value;
    state = desk.seed(scenario);
    render();
    text('announcement', 'Scenario loaded. Previous fixture choices were discarded.');
  });
  $('reset').addEventListener('click', () => {
    $('actor').value = actor = 'author';
    $('scenario').value = scenario = 'current';
    state = desk.seed();
    render();
    text('announcement', 'Preview reset. No real consent or transfer authorization is available.');
  });
  $('replay').addEventListener('click', () => {
    const replayed = desk.observeAlert(state, { workstreamId: state.workstreamId, epoch: 4, kind: 'budget_80', evidence: 'reading_1' });
    text('announcement', replayed === state ? 'Observation replay ignored. No duplicate alert.' : 'Fixture observation recorded.');
    state = replayed;
    render();
  });
  render();
})();
