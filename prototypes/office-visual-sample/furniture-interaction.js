const furnitureMenu = document.querySelector('#furniture-menu');
const furnitureButtons = [...furnitureMenu.querySelectorAll('[data-furniture-action]')];

function chairOccupant(item) {
  const resting = world.actors.find((actor) => actor.furnitureRest?.item === item ||
    (item === world.chair && ['sit', 'work'].includes(actor.activity) && distance(actor, item) < 25));
  const event = world.office.event;
  if (resting || event?.kind !== 'meeting') return resting;
  const index = event.seats.findIndex(({ chair }) => chair.id === item.id && distance(chair, item) < 5);
  return event.actors[index];
}

function sofaSeatOccupied(seat, requester) {
  if (requester !== world.player && world.intent?.seat === seat) return true;
  return world.actors.some((actor) => actor !== requester && (distance(actor, seat) < 44 ||
    (actor.seat === seat && ['walk-nap', 'sleeping', 'waking', 'lying', 'sofa-rise'].includes(actor.activity))));
}

function sofaAt(point) {
  return point.x >= 696 && point.x <= 928 && point.y >= 212 && point.y <= sofaFrontDepth;
}

function chairSeatPoint(item) {
  const [dx, dy] = { back: [0, -11], front: [0, 9], left: [-11, -3], right: [11, -3] }[item.facing ?? 'back'];
  return [{ x: item.x + dx, y: item.y + dy }, { x: item.x, y: item.y - 11 }, { x: item.x, y: item.y + 9 },
    { x: item.x - 19, y: item.y - 8 }, { x: item.x + 19, y: item.y - 8 }]
    .find(({ x, y }) => canStand(x, y));
}

function seatedChair(actor) {
  if (actor.furnitureRest?.item) return actor.furnitureRest.item;
  if (actor.standingFromChair) return actor.standingFromChair;
  if (['sit', 'work'].includes(actor.activity) && world.chair.state === 'floor' && distance(actor, world.chair) < 25) {
    return world.chair;
  }
  return meetingChairFor(actor);
}

function actorDrawDepth(actor) {
  const chair = seatedChair(actor);
  if (!chair) return actor.y;
  return chair.y + (chair.facing === 'back' ? -.1 : .1);
}

function objectName(target) {
  return target.sofa ? '沙发' : propLabel(target.item?.kind ?? target.supply, target.item);
}

function restingAtObject(player, target) {
  return target.item ? player.furnitureRest?.item === target.item : target.sofa && player.furnitureRest?.kind === 'sofa';
}

function objectOnFloor(item) {
  return !item || (item.state === 'floor' && world.items.includes(item));
}

function objectMenuInReach(target) {
  return objectOnFloor(target.item) && (!target.itemAt || distance(target.item, target.itemAt) <= 3) &&
    distance(world.player, target.point) <= 7;
}

function approachObject(target) {
  if (!world.player || isBusy() || playerBowling()) return;
  const previous = world.furnitureTarget;
  closeMenu();
  stopTravel();
  if (previous && (target.item ? previous.item === target.item : target.sofa ? previous.sofa : previous.supply === target.supply)) return;
  const { item, supply } = target;
  if (!objectOnFloor(item)) { tell('物品的位置变了，重新点一下。'); return; }
  const player = world.player;
  if (restingAtObject(player, target)) { offerObjectActions(target, player); return; }
  const nearbyProp = item && !item.approach && distance(player, item) <= 40 && clearPath(player, item);
  const point = item ? (nearbyProp ? player : propApproach(item, player)) : supply ? supplies[supply].approach
    : { x: clamp(target.x, sofaSeats.left.x, sofaSeats.right.x), y: 321 };
  if (!point) { tell('换个方向再靠近。'); return; }
  const itemAt = item && { x: item.x, y: item.y };
  const route = distance(point, player) <= 5 ? [] : routeTo(player, point);
  if (!route.length && distance(player, point) <= 5 && !risingFromFurniture(player)) {
    arriveAtObject(target, point, itemAt);
    return;
  }
  world.intent = { kind: 'object-menu', target, point, itemAt };
  player.route = route;
}

function arriveAtObject(target, point, itemAt) {
  if (!objectOnFloor(target.item)) { tell('物品的位置变了，重新点一下。'); return; }
  if (itemAt && distance(target.item, itemAt) > 3) { approachObject(target); return; }
  const player = world.player;
  const face = target.item ?? (target.sofa ? { x: target.x, y: sofaFrontDepth } : objectOnSurface(target.supply));
  turn(player, direction(player, face), world.time);
  offerObjectActions(target, point);
}

function objectActions(target) {
  const { item, sofa, supply } = target;
  if (restingAtObject(world.player, target)) return ['stand'];
  if (sofa) return Object.values(sofaSeats).some(seat => !sofaSeatOccupied(seat, world.player)) ? ['lie'] : [];
  if (supply === 'printer') return printerReady() ? ['print'] : [];
  if (item?.kind === 'plant' && world.held === 'can') return world.watering ? [] : ['water'];
  const actions = [];
  if (item?.kind === 'chair' && !chairOccupant(item)) actions.push('sit');
  if (!world.held && (!item || world.watering?.item !== item)) actions.push('take');
  return actions;
}

