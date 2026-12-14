const characterSprites = new Map();
const characterBacks = new Map();

// Coordinates refer to the original two sprite atlases, including the gutters.
const eyesByCharacter = {
  'crooked-cat': ['#f5c991', [181, 144, 39, 29, -.17], [294, 167, 35, 19, .15, '#f8ddaf']],
  'blank-duck': ['#f8e6bf', [546, 136, 22, 20, -.15], [688, 161, 22, 19, .14]],
  'sleepy-frog': ['#adb666', [926, 133, 63, 24, -.23], [1076, 137, 53, 17, .24]],
  'scruffy-bunny': ['#f1dbb9', [1318, 190, 28, 24, -.26], [1406, 188, 22, 12, .08]],
  'goofy-dog': ['#f2d1a4', [1700, 155, 47, 39, -.32], [1822, 158, 31, 21, .26]],
  'blank-capybara': ['#cc9566', [135, 519, 36, 14, -.16], [332, 520, 18, 10, .22]],
  'clumsy-panda': ['#785b4b', [561, 548, 37, 31, -.43], [684, 521, 20, 17, -.2]],
  'snort-pig': ['#f2ada1', [913, 527, 41, 35, -.4], [1067, 543, 27, 18, .55]],
  'dazed-penguin': ['#776b77', [1303, 534, 58, 49, -.38], [1444, 548, 41, 25, .07, '#f6e0c0']],
  'shy-hedgehog': ['#f4d0a4', [1686, 553, 40, 27, -.4], [1820, 561, 26, 15, .29]],
  'lazy-seal': ['#eee1cf', [168, 153, 47, 19, -.3], [291, 144, 26, 10, .06]],
  'grumpy-owl': ['#ecd2ae', [550, 171, 56, 51, .2], [668, 183, 33, 29, .15]],
  'tiny-dinosaur': ['#9eaf71', [925, 163, 44, 33, -.33], [1076, 138, 28, 22, -.27]],
  'awkward-axolotl': ['#f0b4a8', [1303, 151, 47, 28, -.49], [1428, 185, 27, 17, .23]],
  'toothy-hamster': ['#f8c387', [1710, 146, 39, 30, -.43], [1817, 143, 25, 15, -.27]],
  'floppy-goat': ['#f3dabb', [162, 533, 42, 33, -.37], [270, 550, 30, 18, .38]],
  'one-eyed-dumpling': ['#cda3d6', [602, 544, 71, 49, -.3]],
  'three-eyed-fuzz': ['#b7d3b7', [929, 557, 36, 25, -.28], [999, 521, 27, 24, -.28], [1063, 558, 32, 27, .25]],
  'squishy-slime': ['#edab88', [1325, 566, 21, 15, -.39], [1414, 530, 21, 16, -.3]],
  'horned-bean': ['#f5cb7c', [1721, 536, 28, 24, -.33], [1832, 542, 15, 10, .3]],
};

async function loadCharacterSprites() {
  await Promise.all([loadAtlasViews(spriteSheets, characterSprites), loadAtlasViews(rearSpriteSheets, characterBacks)]);
}

async function loadAtlasViews(sources, sprites) {
  const sheets = await Promise.all(sources.map(async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    return image;
  }));
  if (sheets.length * 10 !== avatarCatalog.length) throw Error('Character catalog and sprite atlases do not match');

  for (const [sheetIndex, image] of sheets.entries()) {
    const atlas = document.createElement('canvas');
    atlas.width = image.naturalWidth;
    atlas.height = image.naturalHeight;
    const ctx = atlas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, atlas.width, atlas.height);
    for (let index = 0; index < 10; index++) {
      const col = index % 5;
      const row = Math.floor(index / 5);
      const left = Math.floor(col * atlas.width / 5);
      const top = Math.floor(row * atlas.height / 2);
      const right = Math.floor((col + 1) * atlas.width / 5);
      const bottom = Math.floor((row + 1) * atlas.height / 2);
      const frame = spriteFrame(pixels, left, top, right, bottom);
      const scale = Math.min(57 / frame.width, 65 / frame.height);
      const { id } = avatarCatalog[sheetIndex * 10 + index];
      sprites.set(id, { image, frame, width: frame.width * scale, height: frame.height * scale });
    }
  }
}

