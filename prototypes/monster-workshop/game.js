const canvas = document.querySelector('#room');
const ctx = canvas.getContext('2d');
const hint = document.querySelector('#action-hint');
const aimButton = document.querySelector('#aim');
const dropButton = document.querySelector('#drop');
const roster = document.querySelector('#roster');
const rosterGrid = document.querySelector('#roster-grid');
const social = document.querySelector('#social');
const greetButton = social.querySelector('[data-social="greet"]');
const identity = document.querySelector('#identity');
const nameInput = document.querySelector('#identity-name');
const heldName = document.querySelector('#held-name');
const heldDetail = document.querySelector('#held-detail');
const throwCount = document.querySelector('#throw-count');
const portrait = document.querySelector('#portrait');
const characterName = document.querySelector('#character-name');
const userName = document.querySelector('#user-name');
const itemIcon = document.querySelector('#item-icon').getContext('2d');
const keys = new Set();
const movementKeys = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight']);
const profiles = new Map();
const nameKey = 'teammanager-office-display-name';
const defaultName = '试玩用户';
let localName = defaultName;
try { localName = localStorage.getItem(nameKey)?.trim().slice(0, 16) || defaultName; } catch {}
let floorClickTimer = 0;
let pointerGesture = null;
const starts = [
  [431, 477], [490, 462], [209, 185], [342, 179], [405, 269],
  [66, 288], [449, 338], [287, 345], [154, 343], [502, 199],
  [659, 189], [771, 250], [958, 320], [872, 295], [649, 376],
  [557, 418], [169, 504], [257, 530], [544, 533], [676, 522],
];
const itemStarts = [
  ...workSpots.map((station) => ({ type: 'computer', x: station.x, y: station.computerY, dock: station.dock, stationId: station.id })),
  { type: 'chair', x: 236, y: 302 }, { type: 'chair', x: 304, y: 480 },
  { type: 'chair', x: 741, y: 342, bowlingRack: true },
  { type: 'chair', x: 69, y: 389 }, { type: 'chair', x: 422, y: 402 },
  { type: 'box', x: 76, y: 461 }, { type: 'box', x: 104, y: 523 },
];
const backdrop = document.createElement('canvas');
backdrop.width = ROOM.width * 2;
backdrop.height = ROOM.height * 2;
const backgroundContext = backdrop.getContext('2d');
backgroundContext.scale(2, 2);
floorArt(backgroundContext);

const world = {
  actors: [], items: [], player: null, route: [], intent: null, target: null,
  pointer: null, aiming: false, throws: 0, time: 0, notice: null, effects: [], tags: [], socialTarget: null, bowling: null,
};

function updateTools() {
  const item = world.player.held;
  aimButton.disabled = dropButton.disabled = !item || bowlingActive();
  aimButton.textContent = world.aiming ? '取消投掷' : '投掷';
  aimButton.setAttribute('aria-pressed', String(world.aiming));
  heldName.textContent = item ? itemTypes[item.type].name : '空手';
  heldDetail.textContent = item ? '已拾取' : '点击道具拾取';
  throwCount.value = world.throws;
  itemIcon.clearRect(0, 0, 76, 76);
  if (item) drawItem(itemIcon, item.type, 38, 61, 1.12);
  else {
    itemIcon.save(); itemIcon.setLineDash([3, 3]);
    rounded(itemIcon, 23, 23, 30, 30, 6, null, '#9eb0c7', 2);
    itemIcon.restore();
  }
  updateHint();
}

function updateHint() {
  const action = world.intent;
  let text = '单击地面移动、点道具拾取、点同事互动。';
  if (world.player.held) text = '手持' + itemTypes[world.player.held.type].name + '，可继续移动或投掷。';
  if (world.notice && world.notice.until > world.time) text = world.notice.text;
  if (action) text = action.kind === 'item' ? '正在走向' + itemTypes[action.target.type].name + '…' : '正在走向' + action.target.userName + '…';
  if (world.aiming) text = '单击选择落点，或点「取消投掷」退出。';
  if (world.bowling?.phase === 'ready') {
    const roller = activeBowlingActor(world.bowling);
    text = '即将自动推出' + (roller?.name ?? '椅子') + '。鼠标移到球道可调整方向。';
  }
  if (world.bowling?.phase === 'rolling') text = (activeBowlingActor(world.bowling)?.name ?? '椅子') + '正在球道上滚动。';
  if (hint.textContent !== text) hint.textContent = text;
  if (hint.dataset.aiming !== String(world.aiming)) hint.dataset.aiming = String(world.aiming);
}

