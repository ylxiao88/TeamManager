const bowlingLane = {
  x: 82, y: 456, width: 419, height: 96,
  stance: { x: 93, y: 488 }, launch: { x: 144, y: 505 }, actorLaunch: { x: 144, y: 493 },
  pins: [{ x: 331, y: 502 }, { x: 423, y: 480 }, { x: 423, y: 526 }],
};
const bowlUI = Object.fromEntries(['chair', 'actor', 'exit', 'score', 'status', 'lineup']
  .map((key) => [key, document.querySelector('#bowl-' + key)]));

function bowlingActive() {
  return Boolean(world.bowling && world.bowling.phase !== 'result');
}

function playerBowling() {
  return bowlingActive() && !world.bowling.automatic;
}

function bowlingInvolves(actor) {
  const round = world.bowling;
  return Boolean(bowlingActive() && (round.roster.includes(actor) || (round.host ?? world.player) === actor));
}

function inBowlingLane(point) {
  const { x, y, width, height } = bowlingLane;
  return point && point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height;
}

function syncBowlUI() {
  const round = world.bowling;
  const active = bowlingActive();
  const total = bowlingLane.pins.length;
  const hits = round?.scores.reduce((sum, score) => sum + score, 0) ?? 0;
  const roller = round?.roller?.name;
  const others = world.actors.length - Number(Boolean(world.player));
  const messages = {
    preparing: roller ? '滚球和球瓶角色正在球道就位。' : '正在搬椅子，同事准备就位。',
    ready: (roller ?? '椅子') + (round?.automatic ? '已就位。同事正在瞄准。' : '已就位。点击球道选方向并推出。'),
    rolling: (roller ?? '办公椅') + '在球道上滚动。',
    regrouping: '本球命中 ' + (round?.scores.at(-1) ?? 0) + ' 位，等同事缓一缓。',
    result: hits === total ? '全中！' : '本轮累计命中 ' + hits + ' 次。',
  };
  const score = (hits + (round?.hit?.size ?? 0)) + ' / ' + total;
  const status = messages[round?.phase] ?? (!world.player ? '绑定自己的角色后可开局。'
    : others >= total + 1 ? '推角色需要 1 位滚球和 3 位球瓶角色。'
      : '推角色需 4 位同事，推椅子需 3 位同事。');
  const names = round ? (roller ? '滚球 ' + roller + ' · ' : '') + '球瓶 ' + round.pins.map(({name})=>name).join('、')
    : '附近同事随机参加';
  if (bowlUI.status.textContent !== status) bowlUI.status.textContent = status;
  if (bowlUI.lineup.textContent !== names) bowlUI.lineup.textContent = names;
  if (bowlUI.score.value !== score) bowlUI.score.value = score;
  const blocked = playerBowling() || !world.player || isBusy();
  bowlUI.chair.disabled = blocked || others < total;
  bowlUI.actor.disabled = blocked || others < total + 1;
  bowlUI.exit.hidden = !round;
  bowlUI.exit.textContent = active ? '退出一轮' : '收起球道';
}

function releaseBowlActors(round) {
  for (const actor of round.roster) restoreStageActor(actor);
  if (round.automatic) restoreStageActor(round.host);
}

function releaseBowlChair(chair) {
  if (!chair) return;
  const carried = world.carrying === chair;
  if (carried || chair.carrier && chair.carrier === world.bowling?.host || chair.state === 'launcher' || chair.state === 'bowling') {
    landProp(chair, floorPoint(carried && world.player ? world.player : chair));
    if (carried) clearHands();
  }
}

function exitBowling() {
  const round = world.bowling;
  if (!round) return;
  if (round.phase !== 'result') {
    releaseBowlActors(round);
    releaseBowlChair(round.chair);
    if (!round.automatic) stopTravel();
  }
  world.bowling = null;
}

function walkBowl(actor, point) {
  actor.route = routeTo(actor, point);
}

function restoreBowlRound() {
  const round = world.bowling;
  if (round && (!(round.host ?? world.player) || (round.mode === 'actor' && (!round.roller || round.pins.length !== bowlingLane.pins.length)))) {
    exitBowling();
  }
}