function spriteFrame(pixels, left, top, right, bottom) {
  const columns = new Uint16Array(right - left);
  const rows = new Uint16Array(bottom - top);
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      if (pixels.data[(y * pixels.width + x) * 4 + 3] < 128) continue;
      columns[x - left]++;
      rows[y - top]++;
    }
  }
  const visible = (count) => count >= 12;
  const xStart = columns.findIndex(visible);
  const yStart = rows.findIndex(visible);
  if (xStart < 0 || yStart < 0) throw Error('An atlas cell has no visible character');
  const x = Math.max(left, left + xStart - 3);
  const y = Math.max(top, top + yStart - 3);
  const xEnd = Math.min(right, left + columns.findLastIndex(visible) + 4);
  const yEnd = Math.min(bottom, top + rows.findLastIndex(visible) + 4);
  return { x, y, width: xEnd - x, height: yEnd - y };
}

function drawCharacter(ctx, id, x, y, pose = {}) {
  const { scale = 1, bob = 0, lean = 0, stretch = 0, lids = 0, wink = false, rear = false } = pose;
  const { image, frame, width, height } = (rear ? characterBacks : characterSprites).get(id);
  const w = width * scale;
  const h = height * scale;
  ctx.save();
  ctx.translate(x, y + bob);
  ctx.rotate(lean);
  ctx.scale(1 - stretch * .48, 1 + stretch);
  ctx.drawImage(image, frame.x, frame.y, frame.width, frame.height, -w / 2, -h, w, h);
  if (!rear && lids > 0) drawLids(ctx, id, frame, w, h, lids, wink);
  ctx.restore();
}

function drawLids(ctx, id, frame, w, h, closed, wink) {
  const [skin, ...eyes] = eyesByCharacter[id];
  for (const [index, [x, y, rx, ry, angle, tint = skin]] of eyes.entries()) {
    if (wink && index > 0) break;
    const rX = (rx + 4) * w / frame.width;
    const rY = (ry + 4) * h / frame.height;
    ctx.save();
    ctx.translate((x - frame.x) * w / frame.width - w / 2, (y - frame.y) * h / frame.height - h);
    ctx.rotate(angle * .62);
    ctx.globalAlpha *= closed;
    oval(ctx, 0, 0, rX, rY, tint);
    ctx.beginPath();
    ctx.moveTo(-rX * .76, .4);
    ctx.quadraticCurveTo(0, wink ? -rY * .55 : rY * .52, rX * .76, .4);
    ctx.strokeStyle = '#5a4032';
    ctx.lineWidth = 1.25;
    ctx.lineCap = 'round';
    ctx.stroke();
    ctx.restore();
  }
}

function drawTyping(ctx, actor, time, direction) {
  const x = actor.x + Math.sin(direction) * 24;
  const y = actor.y - Math.cos(direction) * 32;
  const tint = eyesByCharacter[actor.id][0];
  for (const side of [-1, 1]) {
    const tap = Math.sin(time * 15 + actor.phase + side * 1.4);
    oval(ctx, x + side * 14, y - 13 + tap * 2.8, 3.5, 2.5, tint, '#725443', .65);
    line(ctx, [[x + side * 20, y - 16], [x + side * 24, y - 18 - tap * 2]], '#6c9ccc', 1.2);
  }
}

