const propNames = { coffee: '咖啡', folder: '资料', can: '水壶', chair: '办公椅', computer: '电脑', plant: '盆栽', box: '收纳盒', bin: '垃圾桶', printer: '打印机' };
const propSize = { coffee: [14, 19], folder: [19, 15], can: [21, 21], chair: [30, 55], computer: [33, 49], plant: [23, 81], box: [26, 29], bin: [20, 34], printer: [29, 53] };
const propArtScale = { coffee: .9, folder: .9, can: .92, chair: .83, computer: .84, plant: .86, box: .85, phone: .9, note: .9, bin: 1, printer: 1, sheet: 1, litter: 1 };
const officeBinStart = { id: 'office-bin', kind: 'bin', x: 770, y: 526 };
const propStarts = [
  { id: 'work-chair', kind: 'chair', ...chairHome, facing: 'back' },
  { id: 'lane-chair', kind: 'chair', x: 70, y: 434, facing: 'front' },
  ...deskStations.slice(1).map(({ label, row, x, chairY }) => ({
    id: 'chair-' + label, kind: 'chair', x, y: chairY, facing: row === 'A' ? 'back' : 'front',
  })),
  ...deskStations.map(({ id, row, x, pcY, approachY }) => ({
    id, kind: 'computer', x, y: pcY, depth: row === 'B' ? 330 : 331, rear: row === 'B', approach: { x, y: approachY },
  })),
  ...meetingSeats.map(({ chair }) => ({ ...chair, kind: 'chair', meeting: true })),
  { id: 'desk-plant', kind: 'plant', x: 502, y: 263, depth: 332, approach: { x: 505, y: 350 }, scale: .37 },
  { id: 'window-plant', kind: 'plant', x: 68, y: 214, scale: .77 },
  { id: 'sofa-plant', kind: 'plant', x: 946, y: 211, scale: .8, warm: true },
  { id: 'coffee-plant', kind: 'plant', x: 930, y: 526, scale: .85, warm: true },
  { id: 'box-left', kind: 'box', x: 61, y: 523 },
  { id: 'box-right', kind: 'box', x: 971, y: 549 },
  officeBinStart,
];

function resetProps() {
  world.items = propStarts.map((start) => ({ ...start, origin: start, state: 'floor' }));
  world.chair = world.items[0];
  Object.assign(world, { carrying: null, aiming: false, effects: [], watering: null, throws: 0, propSerial:0 });
}

function holdProp(kind, item = null) {
  world.held = kind;
  world.carrying = item;
  if(item){item.state='held';notifyActorProp(item);}
}

function clearHands() {
  world.held = null;
  world.carrying = null;
  world.aiming = false;
}

function isGift() {
  return Boolean(world.held);
}

function propLabel(kind, item) {
  return kind === 'chair' && item?.meeting ? '会议椅' : propNames[kind];
}

function floorPoint(point) {
  return canStand(point.x, point.y, 12) ? point : nearestCell(point, (cell) => canStand(cell.x, cell.y, 12));
}

function landProp(item, point, dock = false, facing) {
  const origin = item.origin;
  if(!item.id)item.id='loose-'+(world.propSerial=(world.propSerial??0)+1);
  Object.assign(item, { x: point.x, y: point.y, state: 'floor', carrier: null, flight: null,
    depth: dock ? origin.depth : undefined, approach: dock ? origin.approach : undefined });
  if (item.kind === 'chair' && facing) item.facing = facing;
  if (dock) item.recoverable = false;
  else if (!item.origin) item.recoverable = true;
  notifyActorProp(item);
}

function placeGiftProp(prop, actor) {
  const side = actor.view === 'left' ? -1 : 1;
  const point = floorPoint({ x: actor.x + side * 24, y: actor.y + 14 });
  landProp(prop, point);
  prop.recoverable = true;
}

function placeReceivedProp(actor) {
  if (!actor.received?.prop) return;
  placeGiftProp(actor.received.prop, actor);
  actor.received = null;
}

function movableFromHands() {
  if (world.carrying) return world.carrying;
  const item = { kind: world.held };
  world.items.push(item);
  return item;
}

