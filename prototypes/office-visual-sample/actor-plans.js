function actorMind(actor) {
  return actor.mind ??= {
    nextAt:world.time+2+seededOfficeValue('first:'+actor.id)*5,
    serial:0, mood:'focused', lastRest:world.time, memories:[], cooldown:{},
    plan:null, hand:null, assisting:null, inbox:null,
  };
}

function isPlanning(actor) {
  return Boolean(actor.mind?.plan || actor.mind?.assisting);
}

function rememberActorEvent(actor,event,detail) {
  const mind=actorMind(actor);
  mind.memories.push({event,detail,time:world.time});
  if(mind.memories.length>14)mind.memories.shift();
  traceEvolution(event,{actor:actor.id,...detail});
}

function notifyActorProp(item) {
  for(const actor of world.actors) {
    const plan=actor.mind?.plan;
    if(plan?.item===item||plan?.seat?.item===item) {
      plan.changed=true;
      actor.mind.nextAt=world.time;
    }
  }
}

function notifyActorSeat(seat,item) {
  for(const actor of world.actors) {
    const plan=actor.mind?.plan;
    if(plan?.kind==='rest'&&((seat&&plan.seat?.sofa===seat)||(item&&plan.seat?.item===item))) {
      plan.changed=true;
      actor.mind.nextAt=world.time;
    }
  }
}

function actorPropAvailable(actor,item) {
  return item?.state==='floor' && world.items.includes(item) && world.intent?.prop!==item &&
    world.intent?.target?.item!==item && world.furnitureTarget?.item!==item &&
    world.watering?.item!==item && (item.kind!=='chair'||!chairOccupant(item)) &&
    !world.actors.some(other=>other!==actor&&other.mind?.plan?.item===item);
}

function actorRecoveryItem(actor) {
  return world.items.filter(item=>item.recoverable&&(item.origin||supplies[item.kind])&&actorPropAvailable(actor,item))
    .sort((a,b)=>distance(actor,a)-distance(actor,b))[0];
}

function recoveryDestination(item) {
  const home=item.origin;
  return home ? (home.approach??floorPoint(home)) : supplies[item.kind]?.approach;
}

function chooseWorkDesk(actor) {
  const desks = deskStations.slice(1).flatMap(station => {
    const chair = world.items.find(item => item.id === 'chair-' + station.label);
    const computer = world.items.find(item => item.id === station.id);
    const desk = { chair, computer, point: {x:station.x, y:station.approachY}, facing:station.row==='A'?'back':'front' };
    return usableWorkDesk(actor, desk) ? [desk] : [];
  });
  return desks.sort((a,b)=>distance(actor,a.point)-distance(actor,b.point))[0];
}

function usableWorkDesk(actor, {chair, computer}) {
  if (chair?.state!=='floor'||computer?.state!=='floor'||!computer.depth||distance(chair,chair.origin)>23 ||
      world.intent?.target?.item===chair||world.intent?.prop===chair||world.furnitureTarget?.item===chair) return false;
  const occupant=chairOccupant(chair);
  return (!occupant||occupant===actor) && !world.actors.some(other=>
    other!==actor&&other.mind?.plan?.desk?.chair===chair);
}

function actorSeatFree(actor,choice) {
  if(choice.sofa)return !sofaSeatOccupied(choice.sofa,actor);
  const occupant=choice.item&&chairOccupant(choice.item);
  return choice.item?.state==='floor'&&(!occupant||occupant===actor)&&
    world.intent?.prop!==choice.item&&world.furnitureTarget?.item!==choice.item;
}

function chooseActorSeat(actor,excluded=[]) {
  const used=world.actors.filter(other=>other!==actor).map(other=>other.mind?.plan?.seat).filter(Boolean);
  const sofas=Object.values(sofaSeats).map(sofa=>({sofa,point:sofa}));
  const chairs=world.items.filter(item=>item.kind==='chair'&&item!==world.chair)
    .map(item=>({item,point:chairSeatPoint(item)}));
  for(const group of [sofas,chairs]) {
    const choice=group.filter(seat=>seat.point&&!excluded.includes(seat.item??seat.sofa)&&actorSeatFree(actor,seat)&&
      !used.some(other=>seat.item?other.item===seat.item:other.sofa===seat.sofa))
      .sort((a,b)=>distance(actor,a.point)-distance(actor,b.point))[0];
    if(choice)return choice;
  }
  return null;
}

