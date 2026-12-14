const autonomyOrder = ['note', 'invite'];
const familiarGreetingLine = '今天我先来打招呼。';
const noteTray = { x: 503, y: 280 };
const activityFor = {
  'go-note': '找便签', 'pick-note': '捡便签', 'back-note': '带回便签', sort: '整理便签',
  'go-coffee': '去咖啡角', brew: '冲咖啡', deliver: '送咖啡', invite: '去邀击掌',
  sip: '喝咖啡',
  wait: '等对方伸手', react: '正在互动', 'go-greet': '来打招呼', greeting: '主动招呼',
};

function available(actor) {
  return actor && !isPlayerControlled(actor) && actor !== world.intent?.recipient && actor !== world.menu && !actor.motion &&
    !actor.kickRoll && !actor.dizzy && !actor.received?.prop &&
    !officeInvolves(actor) && !bowlingInvolves(actor) && !isPlanning(actor) &&
    ['daydream', 'shy', 'tidy', 'curious', 'lounge', 'idle'].includes(actor.activity);
}

function autonomyInvolves(actor) {
  const job = world.autonomy.job;
  return job && (job.actor === actor || job.target === actor);
}

function endAutonomy(recent) {
  const job = world.autonomy.job;
  if (!job) return;
  job.actor.route = [];
  job.actor.moving = false;
  if (job.kind === 'note' && !recent && world.autonomy.note?.status !== 'table')
    world.autonomy.note = { status: 'floor', ...looseNote };
  world.autonomy.job = null;
  world.autonomy.startAt = world.time + (recent ? 3.7 : 2.8);
  if (job.kind === 'coffee') {
    restoreStageActor(job.actor);
    finishEvolution('coffee', Boolean(recent));
    if (recent) {
      recordExperience('coffee', 'autonomous', [job.actor, job.target], job.target ? 'share' : 'drink');
      traceEvolution('participation', { kind: 'coffee', source: 'autonomous', actors: [job.actor.id, job.target?.id].filter(Boolean) });
    }
  }
  if (recent) {
    world.recent = { message: recent, until: world.time + 4.5 };
    world.autonomy.finished[job.kind]++;
    const watcher = world.actors.find((actor) => actor.avatarId === 'crooked-cat' && !isPlayerControlled(actor) && actor !== job.actor);
    if (watcher && distance(watcher, job.actor) < 345) queueThought(watcher, 'event', 1.4);
  }
}

function yieldAutonomy(actor) {
  if (!autonomyInvolves(actor)) return true;
  if (['react', 'greeting'].includes(world.autonomy.job.phase)) {
    tell(actor.name + '正和同事互动，马上就好。');
    return false;
  }
  endAutonomy();
  return true;
}

function beginFamiliarGreeting() {
  const auto = world.autonomy;
  const player = world.player;
  if (!isPlayerControlled(player) || world.growth.bond < 3 || world.time < auto.familiarAt || player.route.length ||
      world.menu || world.furnitureTarget || world.intent || isBusy()) return false;
  const actor = firstArchetype('awkward-axolotl');
  if (!available(actor)) return false;
  const point = findApproach(player, actor);
  const job = { actor, target: player, kind: 'familiar', end: world.time + 13, playerAt: { x: player.x, y: player.y } };
  if (!point || !routeJob(job, 'go-greet', point)) return false;
  auto.familiarAt = world.time + (activityBonus('familiar') > 0 ? 39 : 57);
  auto.job = job;
  queueThought(actor, 'growth', .1, 3);
  return true;
}

function routeJob(job, phase, point) {
  const route = routeTo(job.actor, point);
  if (!route.length || distance(route.at(-1), point) > 5) return false;
  job.phase = phase;
  job.point = point;
  job.actor.route = route;
  return true;
}

function targetJob(job, phase) {
  if (job.kind === 'coffee') {
    const ranked = coffeePartners(job.actor);
    for (const { actor, experience, proximity } of ranked) {
      const point = findApproach(actor, job.actor);
      if (!point || !routeJob(job, phase, point)) continue;
      job.target = actor;
      job.partnerAt = { x: actor.x, y: actor.y };
      actor.route = [];
      actor.moving = false;
      traceEvolution('invitation', {
        kind: 'coffee', source: 'autonomous', actor: job.actor.id, partners: [actor.id],
        experience, proximity, alternatives: ranked.slice(0, 4).map((entry) =>
          ({ actor: entry.actor.id, experience: entry.experience, proximity: entry.proximity, score: entry.score })),
      });
      if (experience.weight > 0) {
        world.evolution.summary = job.actor.name + '给' + actor.name + '送咖啡，记得之前有过咖啡往来。';
      }
      return true;
    }
    return false;
  }
  const candidates = world.actors.filter((actor) => actor !== job.actor && available(actor));
  candidates.sort((a, b) => distance(job.actor, a) - distance(job.actor, b));
  for (const target of candidates) {
    const point = findApproach(target, job.actor);
    if (!point || !routeJob(job, phase, point)) continue;
    job.target = target;
    target.route = [];
    target.moving = false;
    return true;
  }
  return false;
}