function dropProp() {
  if (!world.held || isBusy() || playerBowling()) return;
  closeMenu();
  const player = world.player;
  stopTravel();
  const item = movableFromHands();
  const origin = item.origin;
  const settled = origin?.approach && distance(player, origin.approach) < 43;
  const offset = player.view === 'left' ? { x: -31, y: 4 } : player.view === 'right' ? { x: 31, y: 4 }
    : { x: 18, y: player.view === 'back' ? -27 : 29 };
  landProp(item, settled ? origin : floorPoint({ x: player.x + offset.x, y: player.y + offset.y }), settled, settled ? origin.facing : player.view);
  clearHands();
  tell('放下了' + propLabel(item.kind, item) + '。');
}

function propApproach(item, actor) {
  if (item.approach) return item.approach;
  const angle = Math.atan2(actor.y - item.y, actor.x - item.x);
  return [angle, angle + .8, angle - .8, angle + 1.6, angle - 1.6, angle + Math.PI]
    .map((a) => ({ x: item.x + Math.cos(a) * 42, y: item.y + Math.sin(a) * 30 }))
    .find((point) => canStand(point.x, point.y) && clearPath(point, item));
}

function throwProp(raw) {
  if (!world.held || isBusy() || playerBowling()) return;
  const player = world.player;
  const ratio = Math.min(1, 520 / Math.max(1, distance(player, raw)));
  const goal = floorPoint({ x: player.x + (raw.x - player.x) * ratio, y: player.y + (raw.y - player.y) * ratio });
  if (!goal || distance(player, goal) < 20) return;
  closeMenu();
  stopTravel();
  const item = movableFromHands();
  clearHands();
  launchProp(player, item, goal);
  world.actionUntil = player.motion.end;
}

function launchProp(actor, item, goal) {
  const range = distance(actor, goal);
  const span = .34 + range / 680;
  turn(actor, direction(actor, goal), world.time);
  const point = heldPoint(actor);
  Object.assign(item, { state: 'flight', carrier: null, depth: undefined, x: point.x, y: actor.y, flight: {
    from: { x: point.x, y: actor.y }, goal, start: world.time, span, lift: 43 + range * .19, facing: actor.view, actorId: actor.id,
  } });
  notifyActorProp(item);
  actor.motion = { ...reply('', 'wave', '', .02, '', 1), span: .34, start: world.time, end: world.time + .39 };
  world.throws++;
  markActivity('throw');
  tell('扔出了' + propLabel(item.kind, item) + '。');
}

function stopTravel() {
  world.intent = null;
  if (!world.player) return;
  world.player.route = [];
  world.player.moving = false;
}

function tickProps() {
  world.effects = world.effects.filter(({ until }) => until > world.time);
  if (world.watering?.end <= world.time) {
    const { item, actor } = world.watering;
    item.wateredAt = world.time;
    const source = isPlayerControlled(actor) ? 'player' : 'autonomous';
    recordExperience('water', source, [actor], item.id);
    traceEvolution('participation', { kind: 'water', source, actors: [actor.id], plant: item.id, x: item.x, y: item.y });
    world.watering = null;
  }
  for (const item of world.items) {
    const f = item.flight;
    if (!f) continue;
    const t = clamp((world.time - f.start) / f.span);
    item.x = f.from.x + (f.goal.x - f.from.x) * t;
    item.y = f.from.y + (f.goal.y - f.from.y) * t;
    if (t < 1) continue;
    landProp(item, f.goal, false, f.facing);
    item.recoverable = true;
    if (item.kind === 'bin') spillBin(item, f.from, f.actorId);
    world.effects.push({ x: item.x, y: item.y, until: world.time + .55 });
    for (const actor of world.actors) {
      if (isPlayerControlled(actor) || actor.hidden || actor.motion || isPlanning(actor) || actor.kickRoll || actor.dizzy || officeInvolves(actor) ||
          autonomyInvolves(actor) || bowlingInvolves(actor) || distance(actor, item) > 65) continue;
      actor.motion = { ...reply('startle', 'jump', '吓了一跳', 0, '', .68), span: .45, start: world.time, end: world.time + .55 };
    }
  }
}

function startWater(actor, item) {
  if (item.state !== 'floor' || world.watering) return false;
  turn(actor, direction(actor, item), world.time);
  world.watering = { actor, item, start: world.time, end: world.time + 1.8 };
  if (isPlayerControlled(actor)) {
    world.actionUntil = world.watering.end;
    tell('正在给盆栽浇水。', 2.1);
  }
  return true;
}