function notify(text, duration = 2.7) {
  world.notice = { text, until: world.time + duration };
  updateHint();
}

function selectPlayer(next) {
  const old = world.player;
  if (old && old !== next) {
    [old.id, next.id] = [next.id, old.id];
    [old.name, next.name] = [next.name, old.name];
    next = old;
  }
  clearGesture();
  closeSocial();
  world.player = next;
  world.intent = null;
  world.route = [];
  world.target = null;
  world.aiming = false;
  next.reaction = next.gesture = 0;
  next.bubble = null;
  next.expression = null;
  portrait.src = profiles.get(next.id);
  characterName.textContent = next.name;
  userName.textContent = next.userName;
  for (const choice of rosterGrid.children) choice.setAttribute('aria-pressed', String(choice.dataset.id === next.id));
  updateTools();
}

function reset() {
  world.time = 0;
  world.player = null;
  world.notice = null;
  world.throws = 0;
  world.effects = [];
  world.tags = [];
  world.bowling = null;
  world.actors = avatarCatalog.map(({ id, name }, index) => {
    const [x, y] = starts[index];
    return {
      id, name, index, x, y, facing: index % 2 ? -1 : 1,
      userName: index ? '同事 ' + String(index).padStart(2, '0') : localName,
      phase: index * 1.83, step: 0, moving: false,
      activity: { kind: 'idle', since: 0, until: 1.5 + index % 5 * .65, station: null },
      held: null, reaction: 0, gesture: 0, kickX: 0, kickY: 0, bubble: null, expression: null, work: null,
    };
  });
  world.items = itemStarts.map((item) => ({ dock: 0, bowlingRack: false, stationId: null, ...item, state: 'floor', flight: null, workOwner: null }));
  keys.clear();
  selectPlayer(world.actors[0]);
  seedOfficeActivities();
  updateBowlingCard();
}

function focusGame() {
  canvas.focus({ preventScroll: true });
}

function clickPoint(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: (event.clientX - rect.left) * ROOM.width / rect.width, y: (event.clientY - rect.top) * ROOM.height / rect.height };
}

function overActor(actor, point) {
  const { width, height } = characterSprites.get(actor.id);
  const scale = actorScale(actor);
  return Math.abs(point.x - actor.x) <= width * scale / 2 + 2 && point.y >= actor.y - height * scale - 4 && point.y <= actor.y + 4;
}

function tagAt(point) {
  return world.tags.find(({ x, y, width }) => Math.abs(point.x - x) <= width / 2 && Math.abs(point.y - y) <= 10)?.actor;
}

function hitTarget(point) {
  const tag = tagAt(point);
  if (tag && tag !== world.player) return { kind: 'person', target: tag };
  const hits = [];
  for (const item of world.items) {
    if (item.state !== 'floor') continue;
    const type = itemTypes[item.type];
    const ground = item.y - item.dock;
    if (Math.abs(point.x - item.x) <= type.radius && point.y >= ground - type.height && point.y <= ground + 5) {
      hits.push({ kind: 'item', target: item });
    }
  }
  for (const actor of world.actors) {
    if (actor === world.player) continue;
    if (overActor(actor, point)) hits.push({ kind: 'person', target: actor });
  }
  return hits.sort((a, b) => b.target.y - a.target.y)[0] ?? null;
}

function updateCursor() {
  const atTarget = world.pointer && (hitTarget(world.pointer) || (world.player?.held && (tagAt(world.pointer) === world.player || overActor(world.player, world.pointer))));
  const aimingLane = world.bowling?.phase === 'ready' && world.pointer && inBowlingLane(world.pointer);
  canvas.dataset.pointer = world.aiming || aimingLane ? 'aim' : atTarget ? 'target' : 'floor';
}

function clearGesture() {
  window.clearTimeout(floorClickTimer);
  floorClickTimer = 0;
  pointerGesture = null;
}