function offerObjectActions(target, point) {
  const { item } = target;
  const actions = objectActions(target);
  const reachable = { ...target, point: { x: point.x, y: point.y }, itemAt: item && { x: item.x, y: item.y } };
  if (actions.length === 0) {
    tell(target.supply === 'printer' ? '打印机暂时不能继续打印。'
      : target.sofa ? '沙发坐满了，等一会儿再来。' : '现在无法操作' + objectName(target) + '。');
    return;
  }
  if (actions.length === 1) {
    applyObjectAction(actions[0], reachable);
    return;
  }
  world.furnitureTarget = reachable;
  for (const button of furnitureButtons) {
    button.hidden = !actions.includes(button.dataset.furnitureAction);
  }
  furnitureMenu.setAttribute('aria-label', objectName(target) + '操作');
  furnitureMenu.hidden = false;
}

function positionObjectMenu() {
  const target = world.furnitureTarget;
  if (!target) return;
  if (!objectMenuInReach(target)) { closeMenu(); return; }
  const { item } = target;
  anchorStageMenu(furnitureMenu, item.x, item.y - propSize[item.kind][1] * propArtScale[item.kind] * (item.scale ?? 1) - 4);
}

function applyObjectAction(action, target = world.furnitureTarget) {
  if (!target || isBusy() || playerBowling()) return;
  closeMenu();
  const player = world.player;
  if (action === 'stand') { standFromFurniture(player); return; }
  const { item, supply } = target;
  if (!objectMenuInReach(target)) {
    approachObject(target);
    return;
  }
  if (!objectActions(target).includes(action)) { tell('物品的状态变了，重新点一下。'); return; }
  if (action === 'print' && supply === 'printer') { startPrintJob(player); return; }
  if (action === 'take') {
    holdProp(item?.kind ?? supply, item ?? null);
    tell(supply === 'can' ? '点盆栽，走近后会自动浇水。' : '已拿起' + objectName(target) + '。');
    return;
  }
  if (action === 'water') {
    if (!startWater(player, item)) tell('稍后再浇水。');
    return;
  }
  const seat = item ? null : Object.values(sofaSeats)
    .sort((a, b) => Math.abs(a.x - target.x) - Math.abs(b.x - target.x))
    .find((spot) => !sofaSeatOccupied(spot, player));
  const point = item ? chairSeatPoint(item) : seat;
  if (!point) { tell(item ? '这把椅子旁边没有足够的位置。' : '沙发坐满了，等一会儿再来。'); return; }
  world.intent = { kind: action, prop: item, seat, point };
  player.route = routeTo(player, point);
}

function settleOnFurniture(intent) {
  const player = world.player;
  if (intent.kind === 'sit') {
    const item = intent.prop;
    const point = chairSeatPoint(item);
    if (item.state !== 'floor' || chairOccupant(item) || !point || distance(player, point) > 6) {
      tell('椅子的位置或占用情况变了，重新点一下。');
      return;
    }
    player.furnitureRest = { kind: 'chair', item };
    turn(player, item.facing ?? 'back', world.time);
    activity(player, 'seated');
    notifyActorSeat(null,item);
    tell('坐下了。点地面起身走动。');
  } else {
    if (sofaSeatOccupied(intent.seat, player)) { tell('这个靠垫有人了，试试另一边。'); return; }
    player.seat = intent.seat;
    player.furnitureRest = { kind: 'sofa' };
    turn(player, 'front', world.time);
    activity(player, 'lying');
    notifyActorSeat(intent.seat);
    tell('躺下了。点地面起身走动。');
  }
  player.x = intent.point.x;
  player.y = intent.point.y;
  player.moving = false;
}

function standFromFurniture(actor) {
  if (!actor.furnitureRest) return;
  const kind = actor.furnitureRest.kind;
  actor.standingFromChair = actor.furnitureRest.item;
  actor.furnitureRest = null;
  activity(actor, kind === 'sofa' ? 'sofa-rise' : 'stand', kind === 'sofa' ? .62 : .4);
}

function risingFromFurniture(actor) {
  return actor.activity === 'stand' || actor.activity === 'sofa-rise';
}

function finishStanding(actor) {
  if (!risingFromFurniture(actor) || world.time < actor.nextAt) return;
  if (actor.activity === 'sofa-rise') actor.seat = null;
  actor.standingFromChair = null;
  activity(actor, 'idle');
}

for (const button of furnitureButtons) {
  button.addEventListener('click', () => {
    takePlayerControl();
    applyObjectAction(button.dataset.furnitureAction);
  });
}
document.querySelector('#furniture-close').addEventListener('click', () => { takePlayerControl(); closeMenu(); });