function drinkCoffee() {
  if (world.held !== 'coffee' || isBusy() || playerBowling()) return;
  closeMenu();
  stopTravel();
  if (world.carrying) world.items = world.items.filter((item) => item !== world.carrying);
  clearHands();
  const player = world.player;
  world.actionUntil = beginCoffeeSip(player);
  recordExperience('coffee', 'player', [player], 'drink');
  traceEvolution('participation', { kind: 'coffee', source: 'player', actors: [player.id] });
  tell('正在喝咖啡。');
}

function propHit(point) {
  const hits = world.items.filter((item) => item.state === 'floor' && pointOnProp(point, item.kind, item));
  return hits.sort((a, b) => (b.depth ?? b.y) - (a.depth ?? a.y))[0];
}

function pointOnProp(point, kind, item) {
  const [w, h] = propSize[kind];
  const scale = propArtScale[kind] * (item.scale ?? 1);
  return Math.abs(point.x - item.x) < Math.max(15, w * scale + 3) &&
    point.y <= item.y + 7 && point.y >= item.y - h * scale - 3;
}

function paintProp(ctx, kind, x, y, item = null) {
  ctx.save();
  ctx.translate(x, y);
  const scale = propArtScale[kind];
  ctx.scale(scale, scale);
  if (kind === 'chair' && item?.meeting) paintMeetingChair(ctx, item.facing);
  else if (kind === 'chair') paintChair(ctx, 0, 0, item?.facing ?? 'back');
  else if (kind === 'computer' && item?.rear) paintRearMonitor(ctx);
  else if (kind === 'computer') monitor(ctx, 0, 0, world.time, item?.depth && deskWorker(item.id));
  else if (kind === 'plant') floorPlant(ctx, 0, 0, item?.scale ?? .76, item?.warm);
  else if (kind === 'box') {
    oval(ctx, 1, 2, 26, 5, '#64584625');
    rect(ctx, -22, -24, 44, 24, 4, '#b7c0b7', '#738677', 1.5);
    rect(ctx, -23, -28, 46, 8, 3, '#d0d8ce', '#839484', 1.2);
    rect(ctx, -8, -15, 16, 8, 2, '#e7e8d9');
    poly(ctx, [[-4,-11],[4,-11]], null, '#9fa594', 1);
  } else if (kind === 'printer') paintOfficePrinter(ctx);
  else if (kind === 'bin') paintOfficeBin(ctx);
  else if (kind === 'sheet' || kind === 'litter') paintLitterPiece(ctx, kind, item?.variant ?? 0);
  else paintObject(ctx, kind, 0, 0);
  ctx.restore();
}

function propLayers() {
  return world.items.flatMap((item) => {
    if (item.state === 'held') return [];
    if (item.carrier) return [{ depth: item.carrier.y + 8, paint: () => {
      const p = heldPoint(item.carrier);
      paintProp(ctx, item.kind, p.x, p.y, item);
    } }];
    const f = item.flight;
    const t = f && clamp((world.time - f.start) / f.span);
    const height = f ? (1 - t) * 21 + Math.sin(t * Math.PI) * f.lift : 0;
    return [{ depth: item.depth ?? item.y, paint: () => {
      if (f) oval(ctx, item.x, item.y, 20, 4.5, '#53637730');
      if (f && item.kind === 'bin') {
        ctx.save();
        ctx.translate(item.x, item.y - height - 15);
        ctx.rotate(t * 6.3 * (f.goal.x < f.from.x ? -1 : 1));
        paintProp(ctx, item.kind, 0, 15, item);
        ctx.restore();
      } else paintProp(ctx, item.kind, item.x, item.y - height, item);
      if (item.wateredAt + 1 > world.time) oval(ctx, item.x, item.y + 2, 16, 3, '#76b1c358');
    } }];
  });
}