function approachPoint(target, range) {
  const from = world.player;
  const angle = Math.atan2(from.y - target.y, from.x - target.x);
  const points = [0, .65, -.65, 1.29, -1.29, 1.94, -1.94, Math.PI].map((offset) => ({
    x: target.x + Math.cos(angle + offset) * range,
    y: target.y + Math.sin(angle + offset) * range,
  })).filter((point) => canStand(point.x, point.y) && clearPath(point, target));
  if (points.length) return points.find((point) => clearPath(from, point)) ?? points[0];
  return target;
}

function startInteraction(choice) {
  clearGesture();
  closeSocial();
  if (choice.kind === 'item' && world.player.held) {
    notify('先放下手里的道具，或把它投出去。');
    return;
  }
  world.route = [];
  world.target = null;
  world.intent = { ...choice, replanAt: 0, remaining: 7 };
  updateHint();
}

function floorClick(point) {
  closeSocial();
  world.intent = null;
  world.route = routeTo(world.player, point);
  world.target = world.route.at(-1) ?? null;
  updateHint();
}

function finishInteraction(action) {
  const player = world.player;
  const target = action.target;
  world.intent = null;
  world.route = [];
  world.target = null;
  player.facing = player.x <= target.x ? 1 : -1;
  if (action.kind === 'item') {
    if (target.workOwner) releaseWork(target.workOwner);
    target.state = 'held';
    target.dock = 0;
    target.stationId = null;
    player.held = target;
    updateTools();
    notify(bowlingActive() ? '已拿到办公椅，正在走向球道。' : '已拾取' + itemTypes[target.type].name + '，双击空地即可投掷。');
    return;
  }
  if (action.socialAction) {
    performSocial(target, action.socialAction);
    return;
  }
  world.socialTarget = target;
  social.setAttribute('aria-label', '与 ' + target.userName + ' 互动');
  social.hidden = false;
  updateHint();
}

function closeSocial() {
  world.socialTarget = null;
  social.hidden = true;
}

function positionSocial() {
  const actor = world.socialTarget;
  if (!actor) return;
  const action = isResting(actor) ? '叫醒' : '打招呼';
  if (greetButton.textContent !== action) greetButton.textContent = action;
  const tag = world.tags.find((entry) => entry.actor === actor);
  const width = canvas.clientWidth;
  const scaleY = canvas.clientHeight / ROOM.height;
  const anchorX = actor.x * width / ROOM.width;
  const headY = actor.y - characterSprites.get(actor.id).height * actorScale(actor) - 9;
  const anchorY = Math.min(tag ? tag.y - 10 : headY, headY) * scaleY;
  const maxLeft = width - social.offsetWidth - 5;
  const left = Math.max(5, Math.min(maxLeft, Math.round(anchorX - social.offsetWidth / 2)));
  const top = Math.max(3, Math.round(anchorY - social.offsetHeight - 6));
  social.style.transform = 'translate(' + left + 'px,' + top + 'px)';
  social.style.setProperty('--arrow-left', Math.max(10, Math.min(social.offsetWidth - 10, anchorX - left)) + 'px');
}

function updateIntent(dt) {
  const action = world.intent;
  if (!action) return;
  action.remaining -= dt;
  const target = action.target;
  if (action.remaining < 0 || (action.kind === 'item' && target.state !== 'floor')) {
    world.intent = null;
    world.route = [];
    notify('这里暂时够不到，换个方向再试。');
    return;
  }
  const gap = distance(world.player, target);
  const range = action.kind === 'person' ? 56 : 55;
  // A docked item can be reached from the desktop edge even if its anchor is in front of the desk lip.
  if (gap <= range && (clearPath(world.player, target) || (action.kind === 'item' && target.dock && world.player.y >= target.y))) {
    finishInteraction(action);
    return;
  }
  if (world.time < action.replanAt) return;
  action.replanAt = world.time + .32;
  world.route = routeTo(world.player, approachPoint(target, range - 14));
}

function setAim(on) {
  if (on && (!world.player.held || bowlingActive())) return;
  clearGesture();
  world.aiming = on;
  if (on) {
    closeSocial();
    world.route = [];
    world.intent = null;
    world.target = null;
    keys.clear();
  }
  updateTools();
  updateCursor();
  focusGame();
}

function freeForItem(x, y, item) {
  if (!canStand(x, y, 16)) return false;
  return world.items.every((other) => {
    if (other === item || other.state === 'held') return true;
    const position = other.flight?.to ?? other;
    return Math.hypot(x - position.x, y - position.y) >= 33;
  });
}

