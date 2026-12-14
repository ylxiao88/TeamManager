const editBubbles = document.querySelector('#edit-bubbles');
const bubbleEditor = document.querySelector('#bubble-editor');
const bubbleEvent = document.querySelector('#bubble-event');
const bubbleChannels = [...bubbleEditor.querySelectorAll('[data-channel]')];
let bubbleDraft, draftEvent, editingActor;

function normalizePopupLines(value) {
  const lines = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
  return [...new Set(lines.filter(line => typeof line === 'string').map(line => line.trim()).filter(Boolean))];
}

function customPopupLines(actor, event, channel) {
  return normalizePopupLines(actor.popupLines?.[event]?.[channel]);
}

function pickPopupLine(actor, event, channel) {
  const lines = customPopupLines(actor, event, channel);
  if (lines.length < 2) return lines[0];
  actor.popupDraw = (actor.popupDraw ?? 0) + 1;
  const draw = seededOfficeValue('popup:' + actor.id + ':' + event + ':' + channel + ':' + actor.popupDraw);
  return lines[Math.floor(draw * lines.length)];
}

function defaultPopupLines(actor, event, channel) {
  if (event === 'routine') return defaultThoughtLines(actor);
  if (channel === 'start') {
    return event === 'greet' && actor.avatarId === 'awkward-axolotl'
      ? ['默认以动作发起。', '熟悉后主动来访时：' + familiarGreetingLine]
      : ['默认以动作发起。'];
  }
  const lines = [chooseReaction(actor, event).line];
  if (event === 'give' && actor.avatarId === 'toothy-hamster') {
    lines.push(chooseReaction(actor, event, 'coffee').line);
  } else if (event === 'greet' && actor.avatarId === 'awkward-axolotl') {
    for (const bond of [0, 3]) lines.push(chooseReaction(actor, event, null, { bond }).line);
  } else if (event === 'highfive' && actor.avatarId === 'blank-duck') {
    for (const practice of [0, 3, 6]) lines.push(chooseReaction(actor, event, null, { practice }).line);
  }
  return [...new Set(lines)];
}

function makeBubbleLine(channel, line = '') {
  const row = document.createElement('div');
  row.className = 'bubble-line-row';
  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 48;
  input.value = line;
  input.placeholder = '输入自定义语句';
  input.setAttribute('aria-label', channel.querySelector('h3').textContent + '自定义语句');
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'button';
  remove.textContent = '删除';
  remove.setAttribute('aria-label', '删除这条语句');
  remove.addEventListener('click', () => {
    const next = row.nextElementSibling ?? row.previousElementSibling;
    row.remove();
    (next?.querySelector('input') ?? channel.querySelector('.bubble-add')).focus();
  });
  row.append(input, remove);
  channel.querySelector('.bubble-lines').append(row);
  return input;
}

function loadBubbleFields() {
  const thought = draftEvent === 'routine';
  document.querySelector('#bubble-reply-title').textContent = thought ? '想法' : '回应时';
  for (const channel of bubbleChannels) {
    const key = channel.dataset.channel;
    channel.hidden = key === 'start' && thought;
    const defaults = channel.querySelector('ul');
    const rows = channel.querySelector('.bubble-lines');
    defaults.replaceChildren();
    rows.replaceChildren();
    if (channel.hidden) continue;
    for (const line of defaultPopupLines(editingActor, draftEvent, key)) {
      const item = document.createElement('li');
      item.textContent = line;
      defaults.append(item);
    }
    for (const line of bubbleDraft[draftEvent]?.[key] ?? []) makeBubbleLine(channel, line);
  }
}

function stashBubbleFields() {
  const entry = {};
  for (const channel of bubbleChannels) {
    if (channel.hidden) continue;
    const lines = normalizePopupLines([...channel.querySelectorAll('input')].map(input => input.value));
    if (lines.length) entry[channel.dataset.channel] = lines;
  }
  if (Object.keys(entry).length) bubbleDraft[draftEvent] = entry;
  else delete bubbleDraft[draftEvent];
}

for (const channel of bubbleChannels) {
  channel.querySelector('.bubble-add').addEventListener('click', () => makeBubbleLine(channel).focus());
}
editBubbles.addEventListener('click', () => {
  if (!world.player) return;
  editingActor = world.player;
  bubbleDraft = {};
  for (const { value: event } of bubbleEvent.options) {
    const start = event === 'routine' ? [] : customPopupLines(editingActor, event, 'start');
    const reply = customPopupLines(editingActor, event, 'reply');
    if (start.length || reply.length) bubbleDraft[event] = { start, reply };
  }
  draftEvent = bubbleEvent.value = 'routine';
  loadBubbleFields();
  bubbleEditor.showModal();
});
bubbleEvent.addEventListener('change', () => {
  stashBubbleFields();
  draftEvent = bubbleEvent.value;
  loadBubbleFields();
});
document.querySelector('#bubble-cancel').addEventListener('click', () => bubbleEditor.close());
document.querySelector('#bubble-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (editingActor === world.player) {
    stashBubbleFields();
    editingActor.popupLines = bubbleDraft;
    saveScene();
    tell('已保存角色弹窗设置。');
  }
  bubbleEditor.close();
});
