const bowlExit = document.querySelector('#bowl-exit');
const bowlNote = document.querySelector('#bowling-note');
const bowlScore = document.querySelector('#bowling-score');
const bowlModeChair = document.querySelector('#bowl-mode-chair');
const bowlModeActor = document.querySelector('#bowl-mode-actor');
const bowlLineupNames = document.querySelector('#bowl-lineup-names');
const bowlChoose = document.querySelector('#bowl-choose');
const bowlRoster = document.querySelector('#bowl-roster');
const bowlRosterGrid = document.querySelector('#bowl-roster-grid');
const bowlRosterCount = document.querySelector('#bowl-roster-count');
const bowlRosterClear = document.querySelector('#bowl-roster-clear');
const maxBowlingActors = 3;
const bowlingReleaseDelay = 1.15;
let chosenBowlingActors = ['toothy-hamster', 'squishy-slime', 'one-eyed-dumpling'].map((id) =>
  avatarCatalog.findIndex((avatar) => avatar.id === id),
);
const bowlingLane = {
  x: 704, y: 385, width: 279, height: 155,
  stance: { x: 700, y: 467 }, launch: { x: 742, y: 472 }, endX: 969,
  pins: [{ x: 842, y: 472 }, { x: 918, y: 450 }, { x: 918, y: 494 }],
  queue: [{ x: 665, y: 430 }, { x: 663, y: 514 }],
};

function bowlingActive() {
  return Boolean(world.bowling && world.bowling.phase !== 'result');
}

function bowlingControls(actor) {
  const round = world.bowling;
  if (!bowlingActive()) return false;
  return (round.players.some((entry) => entry.actor === actor) && !round.hitActors.has(actor)) ||
    round.balls.slice(round.ballIndex).some((entry) => entry.actor === actor && entry.actor.activity.kind === 'bowling');
}

function activeBowlingActor(round) {
  return round?.balls[round.ballIndex]?.actor;
}

function bowlingActorRoll(actor) {
  const round = world.bowling;
  return round?.phase === 'rolling' && activeBowlingActor(round) === actor ? round.roll : null;
}

function bowlingOrigin(mode) {
  const { launch } = bowlingLane;
  return mode === 'actor' ? { x: launch.x, y: launch.y - chairFrontDepth } : launch;
}

function bowlingActorAtLaunch(actor) {
  const round = world.bowling;
  return round?.chair.state === 'launcher' && (round.phase === 'ready' || round.phase === 'preparing') &&
    activeBowlingActor(round) === actor && distance(actor, bowlingOrigin('actor')) < 3;
}

function inBowlingLane(point) {
  const { x, y, width, height } = bowlingLane;
  return point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height;
}

function updateBowlingCard() {
  const round = world.bowling;
  const phase = round?.phase;
  const hits = round?.hits ?? 0;
  const actor = activeBowlingActor(round);
  const gameLocked = bowlingActive();
  const lineup = gameLocked && round.mode === 'actor' ? round.balls.map(({ actor }) => actor) : selectedBowlingActors();
  const maxHits = bowlingLane.pins.length * Math.max(1, round?.balls.length ?? 0);
  bowlScore.value = hits + ' / ' + maxHits;
  bowlModeChair.disabled = bowlModeActor.disabled = !world.player || gameLocked;
  bowlExit.hidden = !round;
  bowlExit.textContent = phase === 'result' ? '收起球道' : '退出一轮';
  bowlChoose.disabled = !world.player || gameLocked;
  bowlLineupNames.textContent = lineup.map((role) => role.name).join('、') || '开局时自动选一位';
  bowlNote.textContent = {
    preparing: actor ? '第 ' + (round.ballIndex + 1) + ' 球，' + actor.name + '正在就位。' : '正在搬椅子，同事就位中。',
    ready: '稍后自动推出。鼠标移到球道可瞄准。',
    rolling: actor ? actor.name + '正在滚动。' : '椅子滚动中。',
    regrouping: '本球命中 ' + (round?.scores.at(-1) ?? 0) + ' 位，同事正在重新摆位。',
    result: hits === maxHits ? '全中！' : '本轮累计命中 ' + hits + ' 次。',
  }[phase] ?? '单击玩法即可开局。';
}

function selectedBowlingActors() {
  return chosenBowlingActors.map((index) => world.actors[index]).filter((actor) => actor && actor !== world.player);
}