function dropItem() {
  const player = world.player;
  const item = player.held;
  if (!item || bowlingActive()) return;
  clearGesture();
  closeSocial();
  if (returnDeskComputer(item, player)) {
    player.held = null;
    setAim(false);
    notify('电脑放回了桌上。');
    return;
  }
  for (const [dx, dy] of [[32 * player.facing, 12], [-32 * player.facing, 12], [0, 33], [0, -35]]) {
    const x = player.x + dx;
    const y = player.y + dy;
    if (!freeForItem(x, y, item)) continue;
    item.x = x;
    item.y = y;
    item.state = 'floor';
    player.held = null;
    setAim(false);
    notify('已放下' + itemTypes[item.type].name + '。');
    return;
  }
  notify('附近太挤，往空地走一步再放。');
}

function landingFor(raw, item) {
  const player = world.player;
  const limit = 465;
  const scale = Math.min(1, limit / (distance(player, raw) || 1));
  const point = { x: player.x + (raw.x - player.x) * scale, y: player.y + (raw.y - player.y) * scale };
  if (distance(player, point) > 55 && freeForItem(point.x, point.y, item)) return point;
  return nearestCell(point, (cell) => distance(player, cell) > 55 && distance(player, cell) <= limit && freeForItem(cell.x, cell.y, item));
}

function throwItem(raw) {
  const player = world.player;
  const item = player.held;
  if (!item) return;
  const destination = landingFor(raw, item);
  if (!destination) {
    notify('没有合适的落点，试试空旷的位置。');
    return;
  }
  world.route = [];
  world.intent = null;
  world.target = null;
  const gap = distance(player, destination);
  const direction = destination.x < player.x ? -1 : 1;
  item.state = 'air';
  item.flight = {
    from: { x: player.x + direction * 13, y: player.y }, to: destination,
    age: 0, duration: .36 + gap / 700, lift: 54 + gap * .19, direction,
  };
  player.held = null;
  player.gesture = .34;
  player.facing = direction;
  express(player, 'excited', .7);
  setAim(false);
  notify(itemTypes[item.type].name + '飞出去了！');
}

function trajectory(flight, t) {
  const x = flight.from.x + (flight.to.x - flight.from.x) * t;
  const y = flight.from.y + (flight.to.y - flight.from.y) * t;
  return { x, y, z: (1 - t) * 20 + Math.sin(t * Math.PI) * flight.lift };
}

function react(actor, from, strength) {
  const gap = distance(actor, from) || 1;
  actor.kickX = (actor.x - from.x) / gap;
  actor.kickY = (actor.y - from.y) / gap;
  actor.reaction = strength;
  releaseWork(actor);
  beginActivity(actor, 'idle', 2);
  express(actor, 'surprised', 1.15);
}

function finishFlight(item) {
  const { to } = item.flight;
  item.x = to.x;
  item.y = to.y;
  item.state = 'floor';
  item.flight = null;
  world.throws++;
  world.effects.push({ x: item.x, y: item.y, age: 0, color: itemTypes[item.type].color, text: item.type === 'chair' ? '哐！' : '咚！' });
  for (const actor of world.actors) {
    if (actor === world.player || distance(actor, item) > 72) continue;
    react(actor, item, .64);
    actor.bubble = { text: '好大一声！', until: world.time + 1.25 };
  }
  updateTools();
  notify(itemTypes[item.type].name + '落地了。走过去可以再次拾取。');
}

function performSocial(target, action) {
  const player = world.player;
  const asleep = isResting(target);
  if (asleep) {
    beginActivity(target, 'stretching', 2.2, target.activity.station);
    express(target, 'surprised', .8);
  }
  player.facing = player.x < target.x ? 1 : -1;
  target.facing = -player.facing;
  if (action === 'high-five') {
    player.gesture = target.gesture = .7;
    express(player, 'excited', .85);
    express(target, 'excited', .85);
    world.effects.push({ x: (player.x + target.x) / 2, y: (player.y + target.y) / 2 - 27, age: 0, color: '#99c0ff' });
  }
  if (action === 'tap') {
    player.gesture = .45;
    react(target, player, .57);
    world.effects.push({ x: target.x, y: target.y - 46, age: 0, color: '#eac07b' });
  }
  if (action === 'greet' && !asleep) {
    player.gesture = .45;
    target.gesture = .65;
    express(target, 'happy', 1.25);
    express(player, 'happy', .8);
  }
  const text = action === 'high-five' ? '啪！' : action === 'tap' ? '诶？' : asleep ? '嗯？我醒了。' : officePersonalities[target.id][4];
  target.bubble = { text, until: world.time + 2 };
  closeSocial();
  notify(action === 'high-five' ? '你和' + target.userName + '击掌了。' : action === 'tap' ? '你轻拍了' + target.userName + '。' : asleep ? '你叫醒了' + target.userName + '。' : target.userName + '和你打了招呼。');
  focusGame();
}

