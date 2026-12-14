const sprites = new Map();
const spriteEyes = {
  'crooked-cat': ['#f4d4a6', [181, 144, 39, 29], [294, 167, 35, 19]],
  'blank-duck': ['#f8e6bf', [546, 136, 22, 20], [688, 161, 22, 19]],
  'awkward-axolotl': ['#f0b4a8', [1303, 151, 47, 28], [1428, 185, 27, 17]],
  'lazy-seal': ['#eee1cf', [168, 153, 47, 19], [291, 144, 26, 10]],
  'toothy-hamster': ['#f8c387', [1710, 146, 39, 30], [1817, 143, 25, 15]],
  'three-eyed-fuzz': ['#b7d3b7', [929, 557, 36, 25], [999, 521, 27, 24], [1063, 558, 32, 27]],
};

function clamp(value, low = 0, high = 1) {
  return Math.min(high, Math.max(low, value));
}

function ease(value) {
  const t = clamp(value);
  return t * t * (3 - 2 * t);
}

async function readAtlas(src) {
  const image = new Image();
  image.src = src;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image, 0, 0);
  return { image, pixels: ctx.getImageData(0, 0, canvas.width, canvas.height) };
}

function frameInCell(atlas, cell, columns) {
  const { pixels, image } = atlas;
  const left = Math.floor((cell % columns) * pixels.width / columns);
  const right = Math.floor((cell % columns + 1) * pixels.width / columns);
  const top = Math.floor(Math.floor(cell / columns) * pixels.height / 2);
  const bottom = Math.floor((Math.floor(cell / columns) + 1) * pixels.height / 2);
  const marksX = new Uint16Array(right - left);
  const marksY = new Uint16Array(bottom - top);
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      if (pixels.data[(y * pixels.width + x) * 4 + 3] < 155) continue;
      marksX[x - left]++;
      marksY[y - top]++;
    }
  }
  const inBody = (count) => count >= 12;
  const x0 = marksX.findIndex(inBody), y0 = marksY.findIndex(inBody);
  if (x0 < 0 || y0 < 0) throw Error('An avatar cell is empty');
  const x = Math.max(left, left + x0 - 3);
  const y = Math.max(top, top + y0 - 3);
  const w = Math.min(right, left + marksX.findLastIndex(inBody) + 4) - x;
  const h = Math.min(bottom, top + marksY.findLastIndex(inBody) + 4) - y;
  const ratio = Math.min(67 / w, 72 / h);
  const coat = [];
  for (const dy of [.68, .73, .78]) for (const dx of [.35, .43, .56, .65]) {
    const offset = (Math.floor(y + h * dy) * pixels.width + Math.floor(x + w * dx)) * 4;
    const color = pixels.data.subarray(offset, offset + 4);
    if (color[3] > 220 && Math.max(color[0], color[1], color[2]) > 145) coat.push(color);
  }
  coat.sort((a,b)=>(a[0]+a[1]+a[2])-(b[0]+b[1]+b[2]));
  const tint = coat[Math.floor(coat.length / 2)];
  const torsoY = Math.floor(y + h * .76);
  let torsoLeft = w, torsoRight = 0;
  for (let col = 0; col < w; col++) {
    if (pixels.data[(torsoY * pixels.width + x + col) * 4 + 3] < 210) continue;
    if (torsoLeft === w) torsoLeft = col;
    torsoRight = col;
  }
  return { image, x, y, w, h, width: w * ratio, height: h * ratio,
    torso: torsoRight > torsoLeft ? { center:(torsoLeft+torsoRight)/(2*w), spread:(torsoRight-torsoLeft)/(2*w) }
      : { center:.5, spread:.22 },
    coat: tint ? 'rgb(' + tint[0] + ',' + tint[1] + ',' + tint[2] + ')' : '#d4baa1' };
}