function nearbyBowlers(serial, host, automatic) {
  const lane = bowlingLane;
  return world.actors.filter((actor) => actor !== host && !actor.kickRoll && !actor.dizzy &&
      (!automatic || canStage(actor)))
    .map((actor) => ({
      actor,
      gap: distance(actor, { x: clamp(actor.x, lane.x, lane.x + lane.width), y: clamp(actor.y, lane.y, lane.y + lane.height) }),
    }))
    .map(({ actor, gap }) => ({ actor, ticket: seededOfficeValue('bowl:' + serial + ':' + actor.id) ** (1 + gap / 150) }))
    .sort((a, b) => Number(canStage(b.actor)) - Number(canStage(a.actor)) || b.ticket - a.ticket)
    .map(({ actor }) => actor);
}

function startBowling(mode, host = world.player, automatic = false) {
  const membersNeeded = bowlingLane.pins.length + Number(mode === 'actor');
  if (!host || world.actors.length <= membersNeeded || (automatic ? bowlingActive() : playerBowling() || isBusy())) return false;
  if (!automatic) takePlayerControl();
  if (!automatic && world.held && world.held !== 'chair') { tell('先放下手里的物品，再开始保龄球。'); return false; }
  let chair = null;
  let playerPoint = bowlingLane.stance;
  if (mode === 'chair') {
    chair = automatic ? autonomousBowlChair(host) : world.carrying
      ?? world.items.find((item) => item.id === 'lane-chair' && item.state === 'floor')
      ?? world.items.find((item) => item.kind === 'chair' && item.state === 'floor' && item !== world.chair)
      ?? (world.chair.state === 'floor' ? world.chair : null);
    if (!chair) { if (!automatic) tell('办公椅正在使用，稍后再试。'); return false; }
    if (automatic || !world.carrying) playerPoint = propApproach(chair, host);
    if (!playerPoint) { if (!automatic) tell('这把椅子暂时拿不到，换个位置再试。'); return false; }
  }
  const roster = nearbyBowlers(world.bowlingSerial++, host, automatic).slice(0, membersNeeded);
  if (roster.length !== membersNeeded) return false;
  if (world.bowling) exitBowling();
  if (automatic) stageActor(host, '发起保龄球');
  else {
    if (mode === 'actor' && world.held === 'chair') dropProp();
    closeMenu();
    stopTravel();
    standFromFurniture(host);
    world.aiming = false;
    if (roster.some(autonomyInvolves)) endAutonomy();
    if (roster.some(officeInvolves)) releaseOffice();
  }
  const roller = mode === 'actor' ? roster[0] : null;
  const pins = mode === 'actor' ? roster.slice(1) : roster;
  world.bowling = {
    mode, chair, roster, pins, roller, playerPoint, host, automatic,
    scores: [], phase: 'preparing', deadline: world.time + 18,
  };
  walkBowl(host, playerPoint);
  for (const [index, actor] of pins.entries()) {
    stageActor(actor, '在保龄球道就位');
    walkBowl(actor, bowlingLane.pins[index]);
  }
  if (roller) {
    stageActor(roller, '等候滚球');
    walkBowl(roller, bowlingLane.actorLaunch);
  }
  markActivity('bowling');
  return true;
}

function autonomousBowlChair(host) {
  return world.items.find(item => item.id === 'lane-chair' && actorPropAvailable(host, item) && propApproach(item, host));
}

function bowlingAim(round, point) {
  const from = round.mode === 'chair' ? bowlingLane.launch : bowlingLane.actorLaunch;
  const x = 486;
  const slope = (point.y - from.y) / Math.max(65, point.x - from.x);
  return { x, y: clamp(from.y + (x - from.x) * slope, 465, 540) };
}

function pushBowling(point, automatic = false) {
  const round = world.bowling;
  if (round?.phase !== 'ready' || Boolean(round.automatic) !== automatic || !inBowlingLane(point)) return;
  const launcher = round.chair ?? round.roller;
  const origin = { x: launcher.x, y: launcher.y };
  const player = round.host ?? world.player;
  player.motion = { ...reply('', 'wave', '', 0, '', .95), span: .34, start: world.time, end: world.time + .45 };
  turn(player, 'right', world.time);
  if (round.mode === 'chair') round.chair.state = 'bowling';
  else launcher.eventLabel = '正在滚动';
  Object.assign(round, {
    phase: 'rolling', hit: new Set(), roll: { launcher, origin, goal: bowlingAim(round, point), start: world.time, span: round.chair ? 1.08 : 1.2 },
  });
}