function updateBowlingRoster() {
  for (const card of bowlRosterGrid.children) {
    const position = chosenBowlingActors.indexOf(Number(card.dataset.index));
    card.disabled = position < 0 && chosenBowlingActors.length === maxBowlingActors;
    card.setAttribute('aria-pressed', String(position >= 0));
    card.querySelector('small').textContent = position < 0 ? card.dataset.user : (position + 1) + ' · ' + card.dataset.user;
  }
  bowlRosterCount.value = '已选 ' + chosenBowlingActors.length + ' / ' + maxBowlingActors;
  bowlRosterClear.disabled = !chosenBowlingActors.length;
  updateBowlingCard();
}

function showBowlingRoster() {
  if (!world.player || bowlingActive()) return;
  bowlRosterGrid.replaceChildren();
  for (const actor of world.actors) {
    if (actor === world.player) continue;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'avatar-choice';
    card.dataset.index = actor.index;
    card.dataset.user = actor.userName;
    const image = new Image();
    image.src = profiles.get(actor.id);
    image.alt = '';
    const name = document.createElement('strong');
    name.textContent = actor.name;
    card.append(image, name, document.createElement('small'));
    card.addEventListener('click', () => {
      const position = chosenBowlingActors.indexOf(actor.index);
      if (position < 0) chosenBowlingActors.push(actor.index);
      else chosenBowlingActors.splice(position, 1);
      updateBowlingRoster();
    });
    bowlRosterGrid.append(card);
  }
  updateBowlingRoster();
  bowlRoster.showModal();
}

function selectBowlers(rollingActors) {
  const remaining = world.actors.filter((actor) => actor !== world.player && !actor.work && !rollingActors.includes(actor));
  const players = [];
  for (const point of bowlingLane.pins) {
    remaining.sort((a, b) => distance(a, point) - distance(b, point));
    const index = remaining.findIndex((actor) => distance(actor, point) < 2 || routeTo(actor, point).length);
    if (index < 0) return [];
    const [actor] = remaining.splice(index, 1);
    players.push({ actor, point, route: routeTo(actor, point) });
  }
  return players;
}

function placeParticipant(entry, point = entry.point) {
  const actor = entry.actor;
  entry.point = point;
  entry.route = routeTo(actor, point);
  actor.bubble = null;
  actor.reaction = 0;
  actor.expression = null;
  beginActivity(actor, 'bowling', Infinity);
}

function startBowling(mode) {
  if (!world.player || bowlingActive()) return;
  const player = world.player;
  if (player.held && player.held.type !== 'chair') {
    notify('先放下手里的道具，再开始保龄球。');
    return;
  }
  const chairs = world.items.filter((item) => item.type === 'chair' && item.state === 'floor' && !item.workOwner);
  chairs.sort((a, b) => Number(b.bowlingRack) - Number(a.bowlingRack) || distance(a, player) - distance(b, player));
  const chair = player.held ?? chairs[0];
  if (!chair) {
    notify('现在没有空闲办公椅，等一会儿再试。');
    return;
  }
  const rollingActors = mode === 'actor' ? selectedBowlingActors() : [];
  if (mode === 'actor' && !rollingActors.length) {
    const fallback = world.actors.find((actor) => actor !== player && !actor.work);
    if (!fallback) return;
    rollingActors.push(fallback);
  }
  const players = selectBowlers(rollingActors);
  if (players.length < bowlingLane.pins.length) {
    notify('这轮还缺同事，稍后再试。');
    return;
  }
  clearGesture();
  closeSocial();
  keys.clear();
  world.aiming = false;
  world.intent = null;
  world.route = [];
  world.target = null;
  const balls = rollingActors.map((actor, index) => ({ actor, point: index ? bowlingLane.queue[index - 1] : bowlingOrigin(mode) }));
  world.bowling = {
    chair, players, balls, mode, ballIndex: 0, phase: 'preparing', until: world.time + 16,
    hits: 0, scores: [], hitActors: new Set(), walkingToLane: false,
  };
  for (const entry of [...players, ...balls]) {
    releaseWork(entry.actor);
    placeParticipant(entry);
  }
  if (!player.held) startInteraction({ kind: 'item', target: chair });
  updateBowlingCard();
  updateTools();
  focusGame();
}

function bowlingAim(mode, pointer) {
  const { endX, launch } = bowlingLane;
  if (!pointer || !inBowlingLane(pointer)) return { x: endX, y: launch.y };
  const from = bowlingOrigin(mode);
  const slope = (pointer.y - from.y) / Math.max(70, pointer.x - from.x);
  return { x: endX, y: Math.max(415, Math.min(529, from.y + (endX - from.x) * slope)) };
}