async function loadSprites() {
  const [front, rear, profile, poses] = await Promise.all([
    Promise.all(atlasSources.front.map(readAtlas)), Promise.all(atlasSources.rear.map(readAtlas)), readAtlas(atlasSources.profile),
    Promise.all(Object.entries(atlasSources.poses).map(async ([kind, sources]) => [
      kind, await Promise.all(sources.map(readAtlas)),
    ])),
  ]);
  const actionAtlases = Object.fromEntries(poses);
  for (const { id, sheet, cell, sideIndex } of allAvatarSpecs) {
    const face = frameInCell(front[sheet], cell, 5);
    const back = frameInCell(rear[sheet], cell, 5);
    const side = sideIndex < 0 ? face : frameInCell(profile, sideIndex, 3);
    prepareHeldFrame(face, frontCoffeePaws[id], frontCoffeeMouths[id]);
    if (sideIndex >= 0) prepareHeldFrame(side, profileCoffeePaws[id], profileCoffeeMouths[id], true);
    sprites.set(id, {
      front: face,
      back,
      side,
      coffee: {
        hold: readPose(actionAtlases['coffee-hold'][sheet], cell, face),
        sip: readPose(actionAtlases['coffee-sip'][sheet], cell, face),
      },
      typing: {
        front: readPose(actionAtlases['typing-front'][sheet], cell, face),
        back: readPose(actionAtlases['typing-back'][sheet], cell, back),
      },
    });
  }
}

function readPose(atlas, cell, base) {
  const frame = frameInCell(atlas, cell, 5);
  const image = document.createElement('canvas');
  image.width = frame.w;
  image.height = frame.h;
  const brush = image.getContext('2d', { willReadFrequently: true });
  brush.drawImage(frame.image, frame.x, frame.y, frame.w, frame.h, 0, 0, frame.w, frame.h);
  const pixels = brush.getImageData(0, 0, frame.w, frame.h);
  retainPoseSilhouette(pixels);
  brush.putImageData(pixels, 0, 0);
  return { ...frame, image, x:0, y:0, width:base.width, height:base.height };
}

function retainPoseSilhouette({ data, width, height }) {
  const length = width * height;
  const body = new Uint8Array(length);
  const trace = new Int32Array(length);
  // Start inside the torso and leave scattered transparent-cutout residue behind.
  const centerY = Math.floor(height * .60);
  const centerX = Math.floor(width / 2);
  let seed = centerY * width + centerX;
  for (let offset = 0; data[seed*4+3] < 48 && offset < centerX; offset++) {
    if (data[(centerY*width+centerX-offset)*4+3] >= 48) seed = centerY*width+centerX-offset;
    if (data[(centerY*width+centerX+offset)*4+3] >= 48) seed = centerY*width+centerX+offset;
  }
  if (data[seed*4+3] < 48) return;
  body[seed] = 1;
  trace[0] = seed;
  let tail = 1;
  const add = next => {
    if (body[next] || data[next*4+3] < 48) return;
    body[next] = 1;
    trace[tail++] = next;
  };
  for (let head = 0; head < tail; head++) {
    const index = trace[head];
    const column = index % width;
    if (column) add(index-1);
    if (column < width-1) add(index+1);
    if (index >= width) add(index-width);
    if (index < length-width) add(index+width);
  }
  for (let index = 0; index < length; index++) {
    const alpha = index*4+3;
    if (body[index] || !data[alpha]) continue;
    const column = index % width;
    const edge = (column > 0 && body[index-1]) || (column < width-1 && body[index+1]) ||
      body[index-width] || body[index+width];
    if (!edge) data[alpha] = 0;
  }
}

async function loadOfficePhoto(src) {
  if (sprites.has(src)) return true;
  if (src.length>5500||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(src)) return false;
  const image=new Image();
  image.src=src;
  try { await image.decode(); } catch { return false; }
  if (image.naturalWidth!==96||image.naturalHeight!==96) return false;
  const frames={};
  for(const side of ['front','back','side']){
    const art=document.createElement('canvas');
    art.width=64;art.height=72;
    const brush=art.getContext('2d');
    rect(brush,17,45,30,24,10,'#8baccc','#486586',1.5);
    oval(brush,23,69,8,3,'#566f8a');
    oval(brush,41,69,8,3,'#566f8a');
    oval(brush,32,29,24,25,'#98adca','#486586',1.5);
    if(side!=='back'){
      brush.save();
      brush.beginPath();brush.ellipse(32,29,22,23,0,0,Math.PI*2);brush.clip();
      brush.drawImage(image,9,6,46,46);
      brush.restore();
    }
    frames[side]={image:art,x:0,y:0,w:64,h:72,width:64,height:72,coat:'#8baccc',torso:{center:.5,spread:.23}};
  }
  sprites.set(src,frames);
  return true;
}

