const hidingSpots = [
  { name: '矮柜旁', hide: { x: 94, y: 320 }, seek: { x: 139, y: 348 } },
  { name: '打印机后', hide: { x: 566, y: 393 }, seek: { x: 614, y: 393 } },
  { name: '窗边工位外侧', hide: { x: 541, y: 199 }, seek: { x: 513, y: 183 } },
  { name: '会议区后侧', hide: { x: 685, y: 194 }, seek: { x: 652, y: 184 } },
  { name: '沙发靠窗一端', hide: { x: 961, y: 253 }, seek: { x: 978, y: 274 } },
  { name: '咖啡吧外侧', hide: { x: 820, y: 389 }, seek: { x: 820, y: 431 } },
  { name: '休息区长凳旁', hide: { x: 702, y: 421 }, seek: { x: 666, y: 417 } },
  { name: '角落盆栽旁', hide: { x: 954, y: 506 }, seek: { x: 900, y: 506 } },
];
const hideStart = { x: 396, y: 402 };
const officeLabels = {
  meeting: '开会', phone: '玩手机', water: '浇水', hide: '躲猫猫',
};

function officeInvolves(actor) {
  return Boolean(world.office?.event?.actors.includes(actor));
}

function stageActor(actor, label) {
  yieldActorPlan(actor);
  placeReceivedProp(actor);
  actor.route = [];
  actor.moving = false;
  if (world.chair.carrier === actor) landProp(world.chair, floorPoint(actor));
  if (actor.activity === 'sleeping') rememberSeat(actor, true);
  if (world.thought?.actor === actor) world.thought = null;
  activity(actor, 'event');
  actor.eventLabel = label;
}

function restoreStageActor(actor) {
  Object.assign(actor, {
    hidden: false, eventLabel: null, eventProp: null, meetingSeat: null, knock: null, dizzy: null, kickRoll: null,
    route: [], moving: false, bubble: null, motion: null,
  });
  if (actor.guest || isPlayerControlled(actor)) return;
  const state = regularActivity(actor);
  if (state === 'fetch') activity(actor, state, .55);
  else if (state === 'sleeping') activity(actor, 'lounge', 1.2);
  else {
    activity(actor, state);
    if (state === 'daydream') actor.napAt = world.time + 16;
    actor.route = routeTo(actor, actor.home);
  }
}

function speak(actor, message, span = 1.8) {
  actor.bubble = { text: message, start: world.time, end: world.time + span };
}

function releaseOffice(message) {
  const event = world.office.event;
  if (!event) return;
  for (const actor of event.actors) restoreStageActor(actor);
  if (world.watering && event.actors.includes(world.watering.actor)) world.watering = null;
  world.office.event = null;
  world.office.next = world.time + (message ? 1.45 : 2.8);
  if (event.kind === 'water' || (event.kind === 'hide' && !event.organizer)) {
    finishEvolution(event.kind, Boolean(message));
  }
  if (message) {
    world.office.finished[event.kind]++;
    world.recent = { message, until: world.time + 5 };
    if (event.kind === 'hide') {
      const source = event.organizer ? 'player' : 'autonomous';
      recordExperience('hide', source, [...event.actors, event.organizer], 'round');
      traceEvolution('participation', { kind: 'hide', source, actors: event.actors.map(({ id }) => id) });
    }
  }
}

function yieldOffice(actor) {
  if (officeInvolves(actor)) releaseOffice();
}

function canStage(actor) {
  return !actor.guest && !isPlayerControlled(actor) && !actor.motion && actor !== world.menu && actor !== world.intent?.recipient &&
    !actor.kickRoll && !actor.dizzy && !actor.received?.prop &&
    !autonomyInvolves(actor) && !officeInvolves(actor) && !bowlingInvolves(actor) && !isPlanning(actor) &&
    !risingFromFurniture(actor) && !['sleeping', 'waking', 'carry-chair', 'sit'].includes(actor.activity);
}

function officeRoute(event, actor, point) {
  const route = routeTo(actor, point);
  if (!route.length || distance(route.at(-1), point) > 2) return false;
  actor.route = route;
  event.destinations.set(actor, point);
  return true;
}