function pushBowlingBall(round) {
  const player = world.player;
  if (round.chair.state !== 'launcher') return;
  const actor = activeBowlingActor(round);
  const from = bowlingOrigin(round.mode);
  const to = bowlingAim(round.mode, world.pointer);
  const projectile = actor ?? round.chair;
  [projectile.x, projectile.y] = [from.x, from.y];
  if (!actor) round.chair.state = 'rolling';
  round.roll = { from, to, age: 0, distance: 0, hits: 0 };
  round.phase = 'rolling';
  player.facing = 1;
  player.gesture = .6;
  express(player, 'excited', .8);
  updateBowlingCard();
  updateTools();
}

function parkBowlingChair(chair) {
  if (chair.state !== 'rolling' && chair.state !== 'launcher') return;
  if (!freeForItem(chair.x, chair.y, chair)) {
    const cell = nearestCell(chair, (point) => freeForItem(point.x, point.y, chair));
    if (cell) [chair.x, chair.y] = [cell.x, cell.y];
  }
  chair.state = 'floor';
}

function releaseBowlers(round) {
  for (const { actor } of [...round.players, ...round.balls]) {
    if (actor.activity.kind === 'bowling') beginActivity(actor, 'idle', 2.4);
  }
}

function exitBowling() {
  const round = world.bowling;
  if (!round) return;
  parkBowlingChair(round.chair);
  releaseBowlers(round);
  world.bowling = null;
  if (round.phase !== 'result') {
    world.route = [];
    world.target = null;
    world.intent = null;
  }
  updateBowlingCard();
  updateTools();
  focusGame();
}