function direction(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  if (Math.abs(dx) > Math.abs(dy) * .73) return dx > 0 ? 'right' : 'left';
  return dy < 0 ? 'back' : 'front';
}

function turn(actor, view, time) {
  if (actor.view === view) return;
  actor.lastView = actor.view;
  actor.view = view;
  actor.turnAt = time;
}

function paintEyes(ctx, id, f, lid, oneEye) {
  if (!spriteEyes[id]) return;
  const [tint, ...eyes] = spriteEyes[id];
  for (const [index, [x, y, rx, ry]] of eyes.entries()) {
    if (oneEye && index === 0) continue;
    const eyeX = (x - f.x) * f.width / f.w - f.width / 2;
    const eyeY = (y - f.y) * f.height / f.h - f.height;
    const eyeW = (rx + 4) * f.width / f.w, eyeH = (ry + 4) * f.height / f.h;
    ctx.save(); ctx.globalAlpha *= lid;
    oval(ctx, eyeX, eyeY, eyeW, eyeH, tint);
    ctx.beginPath(); ctx.moveTo(eyeX - eyeW * .76, eyeY);
    ctx.quadraticCurveTo(eyeX, eyeY + eyeH * .7, eyeX + eyeW * .76, eyeY);
    ctx.lineWidth = 1.6; ctx.lineCap = 'round'; ctx.strokeStyle = '#5b4034'; ctx.stroke();
    ctx.restore();
  }
}

function actorFrame(actor, view = actor.view) {
  return sprites.get(actor.spriteKey)[view === 'back' ? 'back' : view === 'front' ? 'front' : 'side'];
}

function paintView(ctx, actor, view, alpha, pose, hasGrip) {
  const frame = actorFrame(actor, view);
  const gripBody = hasGrip ? frame.gripBody : null;
  const { image, w, h } = gripBody ?? frame;
  const { width: dw, height: dh } = frame;
  const x = gripBody ? 0 : frame.x;
  const y = gripBody ? 0 : frame.y;
  ctx.save();
  ctx.globalAlpha *= alpha;
  if (view === 'left') ctx.scale(-1, 1);
  const footHeight = Math.round(h * .17);
  const upperHeight = h - footHeight;
  if (pose.stride || pose.kick) {
    const upperDisplay = dh * upperHeight / h;
    ctx.drawImage(image, x, y, w, upperHeight, -dw / 2, -dh, dw, upperDisplay);
    const footDisplay = dh - upperDisplay;
    for (const side of [-1, 1]) {
      const half = side < 0 ? 0 : .5;
      const step = Math.max(0, pose.stride * side);
      const kick = side > 0 ? pose.kick : 0;
      const profile = view === 'left' || view === 'right';
      ctx.drawImage(image, x + w * half, y + upperHeight - 4, w * .5, footHeight + 4,
        -dw / 2 + dw * half + side * step * .42 + kick * (profile ? 1 : .28),
        -footDisplay - step - 1 - kick * (profile ? .40 : .66), dw * .5, footDisplay + 1);
    }
  } else ctx.drawImage(image, x, y, w, h, -dw / 2, -dh, dw, dh);
  if (view === 'front' && pose.lids > 0) paintEyes(ctx, actor.avatarId, frame, pose.lids, pose.oneEye);
  ctx.restore();
}