function paintInHands(ctx, actor, kind, point, tilt = 0, item = null) {
  const side = Math.sign(point.x - actor.x) || 1;
  const tint = spriteEyes[actor.avatarId]?.[0] ?? '#c8c5aa';
  const grip = { x: point.x + side * 8, y: point.y - (kind === 'phone' ? 5 : 4) };
  ctx.save();
  ctx.lineCap = 'round';
  const arm = [[actor.x + side * 13, actor.y - 21], [actor.x + side * 20, actor.y - 15], [grip.x, grip.y]];
  poly(ctx, arm, null, '#536071', 8);
  poly(ctx, arm, null, tint, 6);
  ctx.save();
  ctx.translate(point.x, point.y);
  ctx.rotate(tilt);
  paintProp(ctx, kind, 0, 0, item);
  ctx.restore();
  oval(ctx, grip.x, grip.y, 4.5, 3.5, tint, '#596373', 1);
  if (kind === 'phone') {
    const otherX = point.x - side * 6;
    const otherY = point.y - 5 - (kind === 'phone' ? 2.5 * (1 + Math.sin(world.time * 23)) : 0);
    const otherArm = [[actor.x - side * 8, actor.y - 20], [actor.x + side * 3, otherY + 6], [otherX, otherY]];
    poly(ctx, otherArm, null, '#536071', 6);
    poly(ctx, otherArm, null, tint, 4);
    oval(ctx, otherX, otherY, 3.8, 3, tint, '#596373', 1);
  }
  ctx.restore();
}

function beginCoffeeSip(actor) {
  placeReceivedProp(actor);
  const until=world.time+1.90;
  actor.received={ item:'coffee', since:world.time, until };
  turn(actor, 'front', world.time);
  return until;
}

function coffeePose(actor, time) {
  if (world.watering?.actor === actor) return null;
  const received = actor.received;
  if (received?.until > time) {
    if (received.item !== 'coffee') return null;
    return ease((time - received.since) / .54) * ease((received.until - time) / .48);
  }
  return (actor === world.player && world.held === 'coffee') || actor.mind?.hand?.kind === 'coffee' ||
    (world.autonomy.job?.actor === actor && world.autonomy.job.item === 'coffee') ? 0 : null;
}

function paintGripPaw(ctx, x, y, tint) {
  oval(ctx, x, y, 4.1, 3.15, tint, '#7253409f', .75);
}

function paintCoffeeGrip(ctx, actor, lift) {
  const { width, height, coat, gripTones = [coat, coat], gripAnchor } = actorFrame(actor);
  const front = actor.view === 'front';
  const mirror = actor.view === 'left' ? -1 : 1;
  const { center, mouth, profile } = gripAnchor ?? { center: .5, mouth: [.5,.64], profile: false };
  const size = clamp(width / 76, .63, .83);
  const nearMouth = mouth[0] + (!front && !profile ? .08 : 0);
  const low = center + (front ? .01 : .17);
  const x = ((low + (nearMouth - low) * lift) - .5) * width * mirror;
  const bottom = height * -.19;
  const raised = height * (mouth[1] - 1) + 13.5 * size;
  const y = bottom + (raised - bottom) * lift;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(mirror * size, size);
  ctx.rotate((front ? -.055 : -.13) * lift);
  paintGripPaw(ctx, -5.5, -4.4, gripTones[0]);
  poly(ctx, [[-7,-12],[7,-12],[5,0],[-5,0]], '#f4e4c6', '#8c745e', 1.3);
  oval(ctx, 0, -12, 7.35, 3.05, '#fff5df', '#8c745e', 1.1);
  oval(ctx, 0, -12, 5.35, 1.45, '#8e5f3e');
  poly(ctx, [[-4,-5],[3,-5]], null, '#c4a57c', 1.1);
  paintGripPaw(ctx, 5.4, -4, gripTones[1]);
  ctx.restore();
}

function wateringCanPose(actor, time) {
  const water = world.watering;
  if (water?.actor === actor) {
    return { water, side: water.item.x < actor.x ? -1 : 1,
      tilt: ease((time - water.start) / .48) * ease((water.end - time) / .44) };
  }
  const held = (actor === world.player && world.held === 'can') || actor.mind?.hand?.kind === 'can' ||
    actor.eventProp === 'can' || actor.received?.item === 'can' && actor.received.until > time;
  return held ? { water: null, side: actor.view === 'left' ? -1 : 1, tilt: 0 } : null;
}

