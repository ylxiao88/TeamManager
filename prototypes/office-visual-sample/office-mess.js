const recyclingPoint = { x: 615, y: 441 };
const litterLimit = 44;
const printCount = 10;

function newOfficeMess() {
  return { pieces: [], serial: 0, print: null, readyAt: 0, scanAt: 0 };
}

function printerReady() {
  const mess = world.mess;
  return !mess.print && world.time >= mess.readyAt && mess.pieces.length < litterLimit;
}

function startPrintJob(actor) {
  if (!printerReady()) return false;
  const mess = world.mess;
  const count = Math.min(printCount, litterLimit - mess.pieces.length);
  mess.print = { actorId: actor.id, number: ++mess.serial, sent: 0, count, next: world.time + .12 };
  actor.motion = { ...reply('', 'receive', '', .06, '', .72), start: world.time, end: world.time + .4, span: .32 };
  markActivity('printer');
  tell('打印机开始吐纸了！');
  return true;
}

function scatterLitter(kind, number, index, from, angle, range, actorId) {
  const pieces = world.mess.pieces;
  if (pieces.length >= litterLimit) return;
  const key = kind + ':' + number + ':' + index;
  const drift = seededOfficeValue(key + ':drift');
  const size = seededOfficeValue(key + ':size');
  const to = floorPoint({
    x: from.x + Math.cos(angle + (drift - .5) * .36) * range,
    y: from.y + Math.sin(angle + (drift - .5) * .36) * range * .71,
  });
  if (!to) return;
  const duration = .65 + size * .66 + range / 660;
  pieces.push({
    id: key, kind, x: to.x, y: to.y, variant: index % 3, angle: (drift - .5) * 2.8,
    quickUntil: index < 2 ? world.time + duration + 6 : 0,
    encounterAt: world.time + duration + 8 + index * .46,
    flight: { from, start: world.time, duration, lift: (kind === 'sheet' ? 64 : 33) + size * 42 },
    carrier: null, sourceActor: actorId,
  });
}

function spillBin(bin, from, actorId) {
  const mess = world.mess;
  const count = Math.min(8, litterLimit - mess.pieces.length);
  if (!count) return;
  const number = ++mess.serial;
  const source = { x: bin.x, y: bin.y, height: 22 };
  const direction = Math.atan2(bin.y - from.y, bin.x - from.x);
  for (let i = 0; i < count; i++) {
    const angle = direction - 1.65 + i * .77;
    scatterLitter('litter', number, i, source, angle, 64 + (i * 29 % 104), actorId);
  }
  reactToLitter('litter', bin, number, actorId);
  tell('垃圾桶一着地，垃圾就散开了。');
}

function tickOfficeMess() {
  const mess = world.mess;
  const job = mess.print;
  if (job && world.time >= job.next) {
    const printer = supplies.printer;
    const source = { x: printer.x, y: printer.depth, height: printer.depth - printer.surfaceY + 9 };
    const index = job.sent++;
    const angle = -.56 + index * .44;
    scatterLitter('sheet', job.number, index, source, angle, 87 + (index * 53 % 171), job.actorId);
    if (index === 0) reactToLitter('sheet', source, job.number, job.actorId);
    if (job.sent === job.count || mess.pieces.length >= litterLimit) {
      mess.print = null;
      mess.readyAt = world.time + .8;
    } else job.next += .14;
  }
  for (const piece of mess.pieces) {
    if (piece.flight && world.time >= piece.flight.start + piece.flight.duration) piece.flight = null;
  }
}

const litterTalk = {
  sheet: {
    tidy: ['这叠纸自己把页码打散了。', '一张一张来，页码还有救。'],
    curious: ['打印机刚才是不是在放烟花？', '这张飞得最高，我先捡它。'],
    shy: ['嘘……有一张正往我这边飞。', '我把脚边这张收走。'],
    lounge: ['打印机也学会伸懒腰了？', '这张飞累了，我送它回去。'],
    daydream: ['原来办公室也会下纸。', '这片小雪花有三行字。'],
    fetch: ['谁点了「打印一场风」？', '从我工位旁边这张开始。'],
  },
  litter: {
    tidy: ['垃圾桶什么时候改成分发模式了？', '这件先进回收口。'],
    curious: ['垃圾桶表演了一个后空翻！', '这团滚得挺远，我捡到了。'],
    shy: ['薯片袋刚擦着我走。', '没人踩到就好，我捡一下。'],
    lounge: ['连垃圾桶都比我会翻身。', '既然到脚边了，就顺手捡吧。'],
    daydream: ['垃圾桶好像也有离职计划。', '把这团滚丢的东西送回去。'],
    fetch: ['这次是谁把垃圾桶当球了？', '工位要通车，我先捡路上这件。'],
  },
};

