const workSpots = [
  { id: 'A1', x: 171, y: 292, computerY: 271, dock: 34 },
  { id: 'A2', x: 307, y: 292, computerY: 271, dock: 34 },
  { id: 'B1', x: 174, y: 448, computerY: 428, dock: 34 },
  { id: 'B2', x: 309, y: 448, computerY: 428, dock: 34 },
];
const restSpots = [{ x: 836, y: 257 }, { x: 904, y: 256 }];
const officePersonalities = {
  'crooked-cat':      [.66, .12, 46, 'tidying', '这份先放左手边。'],
  'blank-duck':       [.21, .14, 35, 'daydreaming', '嘎，我刚才在想什么？'],
  'sleepy-frog':      [.42, .38, 39, 'dozing', '呱…我眯一小会儿。'],
  'scruffy-bunny':    [.40, .09, 57, 'fidgeting', '要赶下一件事啦！'],
  'goofy-dog':        [.35, .12, 51, 'fidgeting', '还要再玩一次吗？'],
  'blank-capybara':   [.24, .22, 32, 'coffee', '慢慢来，先喝一口。'],
  'clumsy-panda':     [.49, .16, 38, 'tidying', '便签放哪儿了？'],
  'snort-pig':        [.36, .34, 39, 'dozing', '我刚刚有在听。'],
  'dazed-penguin':    [.54, .14, 43, 'tidying', '这摞资料按顺序来。'],
  'shy-hedgehog':     [.39, .18, 36, 'peeking', '你好，小声一点。'],
  'lazy-seal':        [.15, .64, 32, 'dozing', '沙发还有空位吗？'],
  'grumpy-owl':       [.72, .07, 42, 'tidying', '我把这一页看完。'],
  'tiny-dinosaur':    [.32, .12, 53, 'fidgeting', '让我活动活动。'],
  'awkward-axolotl':  [.27, .18, 36, 'peeking', '呃…你好呀。'],
  'toothy-hamster':   [.50, .16, 47, 'tidying', '再贴一张便签！'],
  'floppy-goat':      [.30, .25, 35, 'coffee', '歇一下再回来。'],
  'one-eyed-dumpling':[.26, .21, 38, 'daydreaming', '我再想一想。'],
  'three-eyed-fuzz':  [.28, .12, 52, 'fidgeting', '这边发生什么啦？'],
  'squishy-slime':    [.19, .29, 32, 'squishing', '噗叽。'],
  'horned-bean':      [.32, .12, 48, 'coffee', '来杯热的吧。'],
};

function beginActivity(actor, kind, seconds, station = null) {
  actor.activity = { kind, since: world.time, until: world.time + seconds, station };
  actor.moving = false;
}

function express(actor, kind, seconds) {
  actor.expression = { kind, since: world.time, until: world.time + seconds };
}

function deskComputer(station) {
  return world.items.find((item) => item.type === 'computer' && item.stationId === station.id && item.state === 'floor');
}

function returnDeskComputer(item, player) {
  if (item.type !== 'computer') return false;
  const station = workSpots.filter((spot) => Math.hypot(player.x - spot.x, player.y - spot.computerY) < 65 && !deskComputer(spot))
    .sort((a, b) => distance(player, a) - distance(player, b))[0];
  if (!station) return false;
  Object.assign(item, { x: station.x, y: station.computerY, dock: station.dock, state: 'floor', stationId: station.id });
  return true;
}

function releaseWork(actor) {
  const job = actor.work;
  if (!job) return;
  const { chair, computer } = job;
  if (actor.held === chair) {
    const landing = nearestCell(actor, (cell) => freeForItem(cell.x, cell.y, chair)) ?? actor;
    Object.assign(chair, { x: landing.x, y: landing.y, state: 'floor' });
    actor.held = null;
  }
  chair.workOwner = null;
  computer.workOwner = null;
  actor.work = null;
  beginActivity(actor, 'idle', 2.1);
}

function isResting(actor) {
  const kind = actor?.activity.kind;
  return kind === 'sleeping' || kind === 'drowsy';
}

function occupied(actor, point) {
  return world.actors.some((other) => other !== actor &&
    (other.activity.station === point || other.work?.station === point || distance(other, point) < 27));
}

function planWalk(actor, point, next, station = null) {
  const route = routeTo(actor, point);
  if (!route.length || distance(route.at(-1), point) > 6) return false;
  beginActivity(actor, 'walking', 28, station);
  actor.activity.route = route;
  actor.activity.next = next;
  return true;
}

function startWork(actor) {
  const chairs = world.items.filter((item) => item.type === 'chair' && item.state === 'floor' &&
    !item.workOwner && !item.bowlingRack && item !== world.intent?.target && item !== world.bowling?.chair);
  const desks = workSpots.filter((station) => {
    const computer = deskComputer(station);
    return computer && !computer.workOwner && computer !== world.intent?.target && !occupied(actor, station);
  }).sort((a, b) => distance(actor, a) - distance(actor, b));
  for (const station of desks) {
    const chair = chairs.slice().sort((a, b) =>
      distance(actor, a) + distance(a, station) - distance(actor, b) - distance(b, station),
    ).find((item) => planWalk(actor, item, 'takeChair', station));
    if (!chair) continue;
    const computer = deskComputer(station);
    actor.work = { station, computer, chair, seated: false };
    computer.workOwner = chair.workOwner = actor;
    return true;
  }
  return false;
}