function sendActorTo(actor,plan,point,phase) {
  if(!point)return false;
  actor.route=[];
  actor.moving=false;
  Object.assign(plan,{point:{x:point.x,y:point.y},phase,needsRoute:true});
  return true;
}

function takeActorItem(actor,kind,item=null) {
  const mind=actorMind(actor);
  if(mind.hand||(item&&item.state!=='floor'))return false;
  mind.hand={kind,item};
  if(item){item.state='held';item.carrier=actor;}
  return true;
}

function releaseActorHand(actor,point=actor) {
  const mind=actorMind(actor);
  const litter=mind.hand?.litter;
  const item=mind.hand?.item;
  mind.hand=null;
  if(litter)dropLitter(litter,point);
  if(!item)return;
  landProp(item,floorPoint(point));
  if(mind.plan?.kind==='throw')item.recoverable=true;
}

function finishActorPlan(actor,completed,detail) {
  const mind=actorMind(actor);
  const plan=mind.plan;
  if(!plan)return;
  if(plan.target?.mind?.assisting===actor)plan.target.mind.assisting=null;
  if(world.watering?.actor===actor)world.watering=null;
  if(actor.furnitureRest){
    standFromFurniture(actor);
    // A completed rest steps through its own rise phase before releasing the plan.
    actor.seat=null;
    actor.standingFromChair=null;
  }
  releaseActorHand(actor);
  mind.plan=null;
  mind.nextAt=world.time+2+seededOfficeValue('next:'+actor.id+':'+mind.serial)*2.4;
  mind.cooldown[plan.kind]=world.time+(completed?({coffee:20,water:22,recover:7,rest:21,cleanup:7,work:12}[plan.kind] ?? 35):plan.kind==='cleanup'?4:7);
  if(completed&&plan.kind!=='water'&&plan.kind!=='cleanup'){
    recordExperience(plan.kind,'autonomous',[actor,plan.target],detail);
    traceEvolution('participation',{kind:plan.kind,source:'autonomous',actors:[actor.id,plan.target?.id].filter(Boolean),detail});
  }
  const lastBubble=actor.bubble;
  restoreStageActor(actor);
  if(completed&&lastBubble?.end>world.time)actor.bubble=lastBubble;
}

function yieldActorPlan(actor) {
  if(actor.mind?.assisting)finishActorPlan(actor.mind.assisting,false,'interrupted');
  if(actor.mind?.plan)finishActorPlan(actor,false,'interrupted');
}

function beginActorPlan(actor,choice) {
  const {kind}=choice;
  const mind=actorMind(actor);
  if(mind.plan||mind.assisting)return false;
  const duration = kind==='work' ? 43 : kind==='recover' ? 37 : leisureKinds.includes(kind) ? 16 : 28;
  const plan={kind,deadline:world.time+duration,tried:[],excludedSeats:[]};
  stageActor(actor,evolutionNames[kind]);
  mind.plan=plan;
  if(choice.leisure)beginLeisure(actor,plan,choice.leisure);
  else if(kind==='coffee')sendActorTo(actor,plan,supplies.coffee.approach,'get-coffee');
  else if(kind==='water'){
    plan.item=choice.item;
    sendActorTo(actor,plan,supplies.can.approach,'get-can');
  } else if(kind==='recover'){
    plan.item=choice.item;
    if(!routeForActorItem(actor,plan,'pick-up')){finishActorPlan(actor,false,'unreachable');return false;}
  } else if(kind==='rest'){
    plan.seat=choice.seat;
    sendActorTo(actor,plan,choice.seat?.point,'find-seat');
  } else if(kind==='work'){
    plan.desk=choice.desk;
    sendActorTo(actor,plan,choice.desk.point,'to-desk');
  }
  expressActorEvent(actor,kind,kind==='rest'?'tired':'focused');
  return true;
}

function routeForActorItem(actor,plan,phase) {
  if(!actorPropAvailable(actor,plan.item))return false;
  const point=propApproach(plan.item,actor);
  if(!sendActorTo(actor,plan,point,phase))return false;
  plan.itemAt={x:plan.item.x,y:plan.item.y};
  return true;
}

