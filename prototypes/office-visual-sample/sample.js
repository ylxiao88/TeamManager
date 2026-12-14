const canvas = document.querySelector('#room');
const stage = document.querySelector('#stage');
const ctx = canvas.getContext('2d');
const menu = document.querySelector('#actor-menu');
const menuActions = [...menu.querySelectorAll('[data-action]')];
const hint = document.querySelector('#hint');
const people = document.querySelector('#people');
const ownRole = document.querySelector('#own-role');
const inventory = document.querySelector('#inventory');
const drinkButton = document.querySelector('#drink');
const recentEvent = document.querySelector('#recent-event');
const evolutionObservation = document.querySelector('.observations');
const growthBond = document.querySelector('#growth-bond');
const growthPractice = document.querySelector('#growth-practice');
const growthSeat = document.querySelector('#growth-seat');
const playerIdleSeconds = 8;
const walkingPace = .84;
const gesturePace = 1.18;

const initial = {
  'crooked-cat': [214, 408, 'fetch', 'front'],
  'blank-duck': [495, 383, 'daydream', 'front'],
  'awkward-axolotl': [610, 319, 'shy', 'front'],
  'lazy-seal': [sofaSeat.x, sofaSeat.y, 'sleeping', 'front'],
  'toothy-hamster': [372, 349, 'tidy', 'back'],
  'three-eyed-fuzz': [593, 484, 'curious', 'front'],
};
const activityLabels = {
  fetch: '准备办公', 'to-chair': '走向椅子', 'carry-chair': '搬椅子', sit: '入座', work: '办公', stand: '起身',
  daydream: '走神', shy: '观望', 'walk-nap': '去休息', sleeping: '睡觉', waking: '刚醒', lounge: '休息',
  tidy: '整理资料', curious: '东张西望', idle: '散步', seated: '坐着', lying: '躺着', 'sofa-rise': '起身',
};

function reply(cue, gesture, mood, beat, line, boost = 1) {
  return { cue, gesture, mood, beat, span: .68, line, boost };
}

const replies = {
  'crooked-cat': {
    greet: reply('side-eye','nod','淡定',.37,'嗯，听到了。'),
    highfive: reply('side-eye','highfive','克制',.44,'就碰一下。',.46),
    give: reply('side-eye','grin','偷笑',.5,'好，先放这儿。'),
  },
  'blank-duck': {
    greet: reply('hesitate','wave','茫然',.58,'嘎，是叫我？'),
    highfive: reply('hesitate','highfive','惊喜',.75,'啊，原来是击掌！'),
    give: reply('inspect','receive','好奇',.46,'这个是给我的？'),
  },
  'awkward-axolotl': {
    greet: reply('hesitate','snug','害羞',.40,'你、你好。',.58),
    highfive: reply('hesitate','highfive','害羞',.47,'轻一点哦。',.37),
    give: reply('hesitate','receive','感激',.57,'谢谢，我会收好的。',.6),
  },
  'lazy-seal': {
    greet: reply('inspect','nod','放松',.5,'嗯……下午好。',.6),
    highfive: reply('hesitate','highfive','懒洋洋',.56,'手还没伸直呢。',.35),
    give: reply('inspect','receive','满足',.52,'这下精神点了。',.54),
  },
  'toothy-hamster': {
    greet: reply('inspect','wave','热情',.19,'来啦，我刚在整理！'),
    highfive: reply('inspect','highfive','得意',.28,'这下拍得准！',.9),
    give: reply('inspect','proud','得意',.29,'先把边角对齐。'),
  },
  'three-eyed-fuzz': {
    greet: reply('startle','jump','兴奋',.16,'嗨！你也来啦！',1.04),
    highfive: reply('startle','jump','兴奋',.14,'啪！再来一次？',1.2),
    give: reply('inspect','jump','惊喜',.26,'三个眼睛都在看！',.86),
  },
};

const world = {
  time: 0, actors: [], player: null, chair: null, held: null, intent: null, menu: null,
  manual: null, actionUntil: 0, pointer: null, tags: [], notice: null, growth: readGrowth(),
};
const rows = new Map();
const roomBackdrop = document.createElement('canvas');
roomBackdrop.width = ROOM.width * 2;
roomBackdrop.height = ROOM.height * 2;
const roomContext = roomBackdrop.getContext('2d');
roomContext.scale(2, 2);
paintRoom(roomContext);

function tell(message, seconds = 2.8) {
  world.notice = { message, until: world.time + seconds };
}

function activity(actor, next, seconds = Infinity) {
  actor.activity = next;
  actor.activityAt = world.time;
  actor.nextAt = world.time + seconds;
}

function initializeScene() {
  cancelGroundClick();
  const evolution = newEvolution();
  world.growth = readGrowth();
  Object.assign(world, {
    time: 0, held: null, intent: null, menu: null, furnitureTarget: null, bowling: null, bowlingSerial: 0, pointer: null,
    playerAutonomous: false, lastPlayerInput: 0,
    manual: null, actionUntil: 0, tags: [], notice: null, thought: null, nextThought: 1.65, recent: null,
    autonomy: { job: null, index: 0, startAt: 5.9, familiarAt: 0, note: null, finished: { note: 0, coffee: 0, invite: 0, familiar: 0 } },
    office: { event: null, index: 0, next: 7.2, finished: { meeting: 0, phone: 0, water: 0, hide: 0 } },
    evolution, balance: null,
  });
  resetProps();
  world.mess = newOfficeMess();
  world.actors = [];
  world.player = null;
}