function litterLine(actor, kind, picking) {
  const style = initial[actor.avatarId]?.[2] ?? characterProfile(actor)[0];
  const lines = litterTalk[kind][style === 'sleeping' ? 'lounge' : style] ?? litterTalk[kind].curious;
  return (actorSpeechStyles[actor.avatarId] ?? '') + lines[Number(picking)];
}

function reactToLitter(kind, from, number, sourceActor) {
  const nearby = world.actors.filter(actor => !isPlayerControlled(actor) && actor.id !== sourceActor && !actor.hidden &&
    actor.activity !== 'sleeping' && distance(actor, from) < 310 && world.time >= (actor.mind?.litterCommentAt ?? 0));
  nearby.sort((a, b) => distance(a, from) - distance(b, from));
  for (const actor of nearby.slice(0, 2)) {
    actorMind(actor).litterCommentAt = world.time + 3.5;
    speak(actor, litterLine(actor, kind, false), 2.8);
    queueThought(actor, 'event', .55, 2, kind === 'sheet' ? '这张最后会飞到哪里？' : '刚才那个桶翻了几圈？');
    rememberActorEvent(actor, 'litter-reaction', { kind, burst: number });
  }
}

function tryActorCleanup(actor) {
  const mind = actorMind(actor);
  const claimed = new Set(world.actors.map(other => other.mind?.plan?.piece).filter(Boolean));
  const nearby = new Set();
  let quick, encountered;
  let closest = 225;
  for (const piece of world.mess.pieces) {
    if (piece.flight || piece.carrier || claimed.has(piece)) continue;
    const gap = distance(actor, piece);
    if (piece.quickUntil > world.time && gap < closest && actor.id !== piece.sourceActor) {
      closest = gap;
      quick = piece;
    }
    if (gap >= 45 || world.time < piece.encounterAt) continue;
    nearby.add(piece.id);
    if (!actor.moving || mind.litterNearby?.has(piece.id) || encountered) continue;
    const visit = mind.litterVisit = (mind.litterVisit ?? 0) + 1;
    const style = initial[actor.avatarId]?.[2] ?? characterProfile(actor)[0];
    const chance = style === 'tidy' ? .75 : .46;
    if (seededOfficeValue('litter:' + actor.id + ':' + piece.id + ':' + visit) < chance) encountered = piece;
  }
  mind.litterNearby = nearby;
  const piece = quick ?? encountered;
  if (!piece) return false;
  stageActor(actor, '去捡' + (piece.kind === 'sheet' ? '纸张' : '垃圾'));
  const plan = { kind: 'cleanup', piece, trigger: quick ? 'nearby' : 'encounter', deadline: world.time + 16 };
  mind.plan = plan;
  piece.quickUntil = 0;
  return sendActorTo(actor, plan, piece, 'litter-reach');
}

function dropLitter(piece, at) {
  const point = floorPoint(at);
  if (point) { piece.x = point.x; piece.y = point.y; }
  piece.carrier = null;
  piece.encounterAt = world.time + 2;
}

function advanceActorCleanup(actor, plan) {
  const { piece, phase } = plan;
  if (phase === 'litter-reach') {
    if (distance(actor, piece) > 10) { finishActorPlan(actor, false, 'litter-unreachable'); return; }
    turn(actor, direction(actor, piece), world.time);
    actor.motion = { ...reply('', 'scoop', '', .04, '', .85), start: world.time, end: world.time + .64, span: .56 };
    plan.phase = 'litter-pickup';
    plan.until = world.time + .38;
  } else if (phase === 'litter-pickup') {
    actor.mind.hand = { kind: piece.kind, litter: piece };
    piece.carrier = actor;
    actor.eventLabel = '送去回收';
    speak(actor, litterLine(actor, piece.kind, true), 2.8);
    rememberActorEvent(actor, 'litter-picked', { kind: piece.kind, piece: piece.id, trigger: plan.trigger });
    sendActorTo(actor, plan, recyclingPoint, 'litter-return');
    plan.until = world.time + .23;
  } else {
    if (distance(actor, recyclingPoint) > 10) { finishActorPlan(actor, false, 'recycling-unreachable'); return; }
    actor.mind.hand = null;
    world.mess.pieces = world.mess.pieces.filter(entry => entry !== piece);
    rememberActorEvent(actor, 'litter-recycled', { kind: piece.kind, piece: piece.id, trigger: plan.trigger });
    finishActorPlan(actor, true, 'recycled');
  }
}