function updateActorItemPlan(actor,plan) {
  if(plan.phase==='get-can'&&plan.changed){
    plan.changed=false;
    rememberActorEvent(actor,'object-recheck',{kind:'water',item:plan.item.id,available:actorPropAvailable(actor,plan.item)});
    expressActorEvent(actor,'water','surprised',true);
    return true;
  }
  if(!['pick-up','lift-item','to-plant','wait-object'].includes(plan.phase))return true;
  const available=actorPropAvailable(actor,plan.item);
  if(!plan.changed&&plan.phase!=='wait-object'&&available&&distance(plan.item,plan.itemAt)<=3)return true;
  const phase=plan.kind==='water'?'to-plant':'pick-up';
  if(plan.phase!=='wait-object'||plan.changed||available) {
    const previous=plan.itemAt;
    rememberActorEvent(actor,'object-recheck',{kind:plan.kind,item:plan.item.id,available});
    expressActorEvent(actor,plan.kind,'surprised',true);
    if(available&&routeForActorItem(actor,plan,phase)){
      traceEvolution('retarget',{actor:actor.id,kind:plan.kind,plant:plan.item.id,from:previous,to:plan.itemAt});
      plan.changed=false;
      plan.waitUntil=null;
      return true;
    }
    plan.changed=false;
    plan.waitUntil??=world.time+4.2;
    plan.phase='wait-object';
    actor.route=[];
    actor.moving=false;
  }
  if(world.time<plan.waitUntil)return false;
  const next=plan.kind==='water'?dryPlants(actor).find(({item})=>item!==plan.item&&actorPropAvailable(actor,item))?.item
    : actorRecoveryItem(actor);
  if(next){plan.item=next;if(routeForActorItem(actor,plan,phase))return true;}
  finishActorPlan(actor,false,'missing-object');
  return false;
}

function updateActorSeatPlan(actor,plan) {
  if(plan.phase!=='find-seat'||(!plan.changed&&actorSeatFree(actor,plan.seat)))return true;
  plan.changed=false;
  if(actorSeatFree(actor,plan.seat))return true;
  rememberActorEvent(actor,'seat-recheck',{kind:'rest',seat:plan.seat.sofa?.id??plan.seat.item.id});
  plan.excludedSeats.push(plan.seat.item??plan.seat.sofa);
  const choice=chooseActorSeat(actor,plan.excludedSeats);
  if(!choice){finishActorPlan(actor,false,'occupied');return false;}
  rememberActorEvent(actor,'seat-switch',{kind:'rest',seat:choice.sofa?.id??choice.item.id});
  expressActorEvent(actor,'rest','surprised',true);
  plan.seat=choice;
  return sendActorTo(actor,plan,choice.point,'find-seat');
}

function findCoffeeContact(actor,plan) {
  const candidates=world.actors.filter(other=>!other.hidden&&!plan.tried.includes(other.id)&&
    (!isPlayerControlled(other)||pastExperience('coffee',actor,other).weight>=1));
  const order=rankPartners('coffee',actor,candidates);
  const target=order[0]?.actor;
  if(!target||plan.tried.length>=3){
    releaseActorHand(actor);
    plan.until=beginCoffeeSip(actor);
    plan.target=null;
    plan.phase='drink';
    return;
  }
  plan.target=target;
  plan.targetAt={x:target.x,y:target.y};
  plan.triesForTarget=0;
  if(!sendActorTo(actor,plan,findApproach(target,actor),'offer-coffee')){
    plan.tried.push(target.id);
    plan.phase='find-contact';
  }
}

function assessInvitation(recipient) {
  const mind=actorMind(recipient);
  const invitation=mind.inbox;
  mind.inbox=null;
  mind.nextAt=world.time;
  rememberActorEvent(recipient,'invitation-recheck',{kind:'coffee',from:invitation.from.id});
  const busy=Boolean((isPlayerControlled(recipient)&&(isBusy()||world.intent||world.menu||world.furnitureTarget||recipient.route.length))||
    mind.plan||mind.assisting||mind.hand||recipient.motion||recipient.kickRoll||recipient.dizzy||recipient.received?.prop||officeInvolves(recipient)||
    autonomyInvolves(recipient)||bowlingInvolves(recipient)||recipient.hidden||recipient===world.menu||
    world.intent?.recipient===recipient||['sleeping','waking','work','carry-chair'].includes(recipient.activity));
  const reluctance=mind.mood==='tired'&&pastExperience('coffee',recipient,invitation.from).weight<1;
  if(busy||reluctance){
    if(!recipient.hidden&&recipient.activity!=='sleeping')expressActorEvent(recipient,'decline',reluctance?'tired':'focused',true);
    return false;
  }
  mind.assisting=invitation.from;
  recipient.route=[];
  recipient.moving=false;
  return true;
}