function move(actor, dt, speed) {
  const destination = actor.route[0];
  if (!destination) {
    actor.moving = false;
    return;
  }
  const d = distance(actor, destination);
  if (d > .7) {
    turn(actor, direction(actor, destination), world.time);
    const step = Math.min(d, speed * walkingPace * dt);
    const x = actor.x + (destination.x - actor.x) / d * step;
    const y = actor.y + (destination.y - actor.y) / d * step;
    // The route reserves ten pixels around furniture. A smaller movement radius
    // keeps intermediate animation steps from clipping a sampled route corner.
    if (canStand(x, y, 7)) {
      actor.x = x;
      actor.y = y;
      actor.steps += step / 5.7;
    } else actor.route.shift();
  }
  if (d <= .7 || distance(actor, destination) < .8) actor.route.shift();
  actor.moving = actor.route.length > 0;
}

function findApproach(target, from) {
  const angle = Math.atan2(from.y - target.y, from.x - target.x);
  const offsets = [0, .55, -.55, 1.1, -1.1, 1.8, -1.8, Math.PI];
  const candidates = offsets.map((offset) => ({
    x: target.x + Math.cos(angle + offset) * 63,
    y: target.y + Math.sin(angle + offset) * 49,
  })).filter((point) => canStand(point.x, point.y) && clearPath(point, target));
  const clear = candidates.filter((point) => world.actors.every((actor) => actor === from || actor === target ||
    Math.hypot(actor.x - point.x, (actor.y - point.y) * 1.25) >= 50));
  const options = clear.length ? clear : candidates;
  return options.find((point) => clearPath(from, point) && Math.abs(point.x - target.x) >= 47)
    ?? options.find((point) => clearPath(from, point)) ?? options[0];
}

function isBusy() {
  return world.time < world.actionUntil;
}

function isPlayerControlled(actor) {
  return Boolean(actor && actor === world.player && !world.playerAutonomous);
}

function prepareManualActor(actor) {
  yieldActorPlan(actor);
  if (autonomyInvolves(actor)) endAutonomy();
  yieldOffice(actor);
  actor.route = [];
  actor.moving = false;
  actor.motion = null;
  if (world.chair.carrier === actor) landProp(world.chair, floorPoint({ x: actor.x + 14, y: actor.y + 12 }));
  if (actor.furnitureRest) standFromFurniture(actor);
  else if (['sit', 'work'].includes(actor.activity)) activity(actor, 'stand', .47);
  else if (isRestingOnSofa(actor)) {
    if (actor.activity === 'sleeping') rememberSeat(actor, true);
    if (!risingFromFurniture(actor)) activity(actor, 'sofa-rise', .62);
  } else if (!risingFromFurniture(actor)) {
    actor.seat = null;
    activity(actor, 'idle');
  }
}

function takePlayerControl() {
  if (!world.player) return;
  world.lastPlayerInput = world.time;
  if (!world.playerAutonomous) return;
  if (world.bowling?.automatic && bowlingInvolves(world.player)) exitBowling();
  prepareManualActor(world.player);
  world.playerAutonomous = false;
}

function stepPlayerControl() {
  const actor = world.player;
  if (world.playerAutonomous || world.time - world.lastPlayerInput < playerIdleSeconds ||
      isBusy() || playerBowling() ||
      world.intent || actor.route.length ||
      risingFromFurniture(actor) || actor.motion?.end > world.time) return;
  closeMenu();
  if (world.held) dropProp();
  world.aiming = false;
  world.playerAutonomous = true;
  if (actor.furnitureRest) standFromFurniture(actor);
  else restoreStageActor(actor);
  const mind = actorMind(actor);
  mind.nextAt = risingFromFurniture(actor) ? actor.nextAt : world.time + .25;
}

function closeMenu() {
  world.menu = null;
  menu.hidden = true;
  world.furnitureTarget = null;
  furnitureMenu.hidden = true;
}

function openMenu(actor) {
  world.menu = actor;
  world.lastPlayerInput = world.time;
  const asleep = actor.activity === 'sleeping';
  for (const button of menuActions) {
    const action = button.dataset.action;
    button.hidden = asleep ? action !== 'wake' && !(action === 'give' && isGift()) : action === 'wake';
    button.disabled = action === 'give' && !isGift();
    if (action === 'give') button.textContent = isGift() ? '递出' + propLabel(world.held, world.carrying) : '递物品';
  }
  menu.setAttribute('aria-label', '与' + actor.name + '互动');
  menu.hidden = false;
}

function approachActor(actor) {
  if (!world.player || !actor || actor.hidden || actor.kickRoll || actor.dizzy || actor.received?.prop ||
      isBusy() || bowlingInvolves(actor) || playerBowling() || actor === world.player) return;
  yieldActorPlan(actor);
  if (!yieldAutonomy(actor)) return;
  yieldOffice(actor);
  closeMenu();
  const player = world.player;
  const gap = distance(player, actor);
  const near = gap >= 48 && gap <= 67 && clearPath(player, actor);
  const point = near ? player : findApproach(actor, player);
  if (!point) { tell('换个方向靠近' + actor.name + '。'); return; }
  world.intent = { kind: 'actor', recipient: actor, point };
  player.route = near ? [] : routeTo(player, point);
}