function socialAction(action) {
  const target = world.socialTarget;
  if (!target) return;
  if (distance(world.player, target) > 70 || !clearPath(world.player, target)) {
    startInteraction({ kind: 'person', target, socialAction: action });
  } else performSocial(target, action);
}

function move(actor, dx, dy) {
  const x = actor.x;
  const y = actor.y;
  if (canStand(x + dx, y + dy)) {
    actor.x += dx;
    actor.y += dy;
  } else {
    if (canStand(x + dx, y)) actor.x += dx;
    if (canStand(actor.x, y + dy)) actor.y += dy;
  }
  const traveled = Math.hypot(actor.x - x, actor.y - y);
  actor.moving = traveled > .012;
  actor.step += traveled / 8;
  if (Math.abs(dx) > .04) actor.facing = Math.sign(dx);
  return actor.moving;
}

function follow(actor, point, speed, dt) {
  const gap = distance(actor, point);
  if (gap < .7) return false;
  const scale = Math.min(1, speed * dt / gap);
  return move(actor, (point.x - actor.x) * scale, (point.y - actor.y) * scale);
}

function update(dt) {
  world.time += dt;
  updateIntent(dt);
  const player = world.player;
  const dx = Number(keys.has('KeyD') || keys.has('ArrowRight')) - Number(keys.has('KeyA') || keys.has('ArrowLeft'));
  const dy = Number(keys.has('KeyS') || keys.has('ArrowDown')) - Number(keys.has('KeyW') || keys.has('ArrowUp'));
  const speed = player.held ? 160 : 197;
  if (!world.aiming && !bowlingActive() && (dx || dy)) {
    closeSocial();
    world.intent = null;
    world.route = [];
    world.target = null;
    const scale = speed * dt / Math.hypot(dx, dy);
    move(player, dx * scale, dy * scale);
  } else if (world.route.length) {
    const point = world.route[0];
    if (!follow(player, point, speed, dt) || distance(player, point) < .8) world.route.shift();
    if (!world.route.length) world.target = null;
  } else player.moving = false;
  for (const actor of world.actors) {
    actor.reaction = Math.max(0, actor.reaction - dt);
    actor.gesture = Math.max(0, actor.gesture - dt);
    if (actor.bubble?.until < world.time) actor.bubble = null;
    if (actor !== player && !bowlingControls(actor)) stepOfficeActivity(actor, dt);
  }
  for (const item of world.items) {
    if (item.state !== 'air') continue;
    item.flight.age += dt;
    if (item.flight.age >= item.flight.duration) finishFlight(item);
  }
  for (const effect of world.effects) effect.age += dt;
  world.effects = world.effects.filter((effect) => effect.age < .75);
  updateBowling(dt);
  updateHint();
}