function actorArtHeight(actor) {
  if (isRestingOnSofa(actor)) {
    const pose = motionPose(actor, world.time);
    const frame = actorFrame(actor);
    return pose.lift - pose.bounce + frame.height * pose.height * Math.cos(pose.lean) +
      frame.width * pose.width / 2 * Math.abs(Math.sin(pose.lean));
  }
  const seated = ['work', 'sit', 'seated', 'stand'].includes(actor.activity) || meetingChairFor(actor);
  return sprites.get(actor.spriteKey).front.height * (seated ? .88 : 1);
}

function pointOnActor(actor, point, footMargin = 3) {
  const dx = point.x - actor.x;
  const dy = point.y - actor.y;
  if (!isRestingOnSofa(actor)) {
    return Math.abs(dx) < Math.max(21, sprites.get(actor.spriteKey).front.width * .48) &&
      dy <= footMargin && dy >= -actorArtHeight(actor);
  }
  const pose = motionPose(actor, world.time);
  const frame = actorFrame(actor);
  const y = dy + pose.lift - pose.bounce;
  const cos = Math.cos(pose.lean);
  const sin = Math.sin(pose.lean);
  const localX = dx * cos + y * sin;
  const localY = -dx * sin + y * cos;
  return Math.abs(localX) <= frame.width * pose.width / 2 &&
    localY >= -frame.height * pose.height && localY <= footMargin;
}

function isRestingOnSofa(actor) {
  return Boolean(actor.seat && ['sleeping', 'waking', 'lying', 'sofa-rise'].includes(actor.activity));
}