function drawHabit(ctx, actor, kind, age) {
  const { x, y } = actor;
  const wave = Math.sin(age * 6);
  if (kind === 'coffee') {
    const mugY = y - 18 - Math.max(0, wave) * 9;
    rounded(ctx, x + 10, mugY - 6, 10, 10, 2.2, '#e3d5bc', '#9d8370', 1);
    oval(ctx, x + 21, mugY - 2, 2.7, 2.6, '#f6f4ea', '#9d8370', .9);
    line(ctx, [[x + 14, mugY - 9], [x + 16 + wave * 1.6, mugY - 14]], '#b4a3a0', 1.2);
  }
  if (kind === 'tidying') {
    rounded(ctx, x - 19, y - 9, 27, 5, 2, '#b6c9df', '#7d98b9', 1);
    rounded(ctx, x - 16 + wave * 2, y - 14, 23, 5, 2, '#e6d6a7', '#b0a27f', 1);
  }
  if (kind === 'daydreaming') label(ctx, '…', x + 28, y - 39 + wave * 2, 16, '#7896bc', 750);
  if (kind === 'peeking') {
    line(ctx, [[x + 26, y - 34], [x + 31, y - 38 + wave * 1.6]], '#8faacf', 1.4);
    line(ctx, [[x + 26, y - 27], [x + 32, y - 29]], '#a1b8d7', 1.2);
  }
  if (kind === 'fidgeting') burst(ctx, x + 24, y - 20 + wave * 5, 3.5, '#e2b66b');
  if (kind === 'squishing') oval(ctx, x + 28, y - 5 - wave * 4, 2.9, 2.2, '#e9b89a', '#bf8d78', .8);
}

function actorScale(actor) {
  return actor.work?.seated ? .82 : 1;
}

function deskFacing(actor) {
  if (!actor.work?.seated) return null;
  const { computer } = actor.work;
  return Math.atan2(computer.x - actor.x, actor.y - (computer.y - computer.dock));
}

function drawRollingActor(ctx, actor, roll) {
  const slime = actor.id === 'squishy-slime';
  const roundSprite = actor.id === 'toothy-hamster' || actor.id === 'one-eyed-dumpling';
  const scale = roundSprite ? .73 : .77;
  const halfHeight = characterSprites.get(actor.id).height * scale / 2;
  const step = roll.distance / 16.5;
  const bounce = Math.abs(Math.sin(step)) * (slime ? 5 : 2.6);
  oval(ctx, actor.x, actor.y, 19, 5, '#36557c48');
  line(ctx, [[actor.x - 28, actor.y - 8], [actor.x - 18, actor.y - 8]], '#a2bfee', 1.6);
  ctx.save();
  ctx.translate(actor.x, actor.y - halfHeight - bounce);
  ctx.rotate(step);
  ctx.scale(slime ? 1 + Math.sin(step * 2) * .13 : 1, slime ? .81 : .87);
  drawCharacter(ctx, actor.id, 0, halfHeight, { scale, lids: roundSprite ? .78 : 0 });
  ctx.restore();
}

function drawActivity(ctx, actor, time, kind, mood, age) {
  const { x, y } = actor;
  drawHabit(ctx, actor, kind, age);
  if (kind === 'sleeping' || kind === 'drowsy') {
    for (let i = 0; i < (kind === 'sleeping' ? 3 : 2); i++) {
      const travel = (age * .66 + i / 3) % 1;
      ctx.save();
      ctx.globalAlpha = Math.sin(travel * Math.PI) * .85;
      label(ctx, kind === 'sleeping' ? 'Z' : '·', x + 26 + travel * 15, y - 29 - travel * 26, 10 + travel * 6, '#607eac', 750);
      ctx.restore();
    }
  }
  if (kind === 'stretching') {
    for (const side of [-1, 1]) {
      line(ctx, [[x + side * 24, y - 19], [x + side * 31, y - 27]], '#7e9bbf', 1.7);
      line(ctx, [[x + side * 19, y - 24], [x + side * 22, y - 33]], '#9fb8d5', 1.5);
    }
  }
  if (mood === 'surprised' || mood === 'tumbled') label(ctx, '!', x + 28, y - 39, 18, '#ca8d49', 800);
  if (mood === 'happy' || mood === 'excited') {
    const lift = Math.sin(time * 9 + actor.phase) * 2;
    burst(ctx, x + 25, y - 41 + lift, 5, '#cf9a4e');
    burst(ctx, x - 26, y - 27 - lift, 3.7, '#dfac69');
  }
}