function arrive() {
  const intent = world.intent;
  const player = world.player;
  if (!intent || player.route.length) return;
  world.intent = null;
  if (distance(player, intent.point) > 5) { tell('这里暂时走不到，换个方向试试。'); return; }
  if (intent.kind === 'actor') {
    turn(player, direction(player, intent.recipient), world.time);
    openMenu(intent.recipient);
  } else if (intent.kind === 'sit' || intent.kind === 'lie') {
    settleOnFurniture(intent);
  } else if (intent.kind === 'object-menu') arriveAtObject(intent.target, intent.point, intent.itemAt);
  // Older scene checkpoints may contain an in-progress approach that used to take or use the prop automatically.
  else if (intent.prop) approachObject({ item: intent.prop });
  else if (intent.supply) approachObject({ supply: intent.supply });
}

function chooseReaction(actor, action, item, growth = world.growth) {
  if (action === 'kick') {
    const line = actor.avatarId === 'lazy-seal' ? '唔……我只是晃了一下。' : '哎哟，我刚才差点原地转圈！';
    return reply('', 'recoil', '吓了一跳', .37, line, .85);
  }
  if (!replies[actor.avatarId]) return extraReaction(actor, action);
  if (action === 'tap') {
    const lines = {
      'crooked-cat': '我有弹性，不用测了。', 'blank-duck': '嘎，谁按到我了？', 'awkward-axolotl': '好轻，我差点紧张过头。',
      'lazy-seal': '尾巴说它知道了。', 'toothy-hamster': '好了，拍齐了。', 'three-eyed-fuzz': '咚！第三只眼也听见了。',
    };
    return reply('startle', actor.avatarId === 'three-eyed-fuzz' ? 'jump' : 'snug', '吃惊', .28, lines[actor.avatarId], .7);
  }
  if (action === 'wake') return actor.avatarId === 'blank-duck'
    ? reply('startle','jump','惊醒',.19,'嘎！我睡着了？',.8)
    : reply('inspect','stretch','睡意未散',.65,'嗯……我醒了。',.6);
  if (action === 'greet' && actor.avatarId === 'awkward-axolotl' && growth.bond >= 3)
    return reply('inspect','wave','亲近',.26,'今天也见面啦。',.72);
  if (action === 'highfive' && actor.avatarId === 'blank-duck' && growth.practice >= 3)
    return growth.practice >= 6
      ? reply('startle','highfive','抢拍',.22,'嘎，我是不是抢早了？',1.12)
      : reply('inspect','highfive','得意',.41,'这次跟上了！',1);
  if (action === 'give' && actor.avatarId === 'toothy-hamster' && item === 'coffee')
    return reply('inspect','receive','开心',.31,'谢啦，等我整理完就喝。');
  return replies[actor.avatarId][action];
}

function playPair(from, actor, action, item, prop = null) {
  const original = chooseReaction(actor, action, item);
  const response = { ...original, beat: original.beat * gesturePace, span: original.span * gesturePace };
  const end = world.time + response.beat + response.span + .53;
  from.moving = false;
  actor.moving = false;
  if (action === 'wake' || (action === 'give' && actor.activity === 'sleeping')) {
    rememberSeat(actor, true);
    activity(actor, 'waking', actor.avatarId === 'blank-duck' ? 1.5 : 1.9);
    turn(actor, 'front', world.time);
  } else turn(actor, direction(actor, from), world.time);
  turn(from, direction(from, actor), world.time);
  actor.motion = { ...response, start: world.time, end };
  actor.bubble = {
    text: pickPopupLine(actor, action, 'reply') ?? response.line,
    start: world.time + response.beat + .21, end: world.time + response.beat + 2.1,
  };
  const openingLine = pickPopupLine(from, action, 'start');
  if (openingLine) speak(from, openingLine, 2.05);
  const initiatorGesture = { greet: 'wave', highfive: 'highfive', wake: 'nod', give: 'receive', tap: 'wave', kick: 'kick' }[action];
  from.motion = {
    ...reply('', initiatorGesture, '', Math.max(.12, response.beat - .08), '', .83),
    span: response.span + .1, start: world.time, end,
  };
  const gift = action === 'give'
    ? { item, prop, from, to: actor, start: world.time + response.beat * .75, end: world.time + response.beat + .4 }
    : null;
  if (action === 'kick') prepareKickRoll(from, actor, world.time + response.beat + .08);
  return { from, to: actor, action, item, end, gift, mood: response.mood };
}

function finishGift(pair) {
  if (!pair.gift || world.time < pair.gift.end) return;
  const { to, item, prop } = pair.gift;
  placeReceivedProp(to);
  if (item === 'coffee') {
    if (prop) world.items = world.items.filter((other) => other !== prop);
    beginCoffeeSip(to);
  } else {
    if (prop) prop.carrier = to;
    to.received = { item, prop, since: world.time, until: world.time + 2.2 };
  }
  pair.gift = null;
}

function cancelManualPair() {
  const pair = world.manual;
  if (!pair) return;
  if (pair.gift?.prop) placeGiftProp(pair.gift.prop, pair.from);
  pair.from.motion = null;
  pair.to.motion = null;
  world.manual = null;
  world.actionUntil = world.time;
}

function finishPair(pair, source = 'player') {
  queueThought(pair.to, pair.action, .33, 2);
  rememberExchange(pair.from, pair.to, pair.action);
  if (source === 'player' && pair.action === 'give' && pair.item === 'coffee') {
    recordExperience('coffee', source, [pair.from, pair.to], 'share');
    traceEvolution('participation', { kind: 'coffee', source, actors: [pair.from.id, pair.to.id] });
  }
}

