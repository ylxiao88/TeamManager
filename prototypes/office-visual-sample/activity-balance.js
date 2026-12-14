// Soft minimum shares of role time. Eligibility and cooldowns still apply.
const activityTargets = {
  work: .25, meeting: .13, coffee: .055, water: .055, rest: .055, hide: .045,
  phone: .025, note: .025, invite: .035, familiar: .006, recover: .025, cleanup: .035,
  bowling: .035, printer: .009, throw: .010, kick: .008,
};
const activityIntervals = { meeting: 26, phone: 45, hide: 55, bowling: 58, printer: 44, throw: 32, kick: 31 };

function activityBalance() {
  return world.balance ??= { sampledAt: world.time, total: 0, time: {}, lastStarted: {} };
}

function activityShare(kind) {
  const { time, total } = activityBalance();
  return total ? (time[kind] ?? 0) / total : 0;
}

function activityBonus(kind) {
  const target = activityTargets[kind];
  return target ? 4 * clamp(1 - activityShare(kind) / target) : 0;
}

function activityReady(kind) {
  return world.time - (activityBalance().lastStarted[kind] ?? -Infinity) >= activityIntervals[kind];
}

function markActivity(kind) {
  activityBalance().lastStarted[kind] = world.time;
}

function activeBehavior(actor) {
  if (bowlingInvolves(actor)) return 'bowling';
  if (actor.kickRoll || actor.dizzy || world.manual?.action === 'kick' && world.manual.from === actor) return 'kick';
  const office = world.office.event;
  if (office?.actors.includes(actor)) return office.kind;
  const mind = actor.mind;
  if (mind?.plan || mind?.assisting) return mind.plan?.kind ?? mind.assisting.mind?.plan?.kind;
  const job = world.autonomy.job;
  if (job?.actor === actor || job?.target === actor) return job.kind;
  if (world.mess.print?.actorId === actor.id) return 'printer';
  if (world.items.some(item => item.flight?.actorId === actor.id)) return 'throw';
  if (['fetch', 'to-chair', 'carry-chair', 'sit', 'work'].includes(actor.activity)) return 'work';
  if (['lounge', 'walk-nap', 'sleeping', 'waking', 'seated', 'lying', 'sofa-rise'].includes(actor.activity)) return 'rest';
}

function sampleActivityBalance() {
  const balance = activityBalance();
  const elapsed = world.time - balance.sampledAt;
  if (elapsed < .5) return;
  // Weight recent participation without storing individual timestamped samples.
  const decay = Math.exp(-elapsed / 75);
  balance.sampledAt = world.time;
  balance.total = balance.total * decay + elapsed * world.actors.length;
  for (const kind of Object.keys(balance.time)) balance.time[kind] *= decay;
  for (const actor of world.actors) {
    const kind = activeBehavior(actor);
    if (kind) balance.time[kind] = (balance.time[kind] ?? 0) + elapsed;
  }
}