function motionPose(actor, time) {
  const wave = Math.sin(time * 2.05 + actor.phase);
  const step = Math.sin(actor.steps);
  const blink = (time + actor.phase) % 4.2;
  const pose = {
    bounce: actor.moving ? -Math.abs(step) * 3.6 : wave * .85,
    lean: actor.moving ? step * .06 : 0, width: 1, height: 1,
    lift: 0, stride: actor.moving ? step * 2.8 : 0, kick: 0,
    lids: blink < .18 ? Math.sin(blink / .18 * Math.PI) : 0, oneEye: false, reach: 0, fx: '',
  };
  const age = time - actor.activityAt;
  const workSeated = actor.activity === 'sit' || actor.activity === 'seated' ? ease(age / (actor.activity === 'sit' ? .64 : .43))
    : actor.activity === 'stand' ? 1 - ease(age / (actor.nextAt - actor.activityAt)) : Number(actor.activity === 'work');
  const seated = meetingChairFor(actor) ? ease((time - actor.meetingSeatedAt) / .36) : workSeated;
  if (seated) {
    pose.height -= .12 * seated;
    pose.width += seated * .02;
    pose.bounce += 1.5 * seated;
  }
  if (actor.activity === 'work' && !actor.motion) {
    pose.lean += typingBeat(actor, time) * .015;
  }
  if (actor.activity === 'sleeping' || actor.activity === 'lying') {
    const settling = ease(age / .66);
    pose.lift = (actor.seat.y - sofaCushionY) * settling;
    pose.lean = (actor.seat?.id === 'left' ? .58 : -.58) * settling;
    pose.height = 1 - .23 * settling + wave * .018;
    pose.lids = actor.activity === 'lying' ? .86 * settling : settling;
  }
  if (actor.activity === 'waking' || actor.activity === 'sofa-rise') {
    const duration = actor.activity === 'sofa-rise' ? actor.nextAt - actor.activityAt : actor.avatarId === 'blank-duck' ? .35 : .72;
    const rise = ease(age / duration);
    pose.lift = (actor.seat.y - sofaCushionY) * (1 - rise);
    pose.lean = (actor.seat?.id === 'left' ? .58 : -.58) * (1 - rise);
    pose.height = .77 + rise * .23;
    pose.lids = 1 - rise * .88;
    pose.oneEye = true;
    pose.bounce -= Math.sin(rise * Math.PI) * 5;
  }
  if (!actor.motion) {
    if (actor.activity === 'daydream') pose.lean += wave * .055;
    if (actor.activity === 'shy') pose.height -= .03 + wave * .015;
    if (actor.activity === 'tidy') pose.reach = .26 + Math.max(0, wave) * .17;
    if (actor.activity === 'curious') pose.bounce -= Math.max(0, wave - .6) * 4;
    if (actor.eventProp === 'phone') {
      pose.lean += .13 + wave * .035;
      pose.height *= .96;
    }
    const job = world.autonomy.job;
    if (job?.actor === actor && job.phase === 'pick-note') {
      const bend = Math.sin(clamp((job.nextAt - time) / .42) * Math.PI);
      pose.height -= .15 * bend;
      pose.lean += .21 * bend;
      pose.bounce += 8 * bend;
    }
    if (job?.actor === actor && ['sort', 'brew'].includes(job.phase)) {
      pose.reach = .4 + Math.abs(Math.sin(time * 14)) * .35;
    }
    return pose;
  }
  const { cue, gesture, beat, span, start, boost } = actor.motion;
  const elapsed = time - start;
  const wind = ease(elapsed / Math.max(.1, beat));
  const effort = Math.sin(clamp((elapsed - beat) / span) * Math.PI);
  if (elapsed <= beat) {
    if (cue === 'startle') { pose.bounce -= Math.sin(wind * Math.PI) * 9; pose.lean -= wind * .11; pose.fx = '!'; }
    if (cue === 'hesitate') { pose.height -= wind * .08; pose.lean -= wind * .08; pose.fx = '…'; }
    if (cue === 'inspect') { pose.lean += wind * .13; pose.fx = '?'; }
    if (cue === 'side-eye') pose.lean -= Math.sin(wind * Math.PI) * .10;
  }
  if (gesture === 'wave') { pose.reach += .62 * effort * boost; pose.lean += effort * .08; }
  if (gesture === 'nod') { pose.height -= effort * .095; pose.lean += effort * .13; }
  if (gesture === 'scoop') { pose.height -= effort * .23; pose.lean += effort * .22; pose.bounce += effort * 9; pose.reach += effort * .73; }
  if (gesture === 'kick') {
    const side = actor.view === 'left' ? -1 : 1;
    pose.kick = effort * 21;
    pose.lean -= side * (.12 * wind + .22 * effort) * (1 - ease((elapsed - beat) / span));
    pose.bounce -= effort * 4;
  }
  if (gesture === 'recoil') {
    pose.lean += (actor.view === 'right' ? -1 : 1) * effort * .39;
    pose.bounce -= effort * 10;
    pose.height -= effort * .09;
    if (effort > .48) pose.fx = 'spark';
  }
  if (gesture === 'highfive') { pose.reach += effort * boost; pose.bounce -= effort * 8 * boost; pose.fx = 'spark'; }
  if (gesture === 'jump') { pose.bounce -= effort * 17 * boost; pose.reach += effort * .78; pose.lean += effort * .18; pose.fx = 'spark'; }
  if (gesture === 'receive') { pose.reach += effort * .7; pose.lean += effort * .12; }
  if (gesture === 'snug') { pose.height -= effort * .11; pose.lean -= effort * .19; pose.lids = .35 + effort * .4; }
  if (gesture === 'stretch') { pose.height += effort * .13; pose.bounce -= 6 * effort; pose.reach = .33 * effort; }
  if (gesture === 'grin' || gesture === 'proud') {
    pose.bounce -= 5 * effort;
    pose.lids = effort * .85;
    pose.reach += effort * .52;
    pose.fx = 'spark';
  }
  return pose;
}

function paintGesture(ctx, actor, pose, y, time, hasGrip) {
  const sign = actor.view === 'left' ? -1 : 1;
  const amount = clamp(pose.reach);
  if (!hasGrip && amount > .20) {
    const x = actor.x + sign * (17 + amount * 15);
    const handY = y - 16 - amount * 22;
    const tint = spriteEyes[actor.avatarId]?.[0] ?? '#c8c5aa';
    oval(ctx, x, handY, 4.7, 3.6, tint, '#755344', .85);
    if (amount > .56) poly(ctx, [[x + sign * 4, handY - 3], [x + sign * 9, handY - 6]], null, '#e6ad6b', 1.4);
  }
  if (pose.fx && pose.fx !== 'spark') textAt(ctx, pose.fx, actor.x + sign * 33, y - 59, 17, '#5879a6');
  if (pose.fx === 'spark') {
    const float = Math.sin(time * 10 + actor.phase) * 2;
    for (const [dx, dy] of [[33, -61], [-29, -51]]) {
      const x = actor.x + dx, starY = y + dy + float;
      poly(ctx, [[x-4,starY],[x,starY-5],[x+4,starY],[x,starY+5]], '#e3ad64');
    }
  }
}