function interact(action) {
  const actor = world.menu;
  const player = world.player;
  if (!actor || isBusy() || (action === 'give' && !isGift())) return;
  if (action === 'wake' ? actor.activity !== 'sleeping' : actor.activity === 'sleeping' && action !== 'give') return;
  closeMenu();
  world.intent = null;
  player.route = [];
  const prop = action === 'give' && (world.carrying || world.held !== 'coffee') ? movableFromHands() : null;
  if (prop) prop.state = 'held';
  world.manual = playPair(player, actor, action, world.held, prop);
  if (action === 'kick') markActivity('kick');
  if (action === 'give') clearHands();
  world.actionUntil = world.manual.end;
  tell(actor.name + ' · ' + world.manual.mood, 1.8);
}

function seekNap(actor) {
  const seats = Object.values(sofaSeats);
  if (actor.avatarId === 'lazy-seal') {
    const favorite = preferredSeat();
    if (favorite) seats.sort((a, b) => Number(b === favorite) - Number(a === favorite));
    else seats.sort((a, b) => world.growth.seats[a.id].visits - world.growth.seats[b.id].visits);
  }
  for (const seat of seats) {
    if (sofaSeatOccupied(seat, actor)) continue;
    const route = routeTo(actor, seat);
    if (!route.length || distance(route.at(-1), seat) > 5) continue;
    actor.route = route;
    actor.seat = seat;
    activity(actor, 'walk-nap');
    return true;
  }
  return false;
}

function advanceActor(actor, dt) {
  if (officeInvolves(actor) || bowlingInvolves(actor) || isPlanning(actor)) return;
  if (stepKickRoll(actor)) return;
  if (actor.received?.prop) return;
  if (actor.motion) {
    if (world.time < actor.motion.end) return;
    actor.motion = null;
    if (actor.activity === 'work') turn(actor, 'back', world.time);
  }
  if (isPlayerControlled(actor)) return;
  if (risingFromFurniture(actor)) {
    if (actor.nextAt <= world.time) {
      finishStanding(actor);
      restoreStageActor(actor);
    }
    return;
  }
  if (world.menu === actor || world.intent?.recipient === actor || autonomyInvolves(actor)) return;
  move(actor, dt, actor.activity === 'carry-chair' ? 87 : 68);
  const chairAvailable = world.chair.state === 'floor' && world.intent?.prop !== world.chair &&
    world.player?.furnitureRest?.item !== world.chair;
  const computerReady = world.items.some((item) => item.id === 'left-pc' && item.state === 'floor' && item.depth);
  if (['work', 'sit'].includes(actor.activity) && (!chairAvailable || !computerReady || distance(world.chair, workSeat) > 25)) {
    activity(actor, 'fetch', 1.2);
  } else if (actor.activity === 'to-chair' && !actor.route.length) {
    if (!chairAvailable || !computerReady || distance(actor, world.chair) > 7) { activity(actor, 'fetch', 1.2); return; }
    Object.assign(world.chair, { carrier: actor, state: 'npc' });
    activity(actor, 'carry-chair');
    actor.route = routeTo(actor, workSeat);
  } else if (actor.activity === 'carry-chair' && !actor.route.length) {
    if (distance(actor, workSeat) > 7) { landProp(world.chair, floorPoint(actor)); activity(actor, 'fetch', 1.2); return; }
    landProp(world.chair, { x: workSeat.x, y: workSeat.y + 13 }, false, 'back');
    [actor.x, actor.y] = [workSeat.x, workSeat.y];
    turn(actor, 'back', world.time);
    activity(actor, 'sit', .64);
  } else if (actor.activity === 'fetch' && world.time >= actor.nextAt && chairAvailable && computerReady) {
    activity(actor, 'to-chair');
    actor.route = routeTo(actor, world.chair);
  } else if (actor.activity === 'sit' && world.time >= actor.nextAt) {
    activity(actor, 'work');
  } else if (actor.activity === 'waking' && world.time >= actor.nextAt) {
    if (actor.avatarId!=='lazy-seal') {
      activity(actor, 'daydream');
      actor.route = routeTo(actor, actor.home);
      actor.napAt = world.time + 24;
    } else activity(actor, 'lounge', 3.8);
  } else if (actor.activity === 'sleeping' && world.time >= actor.nextAt) {
    rememberSeat(actor, false);
    activity(actor, 'waking', 1.25);
  } else if (actor.activity === 'lounge' && world.time >= actor.nextAt) {
    if (!seekNap(actor)) actor.nextAt = world.time + 3;
  } else if (actor.activity === 'daydream' && world.time >= actor.napAt && !actor.route.length) {
    if (!seekNap(actor)) actor.napAt = world.time + 4;
  } else if (actor.activity === 'walk-nap' && !actor.route.length) {
    if (distance(actor, actor.seat) > 5) { activity(actor, actor.avatarId === 'lazy-seal' ? 'lounge' : 'daydream', 3); return; }
    actor.restRecorded = false;
    queueThought(actor, 'routine', .7);
    activity(actor, 'sleeping', actor.avatarId === 'lazy-seal' ? 10.5 : 12);
    turn(actor, 'front', world.time);
  }
  if (['daydream', 'shy', 'curious'].includes(actor.activity) && !actor.route.length && world.time > actor.roamAt &&
      (!isPlayerControlled(world.player) || distance(actor, world.player) > 70)) {
    actor.roamAt = world.time + 14 + actor.index * .85;
    const point = { x: actor.home.x + Math.cos(world.time * .51 + actor.index) * 34, y: actor.home.y + Math.sin(world.time) * 26 };
    if (canStand(point.x, point.y)) actor.route = routeTo(actor, point);
  }
}