function paintOfficePrinter(ctx) {
  const running = world.mess.print;
  const shift = running ? Math.sin(world.time * 54) * 1.45 : 0;
  rect(ctx, -25, -43, 39, 21, 3, '#aab9cb', '#60748a', 1.4);
  poly(ctx, [[-19,-40],[-15,-53],[10,-53],[15,-39]], '#fffdf4', '#9eb0be', 1.2);
  poly(ctx, [[-11,-49],[6,-49]], null, '#b9c8d2', 1.2);
  rect(ctx, -29, -34, 58, 34, 6, '#e2eaf1', '#6c8399', 1.8);
  rect(ctx, -25, -29, 50, 11, 3, '#f8fbfe', '#bbc9d5', 1);
  rect(ctx, -22, -13, 37, 7, 2, '#445a70');
  rect(ctx, -20, -9 + shift, 33, 6 + (running ? 4 : 0), 1, '#fffdf4', '#a9b7c5', 1);
  oval(ctx, 20, -12, 2.7, 2.7, running ? '#efb56b' : '#7ba992', '#628778', .7);
  textAt(ctx, '打印', -7, -23, 9, '#4a647f');
}

function paintOfficeBin(ctx) {
  oval(ctx, 0, 1, 19, 4.5, '#42525a32');
  poly(ctx, [[-18,-28],[18,-28],[13,-3],[9,0],[-9,0],[-13,-3]], '#7fa2a0', '#517877', 1.6);
  oval(ctx, 0, -28, 19, 6, '#aec8c5', '#517877', 1.4);
  oval(ctx, 0, -28, 15, 3.6, '#456463');
  for (const x of [-9, 0, 9]) poly(ctx, [[x,-20],[x*.77,-5]], null, '#a8c9bf', 1.35);
}

function paintLitterPiece(ctx, kind, variant) {
  if (kind === 'sheet') {
    poly(ctx, [[-12,-7],[8,-7],[12,-3],[10,6],[-11,7]], '#fffdf0', '#91a6b8', 1.05);
    poly(ctx, [[8,-7],[7,-2],[12,-3]], '#d7e4ed');
    for (const y of [-2, 1, 4]) poly(ctx, [[-7,y],[y === 4 ? 1 : 5,y]], null, '#9dafbe', .8);
  } else if (variant === 1) {
    poly(ctx, [[-10,-3],[-6,-7],[2,-5],[8,-7],[10,3],[5,6],[-2,4],[-7,6]], '#dba488', '#976e65', 1.1);
    poly(ctx, [[-4,-4],[0,3],[5,-3]], null, '#f3cfab', 1.1);
  } else {
    poly(ctx, [[-9,0],[-7,-5],[-2,-7],[4,-6],[9,-2],[7,4],[0,6],[-6,4]], variant === 0 ? '#e4dfbf' : '#abc9d5', '#879d9f', 1.05);
    poly(ctx, [[-5,-3],[0,-1],[-2,2],[4,3]], null, '#f7f5e4', 1.1);
  }
}

function litterLayers() {
  return world.mess.pieces.filter(piece => !piece.carrier).map(piece => {
    const flight = piece.flight;
    const t = flight ? clamp((world.time - flight.start) / flight.duration) : 1;
    const flutter = flight && piece.kind === 'sheet' ? Math.sin(t * Math.PI * 5) * (1 - t) : 0;
    const x = flight ? flight.from.x + (piece.x - flight.from.x) * t + flutter * 18 : piece.x;
    const y = flight ? flight.from.y + (piece.y - flight.from.y) * t : piece.y;
    const height = flight ? (1 - t) * flight.from.height + Math.sin(t * Math.PI) * flight.lift : 0;
    return { depth: flight ? 600 : y - 1, paint: () => {
      if (flight) oval(ctx, x, y, 7, 2, '#61748223');
      ctx.save();
      ctx.translate(x, y - height);
      ctx.rotate(piece.angle + (flight ? (1 - t) * 4.6 + flutter : 0));
      if (flight && piece.kind === 'sheet') ctx.scale(1, .45 + .55 * Math.abs(Math.cos(t * Math.PI * 3)));
      paintLitterPiece(ctx, piece.kind, piece.variant);
      ctx.restore();
    } };
  });
}