function paintCoffeeArtwork(ctx, frame, lift) {
  if (!lift) {
    ctx.drawImage(frame.image, frame.x, frame.y, frame.w, frame.h, -frame.width / 2, -frame.height, frame.width, frame.height);
    return;
  }
  // Bring the two drawn cup heights together at the frame switch.
  const shift = lift > .58 ? 2.7 * (1 - lift) / .42 : -2.7 * lift / .58;
  paintArtworkHands(ctx, frame, [.52,.69,.91], shift, shift);
}

function paintTypingArtwork(ctx, frame, beat) {
  paintArtworkHands(ctx, frame, [.65,.79,.90], Math.max(0, -beat) * 1.25, Math.max(0, beat) * 1.25);
}

function paintArtworkHands(ctx, frame, bands, leftShift, rightShift) {
  const { image, x, y, w, h, width, height } = frame;
  const [shoulders, wrists, feet] = bands.map(band => Math.round(h * band));
  const scale = height / h;
  const top = -height;
  ctx.drawImage(image, x, y, w, shoulders, -width/2, top, width, shoulders*scale);
  ctx.drawImage(image, x, y+feet, w, h-feet, -width/2, top+feet*scale, width, (h-feet)*scale);
  const split = Math.floor(w / 2);
  for (const [start, span, shift] of [[0,split,leftShift],[split,w-split,rightShift]]) {
    const left = -width/2 + start/w*width, drawWidth = span/w*width;
    ctx.drawImage(image, x+start, y+shoulders, span, wrists-shoulders,
      left, top+shoulders*scale, drawWidth, (wrists-shoulders)*scale+shift);
    ctx.drawImage(image, x+start, y+wrists, span, feet-wrists,
      left, top+wrists*scale+shift, drawWidth, (feet-wrists)*scale-shift);
  }
}