function writePanel() {
  const busy = isBusy();
  const blocked = !world.player || busy || playerBowling();
  for (const actor of world.actors) {
    const row = rows.get(actor.id);
    if (!row) continue;
    const job = world.autonomy.job;
    const current = actor.eventLabel ?? (job?.actor === actor ? activityFor[job.phase] : activityLabels[actor.activity]) ?? '闲逛';
    const mode = isPlayerControlled(actor) ? (actor.furnitureRest || risingFromFurniture(actor) ? '操作中 · ' + current : '操作中')
      : actor === world.player ? '自主活动 · ' + current : current;
    const state = [mode,
      actor.motion?.mood]
      .filter(Boolean).join(' · ');
    if (row.state.textContent !== state) row.state.textContent = state;
    row.button.setAttribute('aria-current', String(actor === world.player));
    row.button.disabled = blocked || Boolean(actor.hidden || actor.kickRoll || actor.dizzy || actor.received?.prop);
  }
  const itemLabel = world.held ? '手持' + propLabel(world.held, world.carrying) : '空手';
  if (inventory.textContent !== itemLabel) inventory.textContent = itemLabel;
  drinkButton.hidden = world.held !== 'coffee';
  drinkButton.disabled = blocked;
  let message = world.playerAutonomous ? '角色正在自主活动，点击场景即可接回操控。'
    : '单击地面走动，点击角色或物品靠近互动。';
  if (world.recent?.until > world.time) message = world.recent.message;
  if (world.held) message = world.held === 'can' ? '点击盆栽浇水，或点击同事递出水壶。' : '点击同事递物，双击空地投掷，双击自己放下。';
  if (world.notice?.until > world.time) message = world.notice.message;
  if (world.intent?.recipient) message = '走向' + world.intent.recipient.name + '…';
  if (world.intent?.target) message = '走向' + objectName(world.intent.target) + '…';
  if (isPlayerControlled(world.player) && world.player.furnitureRest && !world.intent) message = '点地面或当前家具起身。';
  if (world.aiming) message = '点击选定投掷位置，Esc 退出。';
  if (!world.player) message = world.actors.length ? '当前为旁观。绑定用户名并选好头像后，可以操控自己的角色。'
    : '从 TeamManager 工作台打开「团队办公室」，即可载入已绑定用户名和头像的成员。';
  if (hint.textContent !== message) hint.textContent = message;
  const { bond, practice, seats } = world.growth;
  const favorite = preferredSeat();
  const axolotl=firstArchetype('awkward-axolotl');
  const duck=firstArchetype('blank-duck');
  const seal=firstArchetype('lazy-seal');
  growthBond.hidden=!axolotl;
  growthPractice.hidden=!duck;
  growthSeat.hidden=!seal;
  const observations = [
    [recentEvent, world.recent?.message ?? '同事们会自己找便签、送咖啡或邀请击掌。'],
    [growthBond, (axolotl?.name??'') + ' · ' + (bond >= 3 ? '会主动招呼' : '还在熟悉') + ' · 互动 ' + bond + ' 次'],
    [growthPractice, (duck?.name??'') + ' · ' + (practice >= 6 ? '有时抢拍' : practice >= 3 ? '跟上节奏' : '容易慢半拍') + ' · 击掌 ' + practice + ' 次'],
    [growthSeat, (seal?.name??'') + ' · ' + (favorite ? '偏爱' + favorite.name : '正在试坐') + ' · 试睡 ' + (seats.left.visits + seats.right.visits) + ' 次'],
  ];
  for (const [node, text] of observations) if (node.textContent !== text) node.textContent = text;
  syncBowlUI();
  if (evolutionObservation.open) writeEvolutionPanel();
}

function update(dt, refreshPanel = true) {
  world.time += dt;
  sampleActivityBalance();
  if (world.player) stepPlayerControl();
  for (const actor of world.actors) {
    if (actor.received?.prop && actor.received.until <= world.time) placeReceivedProp(actor);
    if (isPlayerControlled(actor)) {
      finishStanding(actor);
      if (!isBusy() && !playerBowling()) {
        if (actor.furnitureRest && (actor.route.length || world.intent)) standFromFurniture(actor);
        if (!risingFromFurniture(actor)) move(actor, dt, 200);
      }
    }
    advanceActor(actor, dt);
  }
  if (isPlayerControlled(world.player) && !isBusy() && !playerBowling() && !risingFromFurniture(world.player)) arrive();
  if (world.manual) {
    finishGift(world.manual);
    if (world.time >= world.manual.end) {
      finishPair(world.manual);
      world.manual = null;
    }
  }
  tickProps();
  tickOfficeMess();
  stepBowling(dt);
  stepOffice(dt);
  stepAutonomy(dt);
  stepActorMinds(dt);
  advanceThoughts();
  if (refreshPanel) writePanel();
}