function meetingChairFor(actor) {
  const chair = actor.meetingSeat?.chair;
  return chair && world.items.find((item) => item.id === chair.id && item.state === 'floor' && distance(item, chair) < 5);
}

function meetingDue() {
  return activityReady('meeting') && activityShare('meeting') < activityTargets.meeting && world.actors.length >= 2;
}

function startOffice(kind, selected, organizer = null) {
  const orders = {
    meeting: ['crooked-cat', 'toothy-hamster', 'awkward-axolotl', 'blank-duck'],
    phone: ['blank-duck', 'lazy-seal', 'awkward-axolotl'],
  };
  const chairInUse = world.player?.furnitureRest?.item ?? (world.intent?.kind === 'sit' ? world.intent.prop : null);
  const seats = meetingSeats.filter(({ chair }) => chair.id !== chairInUse?.id || distance(chair, chairInUse) >= 5);
  const capacity = kind === 'meeting' ? seats.length : 1;
  const actors = selected ?? orderedArchetypes(orders[kind]).filter(canStage).slice(0, capacity);
  const required = kind === 'meeting' ? 2 : kind === 'hide' ? 3 : 1;
  if (actors.length < required || !actors.every(canStage)) return false;
  const event = { kind, actors, organizer, seats, destinations: new Map(), phase: 'travel', deadline: world.time + 22, next: 0, index: 0 };
  if (kind === 'hide') {
    const round = world.office.hideRound = (world.office.hideRound ?? 0) + 1;
    event.hidingSpots = hidingSpots
      .map((spot) => ({ spot, order: seededOfficeValue('hide-spot:' + round + ':' + spot.name) }))
      .sort((a, b) => a.order - b.order)
      .slice(0, actors.length - 1)
      .map(({ spot }) => spot);
  }
  world.office.event = event;
  for (const actor of actors) stageActor(actor, officeLabels[kind]);
  const points = kind === 'meeting' ? seats : kind === 'phone' ? [{ x: 750, y: 467 }]
    : kind === 'water' ? [supplies.can.approach] : [hideStart, ...event.hidingSpots.map(({ hide }) => hide)];
  if (!actors.every((actor, index) => officeRoute(event, actor, points[index]))) { releaseOffice(); return false; }
  markActivity(kind);
  if (kind === 'hide') speak(actors[0], officeLine(actors[0],'hide') ?? '一、二、三……我数得很慢哦。', 2.6);
  if (kind === 'water') speak(actors[0], officeLine(actors[0],'water') ?? '轮到绿叶喝水了。');
  return true;
}

function routeToDryPlant(event, candidates) {
  const actor = event.actors[0];
  const plant = candidates.find((item) => {
    const point = propApproach(item, actor);
    return point && officeRoute(event, actor, point);
  });
  if (!plant) return false;
  const previous = event.plant;
  const plantAt = { x: plant.x, y: plant.y };
  if (previous) world.evolution.summary = actor.name + '根据盆栽的现位置重新找路。';
  traceEvolution(previous ? 'retarget' : 'plant-target', {
    kind: 'water', actor: actor.id, plant: plant.id, to: plantAt,
    ...(previous ? { previous: previous.id, from: event.plantAt } : {}),
  });
  Object.assign(event, { plant, plantAt, wateredAt: plant.wateredAt, plantWait: null, phase: 'take-can' });
  return true;
}

function refreshWaterRoute(event) {
  const { plant, plantAt, actors } = event;
  const taken = plant.state !== 'floor' || world.intent?.prop === plant && world.intent.kind !== 'water';
  if (!taken && distance(plant, plantAt) <= 2 && plant.wateredAt === event.wateredAt && !event.plantWait) return true;
  actors[0].route = [];
  actors[0].moving = false;
  event.plantWait ??= world.time + 4.5;
  if (taken && world.time < event.plantWait) return false;
  const dry = dryPlants(actors[0]).map(({ item }) => item);
  const candidates = dry.includes(plant) ? [plant, ...dry.filter((item) => item !== plant)] : dry;
  if (!routeToDryPlant(event, candidates)) { releaseOffice(); return false; }
  return true;
}