function offerActorCoffee(actor,plan) {
  const target=plan.target;
  if(!world.actors.includes(target)||distance(actor,target)>100){
    if(world.actors.includes(target)&&plan.triesForTarget++<1&&sendActorTo(actor,plan,findApproach(target,actor),'offer-coffee'))return;
    plan.tried.push(target.id);
    plan.phase='find-contact';
    return;
  }
  actorMind(target).inbox={from:actor,kind:'coffee'};
  if(!assessInvitation(target)){
    rememberActorEvent(actor,'invitation-declined',{kind:'coffee',target:target.id});
    expressActorEvent(actor,'coffee','surprised',true);
    plan.tried.push(target.id);
    plan.phase='find-contact';
    plan.until=world.time+.45;
    return;
  }
  if(plan.tried.length)rememberActorEvent(actor,'invitation-switched',{kind:'coffee',target:target.id,previous:plan.tried.at(-1)});
  traceEvolution('invitation',{kind:'coffee',source:'autonomous',actor:actor.id,partners:[target.id]});
  releaseActorHand(actor);
  plan.pair=playPair(actor,target,'give','coffee');
  plan.phase='handoff';
  expressActorEvent(actor,'coffee','pleased');
}

function stepActorPlan(actor,plan,dt,budget) {
  if(world.time>plan.deadline){finishActorPlan(actor,false,'timeout');return;}
  if(plan.kind==='work'&&!usableWorkDesk(actor,plan.desk)){finishActorPlan(actor,false,'desk-unavailable');return;}
  if(!updateActorItemPlan(actor,plan)||!updateActorSeatPlan(actor,plan))return;
  if(plan.needsRoute){
    if(!budget.remaining)return;
    budget.remaining--;
    plan.needsRoute=false;
    actor.route=routeTo(actor,plan.point);
  }
  if(actor.route.length){
    move(actor,dt,actor.mind.hand?94:112);
    if(actor.route.length)return;
  }
  if(plan.until>world.time)return;
  if(plan.kind==='cleanup'){advanceActorCleanup(actor,plan);return;}
  if(leisureKinds.includes(plan.kind)){stepLeisure(actor,plan);return;}
  if(['pick-up','put-away','get-coffee','get-can','offer-coffee','to-plant','find-seat','to-desk'].includes(plan.phase)&&
      distance(actor,plan.point)>7){finishActorPlan(actor,false,'unreachable');return;}
  switch(plan.phase){
    case 'get-coffee':
      takeActorItem(actor,'coffee');
      traceEvolution('visit',{kind:'coffee',source:'autonomous',actor:actor.id,x:actor.x,y:actor.y});
      findCoffeeContact(actor,plan);
      break;
    case 'find-contact': findCoffeeContact(actor,plan); break;
    case 'offer-coffee': offerActorCoffee(actor,plan); break;
    case 'handoff':
      finishGift(plan.pair);
      if(world.time>=plan.pair.end){finishPair(plan.pair,'autonomous');finishActorPlan(actor,true,'handoff');}
      break;
    case 'drink': finishActorPlan(actor,true,'drink'); break;
    case 'get-can':
      takeActorItem(actor,'can');
      if(!routeForActorItem(actor,plan,'to-plant')){
        plan.phase='wait-object';plan.waitUntil=world.time+2.5;
      }
      break;
    case 'to-plant':
      if(world.watering)return;
      if(startWater(actor,plan.item)){plan.phase='pour';plan.until=world.watering.end+.05;}
      break;
    case 'pour':
      expressActorEvent(actor,'water','pleased');
      finishActorPlan(actor,true,'watered');
      break;
    case 'pick-up':
      turn(actor,direction(actor,plan.item),world.time);
      actor.motion={...reply('','scoop','',.06,'',.83),span:.64,start:world.time,end:world.time+.72};
      plan.phase='lift-item';
      plan.until=world.time+.48;
      break;
    case 'lift-item': {
      if(!takeActorItem(actor,plan.item.kind,plan.item)){finishActorPlan(actor,false,'taken');break;}
      rememberActorEvent(actor,'recovered',{kind:'recover',item:plan.item.id,x:plan.item.x,y:plan.item.y});
      if(!sendActorTo(actor,plan,recoveryDestination(plan.item),'put-away'))finishActorPlan(actor,false,'unreachable');
      break;
    }
    case 'put-away': {
      const point=recoveryDestination(plan.item);
      if(!point){finishActorPlan(actor,false,'unreachable');break;}
      if(distance(actor,point)>7){sendActorTo(actor,plan,point,'put-away');break;}
      actor.mind.hand=null;
      if(plan.item.origin)landProp(plan.item,plan.item.origin,true,plan.item.origin.facing);
      else world.items=world.items.filter(item=>item!==plan.item);
      expressActorEvent(actor,'recover','pleased',true);
      finishActorPlan(actor,true,'stored');
      break;
    }
    case 'to-desk':
      actor.furnitureRest={kind:'chair',item:plan.desk.chair};
      plan.desk.chair.facing=plan.desk.facing;
      turn(actor,plan.desk.facing,world.time);
      activity(actor,'sit',.76);
      plan.phase='desk-sit';
      plan.until=actor.nextAt;
      break;
    case 'desk-sit':
      activity(actor,'work');
      actor.eventLabel='办公';
      actor.mind.lastWork=world.time;
      plan.phase='typing';
      plan.until=world.time+15+seededOfficeValue('work:'+actor.id+':'+actor.mind.serial)*8;
      break;
    case 'typing':
      standFromFurniture(actor);
      plan.phase='rising';
      plan.until=actor.nextAt;
      break;
    case 'find-seat':
      actor.furnitureRest=plan.seat.sofa?{kind:'sofa'}:{kind:'chair',item:plan.seat.item};
      actor.seat=plan.seat.sofa??null;
      turn(actor,plan.seat.item?.facing??'front',world.time);
      activity(actor,plan.seat.sofa?'lying':'seated');
      notifyActorSeat(plan.seat.sofa,plan.seat.item);
      actor.eventLabel='休息';
      expressActorEvent(actor,'rest','pleased');
      plan.phase='resting';
      plan.until=world.time+4.5;
      break;
    case 'resting':
      actor.mind.lastRest=world.time;
      standFromFurniture(actor);
      plan.phase='rising';
      plan.until=actor.nextAt;
      break;
    case 'rising':
      finishStanding(actor);
      finishActorPlan(actor,true,'rested');
      break;
  }
}