function drawActor(ctx, actor, active, time) {
  const roll = bowlingActorRoll(actor);
  if (roll) {
    drawRollingActor(ctx, actor, roll);
    return;
  }
  const { kind, since } = actor.activity;
  const age = time - since;
  const mood = actor.expression?.until > time ? actor.expression.kind : '';
  const direction = deskFacing(actor);
  const rear = direction !== null && !mood;
  const cycle = Math.sin(actor.step * 1.7);
  const gesture = actor.gesture > 0 ? Math.sin(Math.min(1, actor.gesture * 1.6) * Math.PI) : 0;
  const wave = Math.sin(time * 2.3 + actor.phase);
  let bounce = actor.moving ? -2.9 * Math.abs(cycle) : wave * .6;
  let lean = actor.reaction > 0 ? actor.kickX * actor.reaction * .24
    : actor.moving ? actor.facing * .055 + cycle * .04 : actor.facing * gesture * .1;
  let stretch = actor.moving ? cycle * .035 : gesture * .025;
  const blink = (time + actor.phase * 1.7) % 4.8;
  let lids = blink < .2 ? Math.sin(blink / .2 * Math.PI) : 0;
  let wink = false;
  const scale = actorScale(actor);
  if (kind === 'working' && !mood) {
    lean = Math.sin(time * 7 + actor.phase) * .042;
    bounce = wave * .95 + 1.1;
    stretch -= .035;
  }
  if (kind === 'drowsy') {
    const nod = (1 + Math.sin(age * 4.4)) / 2;
    lean = actor.facing * (.09 + .26 * nod);
    bounce = 1 + nod * 5.5;
    stretch = -.07 - nod * .08;
    lids = Math.max(.38, nod);
  }
  if (kind === 'sleeping') {
    lean = actor.facing * (.49 + wave * .02);
    bounce = 6 + wave * 1.3;
    stretch = -.24 + wave * .027;
    lids = 1;
  }
  if (kind === 'stretching') {
    const rising = Math.sin(Math.min(1, age / 2) * Math.PI);
    bounce = -9 * rising;
    stretch = .15 * rising;
  }
  if (kind === 'fidgeting') bounce = -7 * Math.abs(Math.sin(age * 7));
  if (kind === 'squishing') stretch = Math.sin(age * 7) * .14 - .04;
  if (kind === 'coffee' || kind === 'tidying' || kind === 'daydreaming' || kind === 'peeking') {
    lean = actor.facing * Math.sin(age * 2.2) * (kind === 'peeking' ? .2 : .1);
  }
  if (mood === 'tumbled') {
    const recoil = Math.max(0, 1 - (time - actor.expression.since) / 1.13);
    lean = (actor.kickX < 0 ? -1 : 1) * recoil * 1.35;
    bounce = -9 * Math.sin(recoil * Math.PI);
    stretch = -.17 * recoil;
    lids = recoil * .85;
  }
  if (mood === 'surprised') {
    const pulse = Math.max(0, 1 - (time - actor.expression.since) * 2.6);
    bounce -= 8 * pulse;
    stretch += .12 * pulse;
    lids = 0;
  }
  if (mood === 'happy' || mood === 'excited') {
    wink = true;
    lids = .92 * Math.sin(Math.min(1, (time - actor.expression.since) * 1.8) * Math.PI);
  }
  oval(ctx, actor.x, actor.y, 20, 5.3, '#32476330');
  if (active || bowlingActorAtLaunch(actor)) oval(ctx, actor.x, actor.y + 1, 23, 7, '#dceaff68', '#427cd6', 2);
  if (rear && kind === 'working') drawTyping(ctx, actor, time, direction);
  drawCharacter(ctx, actor.id, actor.x, actor.y, {
    scale, bob: bounce - gesture * 5, lean: lean + (rear ? direction * .35 : 0), stretch, lids, wink, rear,
  });
  drawActivity(ctx, actor, time, kind, mood, age);
  if (actor.held) {
    const isChair = actor.held.type === 'chair';
    drawItem(ctx, actor.held.type, actor.x + actor.facing * (isChair ? 18 : 15), actor.y + (isChair ? 5 : -7) + bounce, .82, actor.facing * .05);
  }
}

function characterPortrait(id) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 96;
  const { width, height } = characterSprites.get(id);
  drawCharacter(canvas.getContext('2d'), id, 48, 86, { scale: Math.min(76 / width, 76 / height) });
  return canvas.toDataURL();
}
