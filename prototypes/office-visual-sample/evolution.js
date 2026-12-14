const evolutionKey = 'teammanager-office-sample-evolution-v1';
const evolutionSeed = new URLSearchParams(location.search).get('seed')?.slice(0, 48) || 'office-31';
const evolutionNames = {
  coffee: '咖啡', water: '浇水', hide: '躲猫猫', recover: '找回物品', rest: '找座休息', work: '回工位办公',
  bowling: '打保龄球', printer: '使用打印机', throw: '投掷道具', kick: '踢一脚',
};
const evolutionRoles = {
  'crooked-cat': [.1, .35, -.15],
  'blank-duck': [.35, -.1, .45],
  'awkward-axolotl': [.6, .1, -.1],
  'lazy-seal': [.4, -.15, -.25],
  'toothy-hamster': [.1, .8, .2],
  'three-eyed-fuzz': [.3, .2, .8],
};
const evolutionKinds = Object.keys(evolutionNames);

function seededOfficeValue(key) {
  let hash = 2166136261;
  for (const char of evolutionSeed + ':' + key) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
  return ((hash ^ (hash >>> 15)) >>> 0) / 4294967296;
}

function readEvolution() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(officeStorageKey(evolutionKey))); } catch {}
  const history = Array.isArray(saved?.history) ? saved.history.filter((entry) =>
    evolutionKinds.includes(entry?.kind) && ['player', 'autonomous'].includes(entry.source) &&
    Number.isFinite(entry.at) && entry.at >= 0 && Array.isArray(entry.actors) &&
    entry.actors.length && entry.actors.every((id) => typeof id==='string' && id.length<=160)).slice(-80) : [];
  const clock = Math.max(Number.isFinite(saved?.clock) ? saved.clock : 0, history.at(-1)?.at ?? 0, 0);
  return { history, clock };
}

function newEvolution() {
  const { history, clock } = readEvolution();
  return {
    history, base: clock, nextAt: 8.4, cooldown: {}, last: null, serial: 0, active: null,
    trace: [], summary: '',
  };
}

function saveEvolution() {
  const evolution = world.evolution;
  if (!evolution) return;
  try {
    localStorage.setItem(officeStorageKey(evolutionKey), JSON.stringify({ clock: evolution.base + world.time, history: evolution.history }));
  } catch {}
}

function recordExperience(kind, source, actors, detail) {
  const ids = [...new Set(actors.filter((actor) => actor && actor.id).map(({ id }) => id))];
  if (!ids.length) return;
  const evo = world.evolution;
  evo.history.push({ at: Math.round((evo.base + world.time) * 10) / 10, kind, source, actors: ids, detail });
  if (evo.history.length > 80) evo.history.shift();
  saveEvolution();
}

function traceEvolution(type, detail) {
  const trace = world.evolution.trace;
  trace.push({ t: Math.round(world.time * 10) / 10, type, ...detail });
  if (trace.length > 260) trace.shift();
}

function pastExperience(kind, actor, partner = null) {
  const evo = world.evolution;
  const now = evo.base + world.time;
  let weight = 0;
  let player = 0;
  let autonomous = 0;
  for (const entry of evo.history) {
    if (entry.kind !== kind || !entry.actors.includes(actor.id) || (partner && !entry.actors.includes(partner.id))) continue;
    const relevance = clamp(1 - (now - entry.at) / 360);
    if (!relevance) continue;
    if (entry.source === 'player') player++;
    else autonomous++;
    weight += relevance * (entry.source === 'player' ? 2.25 : .55);
  }
  return { weight: Math.min(partner ? 6 : 6.4, weight), player, autonomous };
}

function compareScores(a, b) {
  return b.score - a.score || a.actor.id.localeCompare(b.actor.id);
}

function rankPartners(kind, actor, candidates) {
  return candidates.filter((candidate) => candidate !== actor).map((candidate) => {
    const experience = pastExperience(kind, actor, candidate);
    const proximity = clamp(1 - distance(actor, candidate) / 700);
    const score = experience.weight + proximity;
    return { actor: candidate, score, experience, proximity };
  }).sort(compareScores);
}

function dryPlants(actor) {
  return world.items.filter((item) => item.kind === 'plant' && item.state === 'floor' && world.intent?.prop !== item)
    .map((item) => ({ item, dryness: clamp(item.wateredAt === undefined ? .62 + world.time / 150 : (world.time - item.wateredAt) / 65) }))
    .filter(({ dryness }) => dryness >= .27)
    .sort((a, b) => b.dryness - a.dryness || distance(a.item, actor) - distance(b.item, actor));
}

function coffeePartners(actor) {
  const player = world.player;
  const candidates = world.actors.filter((other) => available(other) && !autonomyInvolves(other));
  if (isPlayerControlled(player) && !isBusy() && !world.menu && !world.furnitureTarget && !world.intent && !player.route.length &&
      pastExperience('coffee', actor, player).weight >= 1) {
    candidates.push(player);
  }
  return rankPartners('coffee', actor, candidates);
}