function stepActorMinds(dt) {
  if(playerBowling())return;
  const budget={remaining:2};
  // Leave coworkers available for meetings, invitations and other shared activities.
  const capacity=Math.max(2,Math.min(5,Math.floor((world.actors.length-1)*.55)));
  const scanLitter=world.mess.pieces.length&&world.time>=world.mess.scanAt;
  if(scanLitter)world.mess.scanAt=world.time+.26;
  let cleaners=world.actors.filter(actor=>actor.mind?.plan?.kind==='cleanup').length;
  let workers=world.actors.filter(actor=>actor.mind?.plan?.kind==='work').length;
  const workSlots=Math.max(1,Math.floor(world.actors.length/3));
  let active=world.actors.filter(actor=>actor.mind?.plan).length;
  for(const actor of world.actors){
    if(isPlayerControlled(actor))continue;
    const mind=actorMind(actor);
    if(mind.plan){stepActorPlan(actor,mind.plan,dt,budget);continue;}
    if(!canStage(actor))continue;
    // A spare slot lets someone respond to a spill while the regular plans are busy.
    const cleanerSlots = activityShare('cleanup') < activityTargets.cleanup ? 2 : 1;
    if(scanLitter&&cleaners<cleanerSlots&&active<capacity+1&&world.time>=(mind.cooldown.cleanup??0)&&
        !actor.furnitureRest&&actor.activity!=='work'&&tryActorCleanup(actor)){
      cleaners++;
      active++;
      continue;
    }
    if(mind.nextAt>world.time)continue;
    mind.serial++;
    mind.nextAt=world.time+2.5+seededOfficeValue('think:'+actor.id+':'+mind.serial)*2;
    const options=evolutionCandidates(actor);
    for(const choice of options){
      if(choice.kind==='work'&&workers>=workSlots)continue;
      if(choice.kind==='hide'){
        if(!startOffice('hide',[actor,...choice.partners.map(({actor:partner})=>partner)]))continue;
        mind.cooldown.hide=world.time+36;
        traceHideInvitation(actor,choice.ranking,'autonomous');
      } else if(choice.kind==='bowling'){
        if(!startBowling(choice.leisure.mode,actor,true))continue;
      } else {
        if(active>=capacity+(choice.kind==='recover'?1:0)||!beginActorPlan(actor,choice))continue;
        active++;
        if(choice.kind==='work')workers++;
      }
      describeActorChoice(choice,options);
      break;
    }
  }
}