function hitsPath(actor, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((actor.x - a.x) * dx + (actor.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(actor.x - (a.x + dx * t), actor.y - (a.y + dy * t)) <= 27;
}

function prepareBowling(round, dt) {
  const player = world.player;
  const waiting = [...round.players, ...round.balls.slice(round.ballIndex)];
  for (const entry of waiting) {
    const step = entry.route[0];
    if (!step) { entry.actor.moving = false; continue; }
    follow(entry.actor, step, 119, dt);
    if (distance(entry.actor, step) < 1) entry.route.shift();
  }
  if (player.held === round.chair && !round.walkingToLane) {
    round.walkingToLane = true;
    world.route = routeTo(player, bowlingLane.stance);
    world.target = world.route.at(-1) ?? null;
  }
  const atStance = distance(player, bowlingLane.stance) < 5;
  if (atStance && player.held === round.chair) {
    Object.assign(round.chair, { x: bowlingLane.launch.x, y: bowlingLane.launch.y, state: 'launcher' });
    player.held = null;
    updateTools();
  }
  if (round.chair.state === 'launcher' && atStance && waiting.every(({ actor, point }) => distance(actor, point) < 3)) {
    world.route = [];
    world.target = null;
    round.phase = 'ready';
    round.releaseAt = world.time + bowlingReleaseDelay;
    updateBowlingCard();
  } else if (world.time > round.until) {
    exitBowling();
    notify('球道准备超时，可以重新开始一轮。');
  }
}

function readyNextBowlingActor(round) {
  round.ballIndex++;
  round.hitActors.clear();
  for (const entry of round.players) placeParticipant(entry);
  placeParticipant(round.balls[round.ballIndex], bowlingOrigin(round.mode));
  round.until = world.time + 12;
  round.phase = 'preparing';
  updateBowlingCard();
}

function finishBowlingRoll(round) {
  const actor = activeBowlingActor(round);
  round.scores.push(round.roll.hits);
  if (actor) {
    const finish = { x: 925 - round.ballIndex * 38, y: 560 };
    if (!planWalk(actor, finish, 'idle')) beginActivity(actor, 'idle', 2);
    express(actor, 'surprised', .6);
    actor.bubble = {
      text: actor.id === 'squishy-slime' ? '噗叽！' : actor.id === 'one-eyed-dumpling' ? '有点晕。' : '滚完啦！',
      until: world.time + 1.6,
    };
    if (round.ballIndex + 1 < round.balls.length) {
      round.phase = 'regrouping';
      round.resumeAt = world.time + .82;
      updateBowlingCard();
      return;
    }
  }
  parkBowlingChair(round.chair);
  releaseBowlers(round);
  round.phase = 'result';
  updateBowlingCard();
  updateTools();
  notify('本轮累计命中 ' + round.hits + ' 次。');
}

function updateBowling(dt) {
  if (!bowlingActive()) return;
  const round = world.bowling;
  if (round.phase === 'preparing') {
    prepareBowling(round, dt);
    return;
  }
  if (round.phase === 'ready') {
    if (world.time >= round.releaseAt) pushBowlingBall(round);
    return;
  }
  if (round.phase === 'regrouping') {
    if (world.time >= round.resumeAt) readyNextBowlingActor(round);
    return;
  }
  if (round.phase !== 'rolling') return;
  const projectile = activeBowlingActor(round) ?? round.chair;
  const { roll } = round;
  const previous = { x: projectile.x, y: projectile.y };
  roll.age += dt;
  const progress = Math.min(1, roll.age / 1.05);
  const t = 1 - (1 - progress) ** 1.7;
  projectile.x = roll.from.x + (roll.to.x - roll.from.x) * t;
  projectile.y = roll.from.y + (roll.to.y - roll.from.y) * t;
  roll.distance = distance(roll.from, projectile);
  for (const actor of world.actors) {
    if (actor === world.player || round.balls.some((entry) => entry.actor === actor) ||
        round.hitActors.has(actor) || !hitsPath(actor, previous, projectile)) continue;
    round.hitActors.add(actor);
    if (round.players.some((entry) => entry.actor === actor)) {
      round.hits++;
      round.roll.hits++;
    }
    react(actor, { x: previous.x - 10, y: previous.y }, .82);
    express(actor, 'tumbled', 1.15);
    actor.bubble = { text: actor.id === 'blank-duck' ? '嘎！' : '哎哟！', until: world.time + 1.5 };
    world.effects.push({ x: actor.x, y: actor.y, age: 0, color: '#8db9ff', text: '砰！' });
    updateBowlingCard();
  }
  if (progress === 1) finishBowlingRoll(round);
}

function drawBowlingLane(ctx, round, pointer) {
  if (!round) return;
  const { x, y, width, height, launch, endX } = bowlingLane;
  rounded(ctx, x, y, width, height, 13, '#e7edfaff', '#8db1e3', 1.8);
  for (const laneY of [y + 15, y + height - 15]) {
    line(ctx, [[x + 16, laneY], [x + width - 16, laneY]], '#bbd0eb', 1.2);
  }
  line(ctx, [[launch.x, y + 16], [launch.x, y + height - 16]], '#8db1e3', 2);
  line(ctx, [[endX, y + 16], [endX, y + height - 16]], '#8db1e3', 2);
  label(ctx, round.mode === 'actor' ? '滚球起点' : '推椅起点', x + 45, y + height - 14, 13, '#476eaa');
  if (round.mode === 'actor') {
    for (const { point } of round.balls.slice(round.ballIndex + 1)) {
      if (round.phase !== 'result') oval(ctx, point.x, point.y, 19, 7, '#e5edfb', '#a7bfdc', 1.3);
    }
  }
  for (const [index, { point, actor }] of round.players.entries()) {
    const hit = round.hitActors.has(actor);
    oval(ctx, point.x, point.y, 19, 8, hit ? '#dae9ec' : '#cfe3ff', hit ? '#8bb2be' : '#8ab1ee', 1.5);
    label(ctx, String(index + 1), point.x, point.y + 13, 12, '#527eb6');
  }
  if (round.phase === 'ready') {
    const from = bowlingOrigin(round.mode);
    const aim = bowlingAim(round.mode, pointer);
    ctx.save();
    ctx.setLineDash([5, 5]);
    line(ctx, [[from.x, from.y], [aim.x, aim.y]], '#3478f6', 2.7);
    ctx.restore();
    oval(ctx, aim.x, aim.y, 10, 6, '#edf5ff', '#3478f6', 1.5);
  }
}

bowlExit.addEventListener('click', exitBowling);
bowlModeChair.addEventListener('click', () => startBowling('chair'));
bowlModeActor.addEventListener('click', () => startBowling('actor'));
bowlChoose.addEventListener('click', showBowlingRoster);
document.querySelector('#bowl-roster-close').addEventListener('click', () => bowlRoster.close());
bowlRosterClear.addEventListener('click', () => {
  chosenBowlingActors = [];
  updateBowlingRoster();
});