function drawNameTags(focus) {
  const others = world.actors.filter((actor) => actor !== world.player && actor !== focus);
  const ordered = [world.player, ...(focus && focus !== world.player ? [focus] : []), ...others];
  const bodies = ordered.map((actor) => {
    const { width, height } = characterSprites.get(actor.id);
    const scale = actorScale(actor);
    return { actor, width: width * scale, height: height * scale };
  });
  const placed = [];
  for (const actor of ordered) {
    const active = actor === world.player;
    ctx.font = '700 14px ' + font;
    const width = Math.ceil(ctx.measureText(actor.userName).width) + 14;
    const head = actor.y - characterSprites.get(actor.id).height * actorScale(actor) - 13;
    const offset = width / 3 + 14;
    const above = [actor.x, head];
    const below = [actor.x, actor.y + 16];
    const positions = [
      ...(actor.work?.seated ? [below, above] : [above, [actor.x, head - 22], below]),
      [actor.x - offset, head - 4], [actor.x + offset, head - 4],
      [actor.x - offset, actor.y + 16], [actor.x + offset, actor.y + 16],
    ].map(([x, y]) => ({
      x: Math.max(17 + width / 2, Math.min(ROOM.width - 17 - width / 2, x)),
      y: Math.max(22, Math.min(ROOM.height - 15, y)),
    }));
    const available = positions.filter(({ x, y }) => placed.every((other) =>
      Math.abs(x - other.x) >= (width + other.width) / 2 + 4 || Math.abs(y - other.y) >= 22,
    ));
    const tag = available.find(({ x, y }) => bodies.every((body) =>
      body.actor === actor || Math.abs(x - body.actor.x) >= (width + body.width * .86) / 2 ||
      y + 9 <= body.actor.y - body.height + 3 || y - 9 >= body.actor.y,
    )) ?? available[0] ?? positions[0];
    placed.push({ ...tag, width, actor });
    const strong = active || actor === focus;
    rounded(ctx, tag.x - width / 2, tag.y - 9, width, 18, 6, strong ? '#eaf2fffa' : '#fffffff4', strong ? '#79a7f2' : '#bdcde0', active ? 1.7 : 1.1);
    label(ctx, actor.userName, tag.x, tag.y, 14, strong ? '#245bc1' : '#3f526f');
  }
  for (const { actor, x, y } of placed) {
    if (actor.bubble) pill(ctx, actor.bubble.text, x, y - 24);
  }
  world.tags = placed;
}

function render() {
  ctx.setTransform(canvas.width / ROOM.width, 0, 0, canvas.height / ROOM.height, 0, 0);
  ctx.drawImage(backdrop, 0, 0, ROOM.width, ROOM.height);
  drawBowlingLane(ctx, world.bowling, world.pointer);
  const hovered = !world.aiming && !bowlingActive() && world.pointer ? hitTarget(world.pointer) : null;
  const focus = world.intent ?? (world.socialTarget ? { kind: 'person', target: world.socialTarget } : hovered);
  const layers = furniture.map(({ bounds: [, y, , height], draw }) => ({ y: y + height, paint: () => draw(ctx) }));
  if (world.target) {
    const { x, y } = world.target;
    oval(ctx, x, y, 10, 5, '#f7faff80', '#72a5f7', 1.6);
    oval(ctx, x, y, 2.7, 1.7, '#3478f6');
  }
  for (const actor of world.actors) {
    layers.push({ y: actor.y, paint: () => {
      if (focus?.target === actor) oval(ctx, actor.x, actor.y + 1, 23, 7, '#c5dbff94', '#3478f6', 1.8);
      drawActor(ctx, actor, actor === world.player, world.time);
    } });
  }
  for (const item of world.items) {
    if (item.state === 'rolling') {
      layers.push({ y: item.y, paint: () => {
        oval(ctx, item.x, item.y, 23, 6, '#32476348');
        line(ctx, [[item.x - 30, item.y - 3], [item.x - 19, item.y - 3]], '#9dbcee', 2);
        line(ctx, [[item.x - 34, item.y + 5], [item.x - 20, item.y + 5]], '#bdcff0', 1.8);
        drawItem(ctx, item.type, item.x, item.y, 1, Math.sin(world.time * 39) * .09);
      } });
    }
    if (item.state === 'floor' || item.state === 'launcher') {
      const ground = item.y - item.dock;
      const worker = item.workOwner;
      const seat = item.type === 'chair' && worker?.work?.seated;
      layers.push({ y: item.y, paint: () => {
        oval(ctx, item.x, ground, 20, 4, '#30466625');
        if (focus?.target === item) oval(ctx, item.x, ground, 23, 6, '#e9f1ff66', '#3478f6', 1.7);
        drawItem(ctx, item.type, item.x, ground, seat ? 1.04 : 1);
        if (item.type === 'computer' && worker?.activity.kind === 'working') drawActiveMonitor(ctx, item.x, ground, world.time);
      } });
    }
  }
  layers.sort((a, b) => a.y - b.y);
  for (const layer of layers) layer.paint();
  if (focus?.kind === 'item') {
    const { target } = focus;
    const item = itemTypes[target.type];
    pill(ctx, item.name, target.x, target.y - item.height - target.dock - 14);
  }
  if (world.aiming && world.pointer) drawAim();
  drawEffects();
  drawNameTags(focus?.kind === 'person' ? focus.target : null);
  positionSocial();
}