function tagLayout() {
  const result = [];
  const order = [world.menu, world.player, ...world.actors].filter((actor, i, all) => actor && !actor.hidden && all.indexOf(actor) === i);
  for (const actor of order) {
    ctx.font = '700 14px ' + officeFont;
    const width = Math.ceil(ctx.measureText(actor.name).width) + 15;
    const above = [actor.x, actor.y - actorArtHeight(actor) - (actor.dizzy ? 34 : 13)];
    const below = [actor.x, actor.y + 16];
    const atDesk = actor.activity === 'work' || actor.activity === 'sit' || meetingChairFor(actor);
    const base = atDesk ? [below, above] : [above, below];
    const points = [...base, [actor.x - 28, above[1] - 18], [actor.x + 28, above[1] - 18]]
      .map(([x, y]) => ({ x: clamp(x, 25 + width / 2, ROOM.width - 25 - width / 2), y: clamp(y, 16, ROOM.height - 17) }));
    const place = points.find((point) => result.every((entry) =>
      Math.abs(entry.x - point.x) >= (width + entry.width) / 2 + 4 || Math.abs(entry.y - point.y) >= 22,
    )) ?? points[0];
    result.push({ ...place, width, actor });
  }
  return result;
}

function drawTags() {
  world.tags = tagLayout();
  for (const { actor, x, y, width } of world.tags) {
    const focused = isPlayerControlled(actor) || actor === world.menu;
    rect(ctx, x - width / 2, y - 9, width, 18, 6, focused ? '#edf4ff' : '#fffdf5f2', focused ? '#86aef3' : '#b9c8d9', 1.2);
    textAt(ctx, actor.name, x, y, 14, focused ? '#285eb8' : '#3e546f');
  }
  const occupied = world.tags.map(({ x, y, width }) => ({ x, y, width, halfHeight: 9 }));
  for (const { actor, y } of world.tags) {
    if (actor.bubble?.start <= world.time && actor.bubble.end > world.time) {
      ctx.font = '700 15px ' + officeFont;
      const lines = thoughtRows(ctx, actor.bubble.text);
      const w = Math.ceil(Math.max(...lines.map((line) => ctx.measureText(line).width))) + 20;
      const halfHeight = 11 + (lines.length - 1) * 9;
      const tx = clamp(actor.x, 22 + w / 2, ROOM.width - 22 - w / 2);
      const head = actor.y - actorArtHeight(actor) - 19;
      const preferred = Math.max(halfHeight + 15, Math.min(y - halfHeight - 18, head));
      const choices = [preferred, preferred - 25, preferred - 50, preferred + 25];
      const ty = choices.find((row) => row >= halfHeight + 12 && occupied.every((box) =>
        Math.abs(box.x - tx) >= (box.width + w) / 2 + 3 || Math.abs(box.y - row) >= halfHeight + 2 + box.halfHeight,
      )) ?? preferred;
      rect(ctx, tx - w / 2, ty - halfHeight, w, halfHeight * 2, 7, '#fffcf3', '#b7ae9b', 1.2);
      lines.forEach((line, index) => textAt(ctx, line, tx, ty + 18 * (index - (lines.length - 1) / 2), 15, '#4b4a54'));
      occupied.push({ x: tx, y: ty, width: w, halfHeight });
    }
  }
  paintThought(ctx, world.thought, occupied, world.time);
}

function positionMenu() {
  const actor = world.menu;
  if (!actor) return;
  const tag = world.tags.find((entry) => entry.actor === actor);
  const head = actor.y - actorArtHeight(actor) - 13;
  anchorStageMenu(menu, actor.x, Math.min(tag?.y - 11 || head, head));
}

function anchorStageMenu(element, roomX, roomY) {
  const width = canvas.clientWidth;
  const anchorX = roomX * width / ROOM.width;
  const height = roomY * canvas.clientHeight / ROOM.height;
  const x = clamp(anchorX - element.offsetWidth / 2, 5, Math.max(5, width - element.offsetWidth - 5));
  const y = Math.max(3, height - element.offsetHeight - 6);
  element.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
  element.style.setProperty('--arrow', clamp(anchorX - x, 9, element.offsetWidth - 9) + 'px');
}

function heldPoint(actor) {
  const side = actor.view === 'left' ? -1 : 1;
  return { x: actor.x + side * 21, y: actor.y - 18 };
}

function objectOnSurface(kind) {
  const supply = supplies[kind];
  return { x: supply.x, y: supply.surfaceY };
}

function exchangeLayer(transfer) {
  const start = heldPoint(transfer.from), end = heldPoint(transfer.to);
  const t = ease((world.time - transfer.start) / (transfer.end - transfer.start));
  const x = start.x + (end.x - start.x) * t;
  const y = start.y + (end.y - start.y) * t - Math.sin(t * Math.PI) * 10;
  return {
    depth: transfer.from.y + (transfer.to.y - transfer.from.y) * t + .1,
    paint: () => paintProp(ctx, transfer.item, x, y, transfer.prop),
  };
}

