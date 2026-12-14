let officeScope = '';
let pendingRoster;
let rosterRevision = 0;
let officeReady = false;
let officeVisible = true;
let rosterSignature = '';

function officeStorageKey(key) {
  return key + ':' + encodeURIComponent(officeScope);
}

const officeSpawnPoints = [
  [214,408],[495,383],[610,319],[372,349],[593,484],[535,355],[625,390],[664,505],
  [770,448],[835,482],[950,463],[994,336],[968,226],[688,183],[544,184],
  [109,264],[75,403],[240,421],[341,440],[473,430],[515,532],[665,545],
];

function makeOfficeActor(entry, index, placed) {
  const preset = initial[entry.avatarId];
  const canUseNapSeat = entry.avatarId === 'lazy-seal' && !placed.some((actor) => actor.seat);
  const seat = canUseNapSeat ? preferredSeat() ?? sofaSeat : null;
  const occupied = (x,y) => placed.some((actor) => distance(actor,{x,y})<44);
  const points = [...(preset && !seat ? [preset] : []), ...officeSpawnPoints];
  const [x,y] = seat ? [seat.x, seat.y] : points.find(([x,y])=>canStand(x,y)&&!occupied(x,y))
    ?? officeSpawnPoints[index % officeSpawnPoints.length];
  const profile = characterProfile(entry);
  const routine=preset?.[2] ?? profile[0];
  const state=seat?'sleeping':routine==='sleeping'?'lounge'
    : routine==='fetch'&&placed.some(actor=>actor.avatarId===entry.avatarId)?'tidy':routine;
  const view = preset?.[3] ?? 'front';
  return {
    ...entry, x, y, view, lastView: view, turnAt: -1, index, phase: index * 1.63,
    activity: state, activityAt: world.time, nextAt: state==='fetch' ? world.time+.7 : seat ? world.time+16 : Infinity,
    home:{x,y}, roamAt:world.time+8+index*1.4, route:[], moving:false, steps:0,
    napAt:world.time+(entry.avatarId==='blank-duck'?22:profile[11]??Infinity), motion:null, bubble:null,
    received:null, seat, restRecorded:false, nextThought:world.time+1.85+index*1.1, pendingThought:null, lastThought:null,
  };
}

function firstArchetype(id) {
  return world.actors.find((actor) => actor.avatarId === id);
}

function regularActivity(actor) {
  const state=initial[actor.avatarId]?.[2] ?? characterProfile(actor)[0];
  return state==='fetch'&&firstArchetype(actor.avatarId)!==actor?'tidy':state;
}

function orderedArchetypes(ids) {
  return [...new Set([...ids.flatMap((id) => world.actors.filter((actor)=>actor.avatarId===id)), ...world.actors])];
}

async function rosterEntries(actors) {
  const entries = new Map();
  for (const raw of Array.isArray(actors) ? actors : []) {
    const {id,name,avatar} = raw ?? {};
    if (typeof id!=='string'||!id||id.length>160||typeof name!=='string'||!name.trim()||typeof avatar!=='string') continue;
    const builtIn = allAvatarSpecs.some((spec) => spec.id === avatar);
    if (!builtIn && !(await loadOfficePhoto(avatar))) continue;
    entries.set(id,{id,name:name.trim(),avatarId:builtIn?avatar:'custom',spriteKey:avatar});
  }
  return [...entries.values()];
}

function releaseViewerActor() {
  const actor = world.player;
  if (!actor) return;
  const manuallyControlled = isPlayerControlled(actor);
  if (!world.bowling?.automatic || bowlingInvolves(actor)) exitBowling();
  cancelManualPair();
  if (manuallyControlled && world.watering?.actor === actor) world.watering = null;
  if (world.held) landProp(movableFromHands(), floorPoint(actor));
  clearHands();
  closeMenu();
  world.intent = null;
  world.actionUntil = world.time;
  world.player = null;
  world.playerAutonomous = false;
  if (bubbleEditor.open) bubbleEditor.close();
  if (manuallyControlled) {
    actor.route = [];
    actor.moving = false;
    if (actor.furnitureRest) standFromFurniture(actor);
    else if (!risingFromFurniture(actor)) restoreStageActor(actor);
  }
}

async function useOfficeRoster(payload) {
  const sequence=++rosterRevision;
  const list=await rosterEntries(payload.actors);
  if(sequence!==rosterRevision)return;
  const scope=typeof payload.scope==='string'?payload.scope.slice(0,160):'';
  const key=JSON.stringify([scope,payload.viewerId,list]);
  if(key===rosterSignature)return;
  rosterSignature=key;
  if(officeScope!==scope){
    if (bubbleEditor.open) bubbleEditor.close();
    if(officeScope)saveScene();
    officeScope=scope;
    if(!restoreScene())initializeScene();
  }
  const removed = new Set(world.actors.filter((actor)=>!list.some(({id})=>id===actor.id)));
  if(world.player&&(world.player.id!==payload.viewerId||removed.has(world.player)))releaseViewerActor();
  if(removed.size){
    if(world.bowling&&(removed.has(world.bowling.host)||world.bowling.roster.some(a=>removed.has(a))))exitBowling();
    if(world.office.event?.actors.some(a=>removed.has(a)))releaseOffice();
    if(world.autonomy.job&&(removed.has(world.autonomy.job.actor)||removed.has(world.autonomy.job.target)))endAutonomy();
    for(const actor of world.actors)if(removed.has(actor)||removed.has(actor.mind?.plan?.target))yieldActorPlan(actor);
    if(world.manual&&(removed.has(world.manual.from)||removed.has(world.manual.to)))cancelManualPair();
    for(const actor of removed)placeReceivedProp(actor);
    if(removed.has(world.watering?.actor))world.watering=null;
    if(removed.has(world.thought?.actor))world.thought=null;
    if(removed.has(world.menu)||removed.has(world.intent?.recipient)) {closeMenu();stopTravel();}
  }
  if(world.chair.carrier&&removed.has(world.chair.carrier))landProp(world.chair,floorPoint(world.chair.carrier));
  const next=world.actors.filter((actor)=>!removed.has(actor));
  for(const entry of list){
    const actor=next.find(({id})=>id===entry.id);
    if(actor)Object.assign(actor,entry);
    else next.push(makeOfficeActor(entry,next.length,next));
  }
  world.actors=next;
  const own=next.find(({id})=>id===payload.viewerId);
  if(!world.player&&own){
    world.player=own;
    world.playerAutonomous=false;
    world.lastPlayerInput=world.time;
    prepareManualActor(own);
  }
  makeRoster();
  writePanel();
  render();
}

window.addEventListener('message',(event)=>{
  if(window.parent===window||event.source!==window.parent||event.origin!==location.origin||
      event.data?.type!=='teammanager:office-roster')return;
  pendingRoster=event.data;
  const visible=event.data.visible!==false;
  if(visible!==officeVisible){
    officeVisible=visible;
    syncOfficeVisibility();
  }
  if(officeReady)void useOfficeRoster(pendingRoster);
});