function startAutonomy(kind, chosenActor) {
  const pool = kind === 'note' ? ['toothy-hamster']
    : ['three-eyed-fuzz', 'awkward-axolotl', 'blank-duck', 'toothy-hamster'];
  const actor = chosenActor ?? orderedArchetypes(pool).find(available);
  if (!actor) return false;
  const job = { actor, kind, end: world.time + 23, item: null };
  if (kind === 'note') {
    if (!routeJob(job, 'go-note', looseNote)) return false;
    world.autonomy.note = { status: 'floor', ...looseNote };
    queueThought(actor, 'note', 0, 2);
  } else if (kind === 'coffee') {
    if (!routeJob(job, 'go-coffee', supplies.coffee.approach)) return false;
    const route = actor.route;
    stageActor(actor);
    actor.route = route;
    queueThought(actor, 'give', 0, 2);
  } else {
    if (!targetJob(job, 'invite')) return false;
    queueThought(actor, 'invite', 0, 2);
  }
  actor.moving = false;
  world.autonomy.job = job;
  return true;
}

function waitAtJob(job, phase, seconds) {
  job.phase = phase;
  job.nextAt = world.time + seconds;
}

function sipCoffee(job) {
  job.target = null;
  job.point = null;
  job.actor.route = [];
  job.actor.moving = false;
  job.item = null;
  const until = beginCoffeeSip(job.actor);
  waitAtJob(job, 'sip', until - world.time);
}

function stepAutonomy(dt) {
  const auto = world.autonomy;
  const job = auto.job;
  if (!job) {
    if (world.time < auto.startAt || playerBowling()) return;
    if (beginFamiliarGreeting()) return;
    const next = auto.index++ % autonomyOrder.length;
    const order = [autonomyOrder[next], autonomyOrder[1-next]].sort((a,b) => activityBonus(b)-activityBonus(a));
    if (!order.some(kind => startAutonomy(kind))) auto.startAt = world.time + 1.5;
    return;
  }
  const { actor, target, phase } = job;
  if (job.kind === 'coffee' && isPlayerControlled(target) && ['deliver', 'wait'].includes(phase) &&
      (target.route.length || world.menu || world.furnitureTarget || world.intent || isBusy() || distance(target, job.partnerAt) > 13)) {
    sipCoffee(job);
    return;
  }
  if (phase === 'go-greet' && (!isPlayerControlled(target) || target.route.length || world.intent || world.menu || world.furnitureTarget ||
      distance(target, job.playerAt) > 20)) {
    endAutonomy();
    return;
  }
  if (phase === 'react') {
    finishGift(job.pair);
    if (world.time < job.pair.end) return;
    const { action } = job.pair;
    finishPair(job.pair, 'autonomous');
    endAutonomy(action === 'give' ? actor.name + '给' + target.name + '送了杯咖啡。' : actor.name + '主动和' + target.name + '击了掌。');
    return;
  }
  if (world.time > job.end) { endAutonomy(); return; }
  if (actor.route.length) {
    move(actor, dt, job.item ? 101 : 116);
    return;
  }
  if (job.point && distance(actor, job.point) > 6) { endAutonomy(); return; }
  if (job.nextAt > world.time) return;
  switch (phase) {
    case 'go-note':
      waitAtJob(job, 'pick-note', .42);
      break;
    case 'pick-note':
      job.item = 'note';
      auto.note = null;
      if (!routeJob(job, 'back-note', { x: 421, y: 349 })) endAutonomy();
      break;
    case 'back-note':
      turn(actor, 'back', world.time);
      waitAtJob(job, 'sort', .66);
      break;
    case 'sort':
      auto.note = { status: 'table', ...noteTray };
      queueThought(actor, 'note', .2, 2);
      endAutonomy(actor.name + '捡起便签，拍齐后放回了工位。');
      break;
    case 'go-coffee':
      turn(actor, 'back', world.time);
      traceEvolution('visit', { kind: 'coffee', source: 'autonomous', actor: actor.id, x: actor.x, y: actor.y });
      waitAtJob(job, 'brew', .64);
      break;
    case 'brew':
      job.item = 'coffee';
      if (!targetJob(job, 'deliver')) sipCoffee(job);
      break;
    case 'sip':
      endAutonomy(actor.name + '在咖啡角喝了杯咖啡。');
      break;
    case 'deliver':
    case 'invite':
      turn(actor, direction(actor, target), world.time);
      waitAtJob(job, 'wait', phase === 'invite' ? .56 : .26);
      break;
    case 'wait':
      job.phase = 'react';
      job.pair = playPair(actor, target, job.kind === 'coffee' ? 'give' : 'highfive', job.item);
      job.item = null;
      break;
    case 'go-greet':
      turn(actor, direction(actor, target), world.time);
      actor.motion = { ...reply('inspect','wave','亲近',.26,'',.72), start: world.time, end: world.time + 1.35 };
      actor.bubble = { text: pickPopupLine(actor, 'greet', 'start') ?? familiarGreetingLine, start: world.time + .35, end: world.time + 1.8 };
      waitAtJob(job, 'greeting', 1.35);
      break;
    case 'greeting':
      endAutonomy(actor.name + '主动来打了招呼。');
      break;
  }
}