function finishBowlBall(round) {
  if (round.chair) releaseBowlChair(round.chair);
  else {
    const roller = round.roll.launcher;
    roller.dizzy = { start: world.time, until: world.time + 1.65 };
    roller.eventLabel = '眩晕';
  }
  round.scores.push(round.hit.size);
  round.hit = null;
  round.roll = null;
  round.phase = 'regrouping';
  round.readyAt = Math.max(world.time + .85, ...round.roster.map((actor) => actor.dizzy?.until ?? 0));
}

function stepBowlRoll(round) {
  const { launcher } = round.roll;
  const from = { x: launcher.x, y: launcher.y };
  const done = advanceRoll(round.roll, launcher);
  for (const actor of round.pins) {
    if (round.hit.has(actor)) continue;
    const dx = launcher.x - from.x;
    const dy = launcher.y - from.y;
    const fraction = clamp(((actor.x - from.x) * dx + (actor.y - from.y) * dy) / Math.max(.01, dx * dx + dy * dy));
    if (distance(actor, { x: from.x + dx * fraction, y: from.y + dy * fraction }) > 28) continue;
    round.hit.add(actor);
    actor.eventLabel = '被撞倒';
    const point = floorPoint({ x: actor.x + 19, y: actor.y + (actor.y < launcher.y ? -17 : 17) });
    actor.knock = { start: world.time, end: world.time + .7, side: actor.y < launcher.y ? -1 : 1, from: { x: actor.x, y: actor.y }, point };
    actor.dizzy = { start: world.time + .42, until: world.time + 1.95 };
    speak(actor, ['哎哟！', '我滚得很有礼貌。', '这算工位搬迁吗？'][round.hit.size - 1], 1.12);
  }
  if (done) finishBowlBall(round);
}

function advanceRoll({ origin, goal, start, span }, object) {
  const elapsed = clamp((world.time - start) / span);
  const t = 1 - (1 - elapsed) ** 1.6;
  object.x = origin.x + (goal.x - origin.x) * t;
  object.y = origin.y + (goal.y - origin.y) * t;
  return elapsed === 1;
}

function prepareKickRoll(from, target, start) {
  const origin = { x: target.x, y: target.y };
  const angle = Math.atan2(target.y - from.y, target.x - from.x);
  let goal = origin;
  for (const offset of [0, -.32, .32, -.6, .6]) {
    const heading = angle + offset;
    let end = origin;
    for (let step = 5; step <= 100; step += 5) {
      const point = { x: origin.x + step * Math.cos(heading), y: origin.y + step * Math.sin(heading) };
      if (!canStand(point.x, point.y)) break;
      end = point;
    }
    if (distance(origin, end) > distance(origin, goal)) goal = end;
    if (distance(origin, goal) >= 70) break;
  }
  target.route = [];
  target.kickRoll = { origin, goal, start, span: .82, spin: Math.sign(goal.x - origin.x) || Math.sign(Math.cos(angle)) || 1 };
}

function stepKickRoll(actor) {
  const roll = actor.kickRoll;
  if (roll) {
    if (world.time < roll.start) return true;
    if (actor.eventLabel !== '正在滚动') {
      activity(actor, 'event');
      actor.seat = null;
      actor.eventLabel = '正在滚动';
    }
    if (advanceRoll(roll, actor)) {
      actor.kickRoll = null;
      actor.dizzy = { start: world.time, until: world.time + 1.65 };
      actor.eventLabel = '眩晕';
    }
    return true;
  }
  if (!actor.dizzy) return false;
  if (world.time < actor.dizzy.until) return true;
  restoreStageActor(actor);
  return false;
}

function bowlActorsReady(round) {
  const roller = round.roller;
  return round.pins.every((actor, index) => !actor.route.length && distance(actor, bowlingLane.pins[index]) <= 8) &&
    (!roller || (!roller.route.length && distance(roller, bowlingLane.actorLaunch) <= 8));
}