function render() {
  ctx.setTransform(canvas.width / ROOM.width, 0, 0, canvas.height / ROOM.height, 0, 0);
  ctx.drawImage(roomBackdrop, 0, 0, ROOM.width, ROOM.height);
  paintBowlingLane(ctx);
  const layers = furniture.map(({ depth, draw }) => ({ depth, paint: () => draw(ctx, world.time) }));
  layers.push({ depth: sofaFrontDepth, paint: () => paintCouchFront(ctx) });
  for (const kind of Object.keys(supplies)) {
    const point = objectOnSurface(kind);
    layers.push({ depth: supplies[kind].depth, paint: () => paintProp(ctx, kind, point.x, point.y) });
  }
  const note = world.autonomy.note;
  if (note) layers.push({ depth: note.status === 'table' ? 330 : note.y, paint: () => paintProp(ctx, 'note', note.x, note.y) });
  layers.push(...propLayers());
  layers.push(...litterLayers());
  for (const actor of world.actors) {
    if (actor.hidden) continue;
    layers.push({ depth: actorDrawDepth(actor), paint: () => {
      const hasGrip = paintActor(ctx, actor, isPlayerControlled(actor), world.time);
      if (!hasGrip) paintPersonalProp(ctx, actor);
    } });
  }
  for (const gift of [world.manual?.gift, world.autonomy.job?.pair?.gift,
    ...world.actors.map(actor=>actor.mind?.plan?.pair?.gift)]) {
    if (gift) layers.push(exchangeLayer(gift));
  }
  if (isPlayerControlled(world.player) && !playerBowling() && !world.intent && world.player.route.length) {
    const point = world.player.route.at(-1);
    oval(ctx, point.x, point.y, 9, 4, '#eaf4fe', '#719fec', 1.6);
    oval(ctx, point.x, point.y, 3, 1.5, '#4984e5');
  }
  layers.sort((a, b) => a.depth - b.depth);
  for (const layer of layers) layer.paint();
  paintPropEffects(ctx);
  drawTags();
  positionMenu();
  positionObjectMenu();
}

function pointAt(event) {
  const bounds = canvas.getBoundingClientRect();
  return { x: (event.clientX - bounds.left) * ROOM.width / bounds.width, y: (event.clientY - bounds.top) * ROOM.height / bounds.height };
}

function targetAt(point) {
  const named = world.tags.find(({ x, y, width }) => Math.abs(point.x - x) <= width / 2 && Math.abs(point.y - y) < 10);
  if (named && named.actor !== world.player) return { actor: named.actor };
  for (const [kind, supply] of Object.entries(supplies)) {
    const object = objectOnSurface(kind);
    if (pointOnProp(point, kind, object)) return { supply: kind };
    if (supply.hit) {
      const [x, y, w, h] = supply.hit;
      if (point.x >= x && point.x <= x + w && point.y >= y && point.y <= y + h) return { supply: kind };
    }
  }
  const prop = propHit(point);
  if (prop && prop.kind !== 'chair') return { prop };
  const actors = world.actors.filter((actor) => actor !== world.player && !actor.hidden && pointOnActor(actor, point));
  actors.sort((a, b) => actorDrawDepth(b) - actorDrawDepth(a));
  for (const actor of actors) {
    if (prop && (seatedChair(actor) !== prop || actorDrawDepth(actor) < prop.y)) continue;
    const occluded = furniture.some(({ bounds: [x, y, w], depth }) =>
      depth > actor.y && point.x >= x && point.x <= x + w && point.y >= y && point.y <= y + (depth - y) * .66,
    );
    if (!occluded) return { actor };
  }
  if (prop) return { prop };
  return sofaAt(point) ? { sofa: true, x: point.x } : null;
}

let pendingGroundClick;
function cancelGroundClick() {
  clearTimeout(pendingGroundClick);
  pendingGroundClick = undefined;
}

function pointOnPlayer(point) {
  const actor = world.player;
  const badge = world.tags.find((tag) => tag.actor === actor);
  return (badge && Math.abs(point.x - badge.x) < badge.width / 2 && Math.abs(point.y - badge.y) < 10) ||
    pointOnActor(actor, point, 5);
}

function gotoGround(point) {
  closeMenu();
  world.intent = null;
  world.player.route = routeTo(world.player, point);
}

canvas.addEventListener('pointermove', (event) => {
  if(!world.player)return;
  world.pointer = pointAt(event);
  canvas.dataset.hit = String(playerBowling() ? world.bowling.phase === 'ready' && inBowlingLane(world.pointer)
    : world.aiming || Boolean(targetAt(world.pointer)));
});
canvas.addEventListener('pointerleave', () => { world.pointer = null; canvas.dataset.hit = 'false'; });
canvas.addEventListener('click', (event) => {
  if (!world.player || isBusy()) return;
  takePlayerControl();
  canvas.focus({ preventScroll: true });
  const point = pointAt(event);
  cancelGroundClick();
  if (playerBowling()) { pushBowling(point); return; }
  if (world.aiming) { throwProp(point); return; }
  if (event.detail > 1) return;
  const ownRest = world.player.furnitureRest;
  const target = targetAt(point);
  if (pointOnPlayer(point) && !(world.held && target?.actor)) {
    if (ownRest && !world.held) {
      approachObject(ownRest.item ? { item: ownRest.item } : { sofa: true, x: world.player.x });
      return;
    }
    if (world.held) return;
  }
  if (target?.actor) {
    if (world.menu === target.actor) closeMenu();
    else approachActor(target.actor);
  } else if (target) approachObject(target.prop ? { item: target.prop } : target);
  else if (world.held) {
    closeMenu();
    stopTravel();
    pendingGroundClick = setTimeout(() => {
      if (!isBusy() && !playerBowling() && !world.aiming) gotoGround(point);
    }, 260);
  } else gotoGround(point);
});
canvas.addEventListener('dblclick', (event) => {
  cancelGroundClick();
  if (!world.player || isBusy() || playerBowling()) return;
  takePlayerControl();
  const point = pointAt(event);
  const target = targetAt(point);
  if (world.held) {
    if (pointOnPlayer(point)) dropProp();
    else if (!target) throwProp(point);
  }
});
for (const button of menuActions) button.addEventListener('click', () => {
  takePlayerControl();
  interact(button.dataset.action);
});
document.querySelector('#menu-close').addEventListener('click', () => { takePlayerControl(); closeMenu(); });
document.addEventListener('keydown', ({ key, defaultPrevented }) => {
  if (key !== 'Escape' || defaultPrevented) return;
  if (world.menu || world.furnitureTarget || world.aiming || playerBowling()) takePlayerControl();
  cancelGroundClick();
  if (playerBowling()) exitBowling();
  if (world.intent?.kind === 'object-menu') stopTravel();
  world.aiming = false;
  closeMenu();
});
document.addEventListener('pointerdown', ({ target }) => {
  if (target !== canvas) {
    cancelGroundClick();
    if (!menu.contains(target) && !furnitureMenu.contains(target)) closeMenu();
  }
});
drinkButton.addEventListener('click', () => { takePlayerControl(); drinkCoffee(); });