function drawAim() {
  const from = world.player;
  const target = landingFor(world.pointer, from.held);
  if (!target) return;
  const flight = { from, to: target, lift: 54 + distance(from, target) * .19 };
  for (let i = 1; i < 13; i++) {
    const position = trajectory(flight, i / 13);
    oval(ctx, position.x, position.y - position.z, 2.5, 2.5, '#3478f6', '#f7fbff', .7);
  }
  oval(ctx, target.x, target.y, 19, 10, '#cfe0ff96', '#3478f6', 2);
  line(ctx, [[target.x - 5, target.y], [target.x + 5, target.y]], '#2463d4', 1.8);
  line(ctx, [[target.x, target.y - 4], [target.x, target.y + 4]], '#2463d4', 1.8);
}

function drawEffects() {
  for (const item of world.items) {
    if (item.state !== 'air') continue;
    const flight = item.flight;
    const t = Math.min(1, flight.age / flight.duration);
    const { x, y, z } = trajectory(flight, t);
    oval(ctx, x, y, 21 - z * .065, 5 - z * .016, '#32476348');
    drawItem(ctx, item.type, x, y - z, 1.14, flight.direction * t * Math.PI * 2);
  }
  for (const effect of world.effects) {
    const t = effect.age / .75;
    ctx.globalAlpha = 1 - t;
    oval(ctx, effect.x, effect.y, 15 + 42 * t, 6 + 19 * t, '#f6fafe48', effect.color, 3);
    for (let i = 0; i < 7; i++) {
      const angle = i * Math.PI * 2 / 7;
      const reach = 14 + t * 44;
      burst(ctx, effect.x + Math.cos(angle) * reach, effect.y - 10 + Math.sin(angle) * reach * .62 - 24 * t, 4 + i % 3, i % 2 ? effect.color : '#fff8dc');
    }
    if (effect.text) pill(ctx, effect.text, effect.x, effect.y - 27 - t * 25, '#fff', '#345889', effect.color);
  }
  ctx.globalAlpha = 1;
}

function keyboardUse() {
  const player = world.player;
  const items = player.held ? [] : world.items.filter((item) => item.state === 'floor').map((target) => ({ kind: 'item', target }));
  const people = world.actors.filter((actor) => actor !== player).map((target) => ({ kind: 'person', target }));
  const choices = [...items, ...people].filter(({ target }) => distance(player, target) <= 65);
  const nearest = choices.sort((a, b) => distance(player, a.target) - distance(player, b.target))[0];
  if (nearest) startInteraction(nearest);
  else notify('先靠近一位同事或一件道具。');
}

function buildRoster() {
  for (const { id, name } of avatarCatalog) {
    const image = characterPortrait(id);
    profiles.set(id, image);
    const button = document.createElement('button');
    button.className = 'avatar-choice';
    button.type = 'button';
    button.dataset.id = id;
    const icon = new Image();
    icon.src = image;
    icon.alt = '';
    const nameNode = document.createElement('span');
    nameNode.textContent = name;
    button.append(icon, nameNode);
    rosterGrid.append(button);
    button.addEventListener('click', () => {
      const next = world.actors.find((actor) => actor.id === id);
      selectPlayer(next);
      roster.close();
      notify('已换成' + world.player.name + '形象。');
      focusGame();
    });
  }
}