function stepBowling(dt) {
  const round = world.bowling;
  if (round?.automatic && round.phase === 'result' && world.time >= round.dismissAt) exitBowling();
  if (!bowlingActive()) return;
  const player = round.host ?? world.player;
  for (const actor of round.roster) {
    if (actor.dizzy && world.time >= actor.dizzy.until) {
      actor.dizzy = null;
      actor.eventLabel = '在保龄球道就位';
    }
    if (actor.knock) {
      const f = clamp((world.time - actor.knock.start) / .38);
      actor.x = actor.knock.from.x + (actor.knock.point.x - actor.knock.from.x) * f;
      actor.y = actor.knock.from.y + (actor.knock.point.y - actor.knock.from.y) * f;
      if (world.time >= actor.knock.end) actor.knock = null;
    } else if (actor.dizzy) actor.eventLabel = '眩晕';
    else move(actor, dt, 166);
  }
  if (round.phase === 'rolling') { stepBowlRoll(round); return; }
  if (round.phase === 'preparing') {
    if (world.time >= round.deadline) { exitBowling(); if (!round.automatic) tell('有同事没能走到球道，请重新开局。'); return; }
    if (risingFromFurniture(player)) return;
    move(player, dt, 206);
    if (player.route.length || distance(player, round.playerPoint) > 8) return;
    if (round.chair && round.chair.state !== 'launcher') {
      if (round.automatic ? round.chair.carrier !== player : world.carrying !== round.chair) {
        if (round.automatic) {
          if (!actorPropAvailable(player, round.chair)) { exitBowling(); return; }
          Object.assign(round.chair, { state: 'npc', carrier: player });
          notifyActorProp(round.chair);
        } else holdProp('chair', round.chair);
        round.playerPoint = bowlingLane.stance;
        walkBowl(player, round.playerPoint);
        return;
      }
      landProp(round.chair, bowlingLane.launch, false, 'back');
      round.chair.state = 'launcher';
      if (!round.automatic) clearHands();
    }
    if (!bowlActorsReady(round)) return;
    turn(player, 'right', world.time);
    for (const actor of round.pins) turn(actor, 'front', world.time);
    round.phase = 'ready';
    if (round.automatic) round.pushAt = world.time + .85;
  } else if (round.phase === 'ready' && round.automatic && world.time >= round.pushAt) {
    const aim = 493 + 22 * seededOfficeValue('autobowl:' + world.bowlingSerial);
    pushBowling({ x: 469, y: aim }, true);
  } else if (round.phase === 'regrouping' && world.time >= round.readyAt) {
    releaseBowlActors(round);
    round.phase = 'result';
    if (round.automatic) {
      round.dismissAt = world.time + 3;
      traceEvolution('participation', { kind: 'bowling', source: 'autonomous', actor: player.id, mode: round.mode, score: round.scores[0] });
    }
  }
}

function paintBowlingLane(ctx) {
  const lane = bowlingLane;
  const round = world.bowling;
  const active = Boolean(round);
  const x = lane.x, y = lane.y;
  rect(ctx, x + 2, y + 4, lane.width, lane.height, 11, '#74645320');
  rect(ctx, x, y, lane.width, lane.height, 11, active ? '#e6dac0' : '#e1d8c4', active ? '#9c7a51' : '#b6a58a', 1.4);
  rect(ctx, x + 6, y + 7, lane.width - 12, lane.height - 14, 7, '#f8ecd1', '#d9c29c', 1);
  for (let row = y + 25; row < y + lane.height - 7; row += 15) {
    poly(ctx, [[x+9,row],[x+lane.width-10,row]], null, '#d8bf984d', 1);
  }
  poly(ctx, [[127, y+8], [127, y+lane.height-8]], null, '#bc9567', 1.7);
  for (const p of lane.pins) oval(ctx, p.x, p.y, 17, 5, '#e7d3a7', '#c7a779', 1);
  if (!active) {
    textAt(ctx, '活动区  ·  保龄球', 238, y + 19, 14, '#886f52');
    return;
  }
  if (round.phase !== 'ready') return;
  const from = round.mode === 'chair' ? lane.launch : lane.actorLaunch;
  const goal = bowlingAim(round, inBowlingLane(world.pointer) ? world.pointer : { x: 486, y: 503 });
  ctx.save();
  ctx.setLineDash([8, 7]);
  poly(ctx, [[from.x, from.y], [goal.x, goal.y]], null, '#397bc2', 2.5);
  ctx.restore();
  oval(ctx, goal.x, goal.y, 9, 4, '#e8f4ff', '#397bc2', 1.5);
  textAt(ctx, '点击球道推出', 237, y + 14, 14, '#3267a3');
}

bowlUI.chair.addEventListener('click', () => startBowling('chair'));
bowlUI.actor.addEventListener('click', () => startBowling('actor'));
bowlUI.exit.addEventListener('click', () => { takePlayerControl(); exitBowling(); });
