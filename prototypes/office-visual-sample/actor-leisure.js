const leisureKinds = ['bowling', 'printer', 'throw', 'kick'];

function leisureTarget(kind, actor) {
  if (!activityReady(kind) || world.actors.some(other => other.mind?.plan?.kind === kind)) return null;
  if (kind === 'bowling') {
    if (bowlingActive() || world.office.event || meetingDue()) return null;
    const available = world.actors.filter(other => other !== actor && canStage(other)).length;
    const chair = available >= 3 && autonomousBowlChair(actor);
    if (available >= 4 && (!chair || seededOfficeValue('bowl-mode:' + world.bowlingSerial) > .48)) return { mode: 'actor' };
    return chair ? { mode: 'chair' } : null;
  }
  if (kind === 'printer') {
    return printerReady() && world.mess.pieces.length < 16 ? { point: supplies.printer.approach } : null;
  }
  if (kind === 'throw') {
    const item = world.items.filter(item => (item.kind === 'box' || item.kind === 'bin' && world.mess.pieces.length < 12) &&
        !item.recoverable && actorPropAvailable(actor, item))
      .sort((a, b) => distance(actor, a) - distance(actor, b))
      .find(item => propApproach(item, actor));
    return item ? { item, point: propApproach(item, actor) } : null;
  }
  const options = world.actors.filter(other => other !== actor && other !== world.player &&
    canStage(other) && distance(actor, other) < 155).sort((a,b) => distance(actor,a)-distance(actor,b));
  for (const target of options) {
    const point = findApproach(target, actor);
    if (point) return { target, point };
  }
  return null;
}

function beginLeisure(actor, plan, { point, item, target }) {
  if (target) {
    target.route = [];
    target.moving = false;
    actorMind(target).assisting = actor;
  }
  Object.assign(plan, { target, item });
  sendActorTo(actor, plan, point, 'leisure-approach');
}

const throwSpots = [{ x: 148, y: 541 }, { x: 517, y: 536 }, { x: 681, y: 529 }, { x: 935, y: 535 }];

function stepLeisure(actor, plan) {
  if (plan.phase === 'leisure-finish') {
    if (plan.pair) finishPair(plan.pair, 'autonomous');
    finishActorPlan(actor, true, plan.detail);
    return;
  }
  if (plan.phase === 'leisure-approach' && distance(actor, plan.point) > 7) {
    finishActorPlan(actor, false, 'unreachable');
    return;
  }
  if (plan.kind === 'printer') {
    if (!startPrintJob(actor)) { finishActorPlan(actor, false, 'printer-busy'); return; }
    Object.assign(plan, { phase: 'leisure-finish', until: world.time + 2.1, detail: 'printed' });
  } else if (plan.kind === 'kick') {
    const target = plan.target;
    if (target.mind?.assisting !== actor || distance(actor, target) > 76 || !clearPath(actor, target)) {
      finishActorPlan(actor, false, 'target-moved'); return;
    }
    target.mind.assisting = null;
    const pair = playPair(actor, target, 'kick');
    markActivity('kick');
    Object.assign(plan, { pair, phase: 'leisure-finish', until: pair.end, detail: 'rolled' });
  } else if (plan.phase === 'leisure-approach') {
    if (!actorPropAvailable(actor, plan.item) || distance(actor, plan.item) > 59 || !takeActorItem(actor, plan.item.kind, plan.item)) {
      finishActorPlan(actor, false, 'missing-object'); return;
    }
    notifyActorProp(plan.item);
    Object.assign(plan, { phase: 'leisure-aim', until: world.time + .55 });
  } else {
    const goal = throwSpots.filter(point => {
      const gap = distance(actor, point);
      return gap > 66 && gap < 410 && canStand(point.x, point.y) && (!bowlingActive() || !inBowlingLane(point)) &&
        world.actors.every(other => distance(other, point) > 45);
    }).sort((a,b) => distance(actor,a)-distance(actor,b))[0];
    if (!goal) { finishActorPlan(actor, false, 'no-space'); return; }
    actor.mind.hand = null;
    launchProp(actor, plan.item, goal);
    Object.assign(plan, { phase: 'leisure-finish', until: world.time + plan.item.flight.span + .2, detail: plan.item.kind });
  }
}