function paintActor(ctx, actor, active, time) {
  const pose = motionPose(actor, time);
  const bowlRoll = world.bowling?.roll;
  const roll = actor.kickRoll ?? (bowlRoll?.launcher === actor ? bowlRoll : null);
  if (roll && time >= roll.start) {
    const t = clamp((time - roll.start) / roll.span);
    const tuck = actor.kickRoll ? Math.sin(t * Math.PI) ** .5 : 1;
    pose.lean = t * Math.PI * (actor.kickRoll ? 4 : 6) * (roll.spin ?? 1);
    pose.height *= 1 - tuck * .32;
    pose.width *= 1 - tuck * .20;
    pose.bounce -= (Math.abs(Math.sin(pose.lean)) * 15 + 21) * tuck;
  }
  if (actor.knock) {
    const f = clamp((time - actor.knock.start) / (actor.knock.end - actor.knock.start));
    const tilt = Math.sin(f ** .65 * Math.PI);
    pose.lean = actor.knock.side * tilt * 1.65;
    pose.height -= tilt * .22;
    pose.bounce -= tilt * 10 + tilt * 14;
  }
  const dizzy = actor.dizzy && time >= actor.dizzy.start && time < actor.dizzy.until;
  if (dizzy && !actor.knock) {
    pose.lean += Math.sin(time * 17) * .14;
    pose.lids = .57;
  }
  const coffee = coffeePose(actor, time);
  const can = coffee === null ? wateringCanPose(actor, time) : null;
  const hasGrip = coffee !== null || Boolean(can);
  const art = sprites.get(actor.spriteKey);
  const coffeeFrame = coffee !== null && (actor.view === 'front' || actor.received?.item === 'coffee')
    ? art.coffee?.[coffee > .58 ? 'sip' : 'hold'] : null;
  const typingFrame = !hasGrip && actor.activity === 'work' && !actor.motion ? art.typing?.[actor.view] : null;
  if (coffee && actor.view !== 'back') {
    pose.lean += (actor.view === 'left' ? -1 : 1) * coffee * .045;
    pose.lids = Math.max(pose.lids, coffee * .20);
  }
  const x = actor.x;
  const y = actor.y - pose.lift + pose.bounce;
  oval(ctx, x + 3, actor.y - pose.lift + 1, actor.activity === 'sleeping' ? 24 : 19, 4.7, '#334c6935');
  if (active) oval(ctx, x, actor.y + 2, 21, 6, '#e9f3ff6b', '#5590ee', 2);
  ctx.save();
  ctx.translate(x, y); ctx.rotate(pose.lean); ctx.scale(pose.width, pose.height);
  const turnMix = ease((time - actor.turnAt) / .22);
  let nozzle;
  if (can && actor.view === 'back') nozzle = paintWaterGrip(ctx, actor, can);
  if (coffeeFrame) paintCoffeeArtwork(ctx, coffeeFrame, coffee);
  else if (typingFrame) paintTypingArtwork(ctx, typingFrame, typingBeat(actor, time));
  else {
    if (turnMix < 1 && actor.lastView !== actor.view) paintView(ctx, actor, actor.lastView, 1 - turnMix, pose, hasGrip);
    paintView(ctx, actor, actor.view, turnMix, pose, hasGrip);
  }
  if (can && actor.view !== 'back') nozzle = paintWaterGrip(ctx, actor, can);
  if (coffee !== null && !coffeeFrame && actor.view !== 'back') paintCoffeeGrip(ctx, actor, coffee);
  ctx.restore();
  if (can?.water && can.tilt > .5) paintWaterFlow(ctx, can.water, nozzle, actor, pose, y, time);
  paintGesture(ctx, actor, pose, y, time, hasGrip);
  if (dizzy) paintDizzy(ctx, x, y - actorFrame(actor).height * pose.height - 7, actor.dizzy, time);
  if (actor.activity === 'sleeping') {
    for (let i = 0; i < 2; i++) {
      const drift = (time * .65 + i / 2) % 1;
      ctx.save(); ctx.globalAlpha = Math.sin(drift * Math.PI) * .75;
      textAt(ctx, i ? 'z' : 'Z', x + 34 + drift * 12, y - 36 - drift * 26, 12 + drift * 4, '#697fa4');
      ctx.restore();
    }
  }
  return hasGrip;
}

function paintDizzy(ctx, x, y, dizzy, time) {
  const elapsed = time - dizzy.start;
  ctx.save();
  ctx.globalAlpha *= Math.min(ease(elapsed / .14), ease((dizzy.until - time) / .24));
  oval(ctx, x, y, 23, 6.5, null, '#b88636', 1.2);
  for (let index = 0; index < 3; index++) {
    const angle = elapsed * 8 + index * Math.PI * 2 / 3;
    const sx = x + Math.cos(angle) * 23;
    const sy = y + Math.sin(angle) * 6.5;
    const outline = Array.from({ length: 10 }, (_, point) => {
      const rotation = point * Math.PI / 5 - Math.PI / 2;
      const radius = point % 2 ? 2.4 : 5.3;
      return [sx + Math.cos(rotation) * radius, sy + Math.sin(rotation) * radius];
    });
    poly(ctx, outline, '#ffde87', '#926622', 1);
  }
  ctx.restore();
}

function portraitFor(id) {
  const frame = sprites.get(id).front;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 76;
  const ctx = canvas.getContext('2d');
  const scale = Math.min(63 / frame.width, 63 / frame.height);
  const w = frame.width * scale, h = frame.height * scale;
  ctx.drawImage(frame.image, frame.x, frame.y, frame.w, frame.h, (76 - w) / 2, (76 - h) / 2, w, h);
  return canvas.toDataURL();
}