function stepOffice(dt) {
  const office = world.office;
  const event = office.event;
  if (!event) {
    if (world.time < office.next || playerBowling()) return;
    const options = meetingDue() ? ['meeting'] : ['phone', 'meeting']
      .sort((a, b) => activityBonus(b) - activityBonus(a));
    if (!options.some(kind => activityReady(kind) && startOffice(kind))) office.next = world.time + 1.7;
    return;
  }
  const { actors, kind, phase } = event;
  const [lead] = actors;
  if (world.time > event.deadline) { releaseOffice(); return; }
  if (kind === 'water' && phase === 'take-can' && !refreshWaterRoute(event)) return;
  for (const actor of actors) move(actor, dt, kind === 'hide' ? 143 : 119);
  if (kind === 'hide' && phase === 'travel') {
    for (const actor of actors.slice(1)) {
      if (!actor.route.length && distance(actor, event.destinations.get(actor)) < 7) {
        actor.hidden = true;
        actor.eventLabel = '藏好了';
      }
    }
  }
  if (actors.some((actor) => actor.route.length) || event.next > world.time) return;
  if ([...event.destinations].some(([actor, point]) => distance(actor, point) > 7)) { releaseOffice(); return; }
  if (kind === 'meeting') {
    const lines = ['先说重点，咖啡算不算预算？', '我给这个话题整理了三页。', '我点头了，算一次表决。', '嘎，开完可以去喝咖啡吗？'];
    if (event.index >= actors.length) { releaseOffice(actors.map(({ name }) => name).join('、') + '围桌开了个短会。'); return; }
    for (const [index, actor] of actors.entries()) {
      if (phase === 'travel') {
        actor.meetingSeat = event.seats[index];
        actor.meetingSeatedAt = world.time;
      }
      turn(actor, meetingChairFor(actor)?.facing ?? direction(actor, { x: 608, y: 250 }), world.time);
    }
    event.phase = 'discussing';
    const speaker = actors[event.index];
    const inward = direction(speaker, { x: 608, y: 250 });
    if (inward === 'back') turn(speaker, event.index ? 'left' : 'right', world.time);
    speak(speaker, officeLine(speaker,'meeting') ?? lines[event.index], 2.15);
    event.index++;
    speaker.motion = { ...reply('', 'nod', '', .12, ''), start: world.time, end: world.time + 1.35 };
    event.next = world.time + 2.28;
  } else if (kind === 'phone') {
    if (phase === 'scrolling') { releaseOffice(lead.name + '靠在休息区刷了一会儿手机。'); return; }
    turn(lead, 'front', world.time);
    lead.eventProp = 'phone';
    speak(lead, officeLine(lead,'phone') ?? '再划一下就收，真的。', 2.6);
    Object.assign(event, { phase: 'scrolling', next: world.time + 4.2 });
  } else if (kind === 'water') {
    if (phase === 'pour') { releaseOffice(lead.name + '给盆栽浇了水。'); return; }
    if (phase === 'travel') {
      if (!routeToDryPlant(event, dryPlants(lead).map(({ item }) => item))) { releaseOffice(); return; }
      lead.eventProp = 'can';
      return;
    }
    if (world.watering) return;
    if (!startWater(lead, event.plant)) { releaseOffice(); return; }
    Object.assign(event, { phase: 'pour', next: world.watering.end + .15 });
  } else if (kind === 'hide') {
    const spots = event.hidingSpots ?? hidingSpots.slice(0, actors.length - 1);
    if (phase === 'travel' || phase === 'found') {
      if (event.index >= spots.length) { releaseOffice(lead.name + '找齐了躲起来的同事。'); return; }
      if (!officeRoute(event, lead, spots[event.index].seek)) { releaseOffice(); return; }
      event.phase = 'seek';
      lead.eventLabel = '找同事';
      return;
    }
    const hider = actors[event.index + 1];
    hider.hidden = false;
    hider.eventLabel = '被找到了';
    turn(lead, direction(lead, hider), world.time);
    speak(lead, '找到你了！', 1.6);
    speak(hider, '可惜，' + spots[event.index].name + '藏不住我的眼神。', 1.75);
    event.index++;
    Object.assign(event, { phase: 'found', next: world.time + 1.85 });
  }
}