function takeWorkChair(actor) {
  const { chair, station } = actor.work;
  if (!planWalk(actor, station, 'sitAtDesk', station)) {
    releaseWork(actor);
    return;
  }
  actor.held = chair;
  chair.state = 'held';
}

function sitAtDesk(actor) {
  const { station, chair } = actor.work;
  Object.assign(chair, { x: station.x, y: station.y + chairFrontDepth, state: 'floor' });
  actor.x = station.x;
  actor.y = station.y;
  actor.held = null;
  actor.work.seated = true;
  const focused = officePersonalities[actor.id][0];
  beginActivity(actor, 'working', 7 + focused * 8 + Math.random() * 6, station);
}

function seedOfficeActivities() {
  const worker = world.actors[2];
  worker.x = 247;
  worker.y = 334;
  startWork(worker);
  for (const [index, kind, spot, seconds] of [
    [7, 'drowsy', restSpots[0], 4], [10, 'sleeping', restSpots[1], 14],
  ]) {
    const actor = world.actors[index];
    [actor.x, actor.y] = [spot.x, spot.y];
    beginActivity(actor, kind, seconds, spot);
  }
  for (const index of [1, 5, 14, 17, 18]) {
    const actor = world.actors[index];
    beginActivity(actor, officePersonalities[actor.id][3], 3.8 + (index % 4) * .6);
  }
}

function chooseActivity(actor) {
  if (distance(actor, world.player) < 32) {
    beginActivity(actor, 'idle', 1.1);
    return;
  }
  const [work, nap, , habit] = officePersonalities[actor.id];
  const choice = Math.random();
  if (choice < work && startWork(actor)) return;
  if (choice < work + nap) {
    const spots = restSpots.filter((spot) => !occupied(actor, spot));
    spots.sort((a, b) => distance(actor, a) - distance(actor, b));
    if (spots[0] && planWalk(actor, spots[0], 'drowsy', spots[0])) return;
  }
  if (choice < .76) {
    beginActivity(actor, habit === 'dozing' ? 'drowsy' : habit, 2.7 + Math.random() * 2.3);
    return;
  }
  const angle = Math.random() * Math.PI * 2;
  const radius = 28 + Math.random() * 32;
  const point = { x: actor.x + Math.cos(angle) * radius, y: actor.y + Math.sin(angle) * radius };
  if (canStand(point.x, point.y) && !occupied(actor, point) && planWalk(actor, point, 'idle')) return;
  beginActivity(actor, 'idle', 1.4 + Math.random() * 2);
}

function stepOfficeActivity(actor, dt) {
  const activity = actor.activity;
  if (actor.reaction > 0) {
    move(actor, actor.kickX * actor.reaction * 92 * dt, actor.kickY * actor.reaction * 92 * dt);
    return;
  }
  if (actor.expression?.until > world.time) {
    actor.moving = false;
    return;
  }
  if (activity.kind === 'walking') {
    if (world.time >= activity.until) {
      releaseWork(actor);
      beginActivity(actor, 'idle', 1.3);
      return;
    }
    const step = activity.route[0];
    if (step) {
      const pace = officePersonalities[actor.id][2];
      follow(actor, step, pace * (actor.held ? .9 : 1.14), dt);
      if (distance(actor, step) < 1) activity.route.shift();
      if (activity.route.length) return;
    }
    if (activity.next === 'takeChair') takeWorkChair(actor);
    else if (activity.next === 'sitAtDesk') sitAtDesk(actor);
    else beginActivity(actor, activity.next, 2.5 + Math.random() * 2, activity.station);
    return;
  }
  if (world.time < activity.until) return;
  switch (activity.kind) {
    case 'working':
      if (Math.random() < officePersonalities[actor.id][1] * 1.5) beginActivity(actor, 'drowsy', 3.4, activity.station);
      else {
        releaseWork(actor);
        beginActivity(actor, 'stretching', 2);
      }
      break;
    case 'drowsy':
      beginActivity(actor, 'sleeping', 9 + Math.random() * 6, activity.station);
      break;
    case 'sleeping': {
      const location = actor.work ? null : activity.station;
      releaseWork(actor);
      beginActivity(actor, 'stretching', 2, location);
      break;
    }
    case 'stretching':
      beginActivity(actor, 'idle', 1.4 + Math.random() * 2.4);
      break;
    case 'daydreaming':
    case 'coffee':
    case 'tidying':
    case 'fidgeting':
    case 'peeking':
    case 'squishing':
      beginActivity(actor, 'idle', 1.3);
      break;
    default:
      chooseActivity(actor);
  }
}