function toggleAim() {
  closeMenu();
  stopTravel();
  world.aiming = !world.aiming;
  canvas.focus({ preventScroll: true });
}
canvas.addEventListener('keydown', (event) => {
  const key = event.key.toLowerCase();
  if (!world.player || playerBowling() || isBusy() || event.ctrlKey || event.altKey || event.metaKey) return;
  const offset = { w: [0, -48], a: [-48, 0], s: [0, 48], d: [48, 0],
    arrowup: [0, -48], arrowleft: [-48, 0], arrowdown: [0, 48], arrowright: [48, 0] }[key];
  if (offset && !world.aiming) {
    event.preventDefault();
    takePlayerControl();
    gotoGround({ x: world.player.x + offset[0], y: world.player.y + offset[1] });
  } else if ((key === 'f' || key === ' ') && world.held && !event.repeat) {
    event.preventDefault();
    takePlayerControl();
    toggleAim();
  } else if (key === 'e' && !world.aiming && !event.repeat) {
    takePlayerControl();
    const player = world.player;
    const candidates = world.actors.filter((actor) => actor !== player && !actor.hidden)
      .map((actor) => ({ actor, point: actor }));
    for (const prop of world.items) {
      if (prop.state === 'floor' && (!world.held || (world.held === 'can' && prop.kind === 'plant'))) {
        candidates.push({ prop, point: prop.approach ?? prop });
      }
    }
    for (const [supply, { approach }] of Object.entries(supplies)) {
      if (!world.held || supply === 'printer') candidates.push({ supply, point: approach });
    }
    candidates.sort((a, b) => distance(a.point, player) - distance(b.point, player));
    const near = candidates[0];
    if (!near || distance(near.point, player) > 65) tell('先靠近同事或道具。');
    else if (near.actor) approachActor(near.actor);
    else approachObject(near.prop ? { item: near.prop } : { supply: near.supply });
  }
});
function makeRoster() {
  people.replaceChildren();
  rows.clear();
  for (const { id, name, spriteKey } of world.actors) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'person';
    button.dataset.actor = id;
    const icon = new Image();
    icon.src = portraitFor(spriteKey);
    icon.alt = '';
    const description = document.createElement('span');
    const title = document.createElement('strong');
    const state = document.createElement('small');
    title.textContent = name;
    description.append(title, state);
    button.append(icon, description);
    button.addEventListener('click', () => {
      takePlayerControl();
      approachActor(world.actors.find((actor) => actor.id === id));
    });
    people.append(button);
    rows.set(id, { button, state });
  }
  ownRole.textContent=world.player?.name??'旁观';
  editBubbles.hidden = !world.player;
}

function fit() {
  const width = Math.max(1, Math.round(canvas.clientWidth * Math.min(devicePixelRatio, 2)));
  if (canvas.width !== width) {
    canvas.width = width;
    canvas.height = Math.round(width * ROOM.height / ROOM.width);
  }
  render();
}

let previous;
let nextCheckpoint;

function advanceRuntime(now, frameLimit) {
  // Discard time missed while the browser throttles callbacks.
  let remaining = clamp((now - previous) / 1000, 0, frameLimit);
  previous = now;
  while (remaining > .00001) {
    const step = Math.min(remaining, .032);
    update(step, false);
    remaining -= step;
  }
  if (now >= nextCheckpoint) {
    saveScene();
    nextCheckpoint = now + 4000;
  }
}

function syncOfficeVisibility() {
  if (!officeReady) return;
  previous = performance.now();
  if (document.hidden || !officeVisible) saveScene();
}

function tick(now) {
  if (!document.hidden && officeVisible) {
    advanceRuntime(now, .064);
    writePanel();
    render();
  }
  requestAnimationFrame(tick);
}

loadSprites().then(() => {
  initializeScene();
  makeRoster();
  closeMenu();
  writePanel();
  officeReady=true;
  if(pendingRoster)void useOfficeRoster(pendingRoster);
  if(window.parent!==window)window.parent.postMessage({type:'teammanager:office-ready'},location.origin);
  previous = performance.now();
  nextCheckpoint = previous + 4000;
  document.addEventListener('visibilitychange', syncOfficeVisibility);
  window.addEventListener('pagehide', saveScene);
  setInterval(() => { if (document.hidden || !officeVisible) advanceRuntime(performance.now(), .48); }, 450);
  new ResizeObserver(fit).observe(stage);
  requestAnimationFrame(tick);
}).catch((error) => {
  hint.textContent = '角色加载失败，请重新打开样板。';
  console.error(error);
});