document.querySelector('#population').textContent = avatarCatalog.length + ' 位角色在场';
document.querySelector('#reset').addEventListener('click', () => { reset(); focusGame(); });
document.querySelector('#choose').addEventListener('click', () => { clearGesture(); closeSocial(); if (bowlingActive()) exitBowling(); roster.showModal(); });
document.querySelector('#close-roster').addEventListener('click', () => roster.close());
document.querySelector('#rename').addEventListener('click', () => {
  clearGesture();
  closeSocial();
  if (bowlingActive()) exitBowling();
  nameInput.value = localName;
  identity.showModal();
  nameInput.select();
});
document.querySelector('#close-identity').addEventListener('click', () => identity.close());
document.querySelector('#identity-form').addEventListener('submit', (event) => {
  event.preventDefault();
  localName = nameInput.value.trim().slice(0, 16) || defaultName;
  try { localStorage.setItem(nameKey, localName); } catch {}
  userName.textContent = world.player.userName = localName;
  identity.close();
  notify('已更新场景用户名。');
  focusGame();
});
document.querySelector('#close-social').addEventListener('click', () => { closeSocial(); focusGame(); });
for (const button of social.querySelectorAll('[data-social]')) button.addEventListener('click', () => socialAction(button.dataset.social));
document.addEventListener('pointerdown', (event) => {
  if (event.target !== canvas && !social.contains(event.target)) closeSocial();
});
document.addEventListener('keydown', (event) => {
  if (event.code === 'Escape' && world.socialTarget) {
    event.preventDefault();
    closeSocial();
    focusGame();
  }
});
aimButton.addEventListener('click', () => setAim(!world.aiming));
dropButton.addEventListener('click', dropItem);
canvas.addEventListener('pointermove', (event) => { world.pointer = clickPoint(event); updateCursor(); });
canvas.addEventListener('pointerleave', () => { world.pointer = null; updateCursor(); });
canvas.addEventListener('click', (event) => {
  if (!world.player) return;
  focusGame();
  const point = clickPoint(event);
  world.pointer = point;
  if (event.detail > 1) return;
  if (bowlingActive()) {
    updateCursor();
    return;
  }
  clearGesture();
  if (world.aiming) {
    throwItem(point);
    updateCursor();
    return;
  }
  const player = world.player;
  const tag = tagAt(point);
  if (player.held && (tag === player || (!tag && overActor(player, point)))) {
    closeSocial();
    pointerGesture = { kind: 'drop', item: player.held };
    return;
  }
  const target = hitTarget(point);
  if (target?.target === world.socialTarget) closeSocial();
  else if (target) startInteraction(target);
  else if (player.held && point.y >= WALK.top) {
    closeSocial();
    pointerGesture = { kind: 'throw', item: player.held };
    floorClickTimer = window.setTimeout(() => { floorClickTimer = 0; floorClick(point); }, 260);
  } else floorClick(point);
  updateCursor();
});
canvas.addEventListener('dblclick', (event) => {
  const gesture = pointerGesture;
  if (world.aiming || !gesture || gesture.item !== world.player.held) return;
  clearGesture();
  if (gesture.kind === 'drop') dropItem();
  else throwItem(clickPoint(event));
});
canvas.addEventListener('keydown', (event) => {
  if (!world.player || event.ctrlKey || event.altKey || event.metaKey) return;
  const { code } = event;
  if (bowlingActive()) {
    if (code === 'Escape') exitBowling();
    return;
  }
  if (movementKeys.has(code)) {
    event.preventDefault();
    clearGesture();
    if (!world.aiming) keys.add(code);
  }
  if (event.repeat) return;
  if (code === 'Escape' && world.aiming) { event.preventDefault(); setAim(false); }
  if (code === 'KeyF') setAim(!world.aiming);
  if (code === 'KeyE' && !world.aiming) keyboardUse();
  if (code === 'Space' && world.player.held) { event.preventDefault(); setAim(!world.aiming); }
});
window.addEventListener('keyup', ({ code }) => keys.delete(code));
window.addEventListener('blur', () => { keys.clear(); clearGesture(); });
canvas.addEventListener('blur', () => keys.clear());
document.addEventListener('visibilitychange', () => { keys.clear(); clearGesture(); });

function fitCanvas() {
  const width = Math.round(canvas.getBoundingClientRect().width * Math.min(window.devicePixelRatio, 2));
  if (!width || canvas.width === width) return;
  canvas.width = width;
  canvas.height = Math.round(width * ROOM.height / ROOM.width);
  render();
}

let last = 0;
function animate(now) {
  const dt = Math.min((now - last) / 1000, .035);
  last = now;
  if (!document.hidden && !roster.open && !identity.open && !bowlRoster.open) {
    update(dt);
    render();
  }
  requestAnimationFrame(animate);
}

hint.textContent = '正在加载角色…';
loadCharacterSprites().then(() => {
  buildRoster();
  reset();
  for (const button of document.querySelectorAll('#reset, #choose, #rename')) button.disabled = false;
  new ResizeObserver(fitCanvas).observe(canvas);
  requestAnimationFrame(animate);
}).catch((error) => {
  hint.textContent = '角色加载失败，请重新打开试玩文件。';
  console.error(error);
});