function evolutionCandidates(actor) {
  const evo = world.evolution;
  const mind=actorMind(actor);
  const rested=(world.time-mind.lastRest)/42;
  const lateEvent=mind.memories.at(-1);
  return evolutionKinds.map((kind, index) => {
    if(world.time<(mind.cooldown[kind]??0))return null;
    const ranking=kind==='hide'&&!world.office.event&&!meetingDue()&&activityReady('hide')
      ?rankPartners(kind,actor,world.actors.filter(canStage)):[];
    const partners=ranking.slice(0,2);
    if(kind==='hide'&&partners.length<2)return null;
    const plant=kind==='water'?dryPlants(actor).find(({item})=>actorPropAvailable(actor,item)):null;
    const item=kind==='recover'?actorRecoveryItem(actor):plant?.item;
    if((kind==='water'||kind==='recover')&&!item)return null;
    const seat=kind==='rest'&&rested>.32?chooseActorSeat(actor):null;
    if(kind==='rest'&&!seat)return null;
    const desk = kind === 'work' ? chooseWorkDesk(actor) : null;
    if (kind === 'work' && !desk) return null;
    const leisure = leisureKinds.includes(kind) ? leisureTarget(kind, actor) : null;
    if (leisureKinds.includes(kind) && !leisure) return null;
    const experience=pastExperience(kind,actor);
    const temperament=(evolutionRoles[actor.avatarId]??characterProfile(actor)[10])[index]
      ??(kind==='rest'&&Number.isFinite(actor.napAt) ? .5 : .25);
    const conditions=kind==='water'?plant.dryness*1.9
      :kind==='coffee' ? .8+clamp(1-distance(actor,supplies.coffee.approach)/900)*.65
        :kind==='rest'?clamp(rested,0,2.5):kind==='recover'?4.7
          :kind==='work' ? 2.95 + clamp((world.time-(mind.lastWork ?? -10))/32,0,2.6) : leisure ? 1.55 : .68;
    const affinity=partners.reduce((sum,entry)=>sum+entry.experience.weight,0)*.14;
    const variety=mind.lastKind===kind?-.85:0;
    const recent=lateEvent?.detail.kind===kind&&world.time-lateEvent.time<12?-.35:0;
    const random=.32*seededOfficeValue(mind.serial+':'+kind+':'+actor.id);
    const balance = activityBonus(kind);
    const score=1.7+temperament+conditions+affinity+experience.weight+variety+random+recent+balance;
    return {kind,actor,partners,ranking,item,seat,desk,leisure,experience,temperament,conditions,affinity,variety,random,balance,score};
  }).filter(Boolean).sort(compareScores);
}

function explainCandidate(candidate) {
  const { kind, actor, partners, experience, temperament, conditions, affinity, variety, random, balance, score } = candidate;
  return { kind, actor: actor.id, partners: partners.map(({ actor: partner }) => partner.id),
    experience, temperament, conditions, affinity, variety, random, balance, score };
}

function traceHideInvitation(actor, ranking, source) {
  const partners = ranking.slice(0, 2);
  traceEvolution('invitation', {
    kind: 'hide', source, actor: actor.id, partners: partners.map(({ actor: partner }) => partner.id),
    ranking: ranking.map(({ actor: partner, experience, proximity, score }) =>
      ({ actor: partner.id, experience, proximity, score })),
  });
  if (source === 'autonomous' && partners.some(({ experience }) => experience.weight > 0)) {
    world.evolution.summary = actor.name + '邀了' + partners.map(({ actor: partner }) => partner.name).join('和') +
      '玩躲猫猫，记得以前一起玩过。';
  }
}

function describeActorChoice(candidate, options) {
  const { kind, actor, experience } = candidate;
  actorMind(actor).lastKind=kind;
  const reason = candidate.balance >= 1.2 ? '这项活动近期参与时间偏少' : experience.player + experience.autonomous
    ? '近期有 ' + (experience.player + experience.autonomous) + ' 次相关经历'
    : kind === 'water' ? '有盆栽需要浇水'
      : kind === 'hide' ? '有两位同事有空'
        : kind==='recover'?'发现有物品落在地上':kind==='rest'?'想找空位歇一会儿'
          :kind==='work'?'有配好电脑和座椅的空工位':candidate.leisure?'同事和道具已满足条件':'咖啡角当前可达';
  world.evolution.summary = actor.name + '选择' + (kind === 'coffee' ? '去咖啡角' : evolutionNames[kind]) + '，' + reason + '。';
  traceEvolution('decision', {
    ...explainCandidate(candidate),
    alternatives: evolutionKinds.map((option) => options.find((entry) => entry.kind === option))
      .filter(Boolean).map(explainCandidate),
  });
}

function finishEvolution(kind, complete) {
  const evo = world.evolution;
  if (evo.active?.kind !== kind) return;
  evo.active = null;
  evo.nextAt = world.time + 1.8;
  evo.cooldown[kind] = world.time + (complete ? { coffee: 5, water: 11, hide: 7 }[kind] : 4);
  if (complete) evo.last = kind;
}

const evolutionReason = document.querySelector('#evolution-reason');
const evolutionRecord = document.querySelector('#evolution-record');
let lastShownExperience;

function writeEvolutionPanel() {
  const { history, summary } = world.evolution;
  const status = summary || '角色会根据刚发生的事和现场情况选择行动。';
  if (evolutionReason.textContent !== status) evolutionReason.textContent = status;
  if (lastShownExperience === history.at(-1)) return;
  lastShownExperience = history.at(-1);
  evolutionRecord.replaceChildren(...history.slice(-3).reverse().map((entry) => {
    const item = document.createElement('li');
    const names = entry.actors.map((id) => world.actors.find((actor) => actor.id === id)?.name ?? '离场成员');
    item.textContent = evolutionNames[entry.kind] + ' · ' + names.join('、') +
      (entry.source === 'player' ? '（玩家促成）' : '（自主）');
    return item;
  }));
}

window.addEventListener('pagehide', saveEvolution);