function paintWaterGrip(ctx, actor, { side, tilt }) {
  const { width, height, coat, torso, gripAnchor, gripTones = [coat, coat] } = actorFrame(actor);
  const { center, spread } = gripAnchor ?? torso;
  const bodyX = (center - .5) * width * (actor.view === 'left' ? -1 : 1);
  const size = propArtScale.can;
  const x = bodyX + side * width * (spread + .02 + tilt * .075);
  const y = -height * (.19 + tilt * .09);
  const angle = side * tilt * .65;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const canPoint = (px,py) => ({ x:x - side * px * size * cos - py * size * sin,
    y:y - side * px * size * sin + py * size * cos });
  const handle = canPoint(7.2, -10.8);
  const elbowX = bodyX + side * width * spread * .78;
  const elbowY = -height * .265;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = gripTones[1];
  ctx.lineWidth = 4.7 * size;
  ctx.beginPath();
  ctx.moveTo(elbowX, elbowY);
  ctx.quadraticCurveTo(handle.x, elbowY - 1.7, handle.x, handle.y);
  ctx.stroke();
  ctx.restore();
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.scale(-side * size, size);
  paintGripPaw(ctx, -4, -2.9, gripTones[0]);
  paintObject(ctx, 'can', 0, 0);
  paintGripPaw(ctx, 7.2, -10.8, gripTones[1]);
  ctx.restore();
  return canPoint(-17, -15);
}

function paintWaterFlow(ctx, water, nozzle, actor, pose, actorY, time) {
  const sin = Math.sin(pose.lean), cos = Math.cos(pose.lean);
  const dx = nozzle.x * pose.width, dy = nozzle.y * pose.height;
  const startX = actor.x + dx * cos - dy * sin;
  const startY = actorY + dx * sin + dy * cos;
  const pot = water.item;
  const finishY = pot.y - 24 * (pot.scale ?? .76) * propArtScale.plant;
  for (let i = 0; i < 9; i++) {
    const progress = ((time - water.start) * 2.3 + i / 9) % 1;
    const x = startX + (pot.x - startX) * progress;
    const y = startY + (finishY - startY) * progress ** 1.6 - Math.sin(progress * Math.PI) * 3;
    oval(ctx, x, y, 1.7, 2.2, i % 2 ? '#7db9cf' : '#e0f9fc', '#6398b1', .65);
  }
}

function paintPersonalProp(ctx, actor) {
  const point = heldPoint(actor);
  if (actor.received?.until > world.time) {
    const { item, since, prop } = actor.received;
    const t = world.time - since;
    if (item === 'folder' && actor.avatarId === 'toothy-hamster') point.x += Math.sin(t * 26) * Math.max(0, 3.5 - t * 3);
    paintInHands(ctx, actor, item, point, 0, prop);
  } else if (actor === world.player && world.held) paintInHands(ctx, actor, world.held, point, 0, world.carrying);
  else if (actor.mind?.hand) paintInHands(ctx, actor, actor.mind.hand.kind, point, 0, actor.mind.hand.item ?? actor.mind.hand.litter);
  else if (actor.eventProp) paintInHands(ctx, actor, actor.eventProp, point, actor.eventProp === 'phone' ? -.13 : 0);
  else if (world.autonomy.job?.actor === actor && world.autonomy.job.item) paintInHands(ctx, actor, world.autonomy.job.item, point);
}

function paintPropEffects(ctx) {
  for (const { x, y, until } of world.effects) {
    const t = clamp(1 - (until - world.time) / .55);
    ctx.save();
    ctx.globalAlpha *= 1 - t;
    oval(ctx, x, y, 6 + t * 32, 3 + t * 8, null, '#e9f6fc', 2.5);
    ctx.restore();
  }
  if (!world.aiming || !world.pointer) return;
  const start = heldPoint(world.player);
  const point = world.pointer;
  ctx.save();
  ctx.strokeStyle = '#3478cc';
  ctx.lineWidth = 2.2;
  ctx.setLineDash([6, 6]);
  ctx.beginPath();
  ctx.moveTo(start.x, start.y);
  ctx.quadraticCurveTo((start.x + point.x) / 2, Math.min(start.y, point.y) - 65, point.x, point.y);
  ctx.stroke();
  ctx.restore();
  oval(ctx, point.x, point.y, 12, 5, null, '#3478cc', 2);
}
