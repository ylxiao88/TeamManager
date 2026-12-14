const ROOM = { width: 1040, height: 600 };
const WALK = { left: 32, right: 1008, top: 159, bottom: 566 };
const ink = '#35465d';
const officeFont = 'Inter, "Microsoft YaHei UI", "PingFang SC", sans-serif';
const deskStationXs = [193, 281, 372, 464];
const deskRows = [
  { row: 'A', pcY: 269, chairY: 367, approachY: 350, keyboardY: 279, labelY: 296,
    ids: ['left-pc', 'middle-left-pc', 'middle-right-pc', 'right-pc'] },
  { row: 'B', pcY: 232, chairY: 199, approachY: 202, keyboardY: 221, labelY: 240,
    ids: ['rear-left-pc', 'rear-middle-left-pc', 'rear-middle-right-pc', 'rear-right-pc'] },
];
const deskStations = deskRows.flatMap(({ ids, ...layout }) => deskStationXs.map((x, index) => ({
  ...layout, x, id: ids[index], label: layout.row + (index + 1),
})));
const workSeat = { x: deskStations[0].x, y: 353 };
const chairHome = { x: 193, y: 439 };
const meetingSeats = [
  { x: 569, y: 309, chair: { id: 'meeting-chair-1', x: 566, y: 321, facing: 'back' } },
  { x: 646, y: 310, chair: { id: 'meeting-chair-2', x: 649, y: 322, facing: 'back' } },
  { x: 610, y: 203, chair: { id: 'meeting-chair-3', x: 610, y: 194, facing: 'front' } },
  { x: 675, y: 266, chair: { id: 'meeting-chair-4', x: 686, y: 269, facing: 'left' } },
];
const sofaSeats = {
  left: { id: 'left', name: '黄靠垫', x: 747, y: 292 },
  right: { id: 'right', name: '绿靠垫', x: 866, y: 292 },
};
const sofaSeat = sofaSeats.right;
const sofaCushionY = 269;
const sofaFrontDepth = sofaSeat.y - 1;
const supplies = {
  coffee: { name: '咖啡', x: 899, surfaceY: 379, depth: 422, approach: { x: 898, y: 450 }, hit: [847, 341, 108, 43] },
  folder: { name: '资料', x: 421, surfaceY: 261, depth: 330, approach: { x: 422, y: 348 } },
  can: { name: '水壶', x: 105, surfaceY: 326, depth: 367, approach: { x: 109, y: 382 } },
  printer: { name: '打印机', x: 568, surfaceY: 399, depth: 441, approach: { x: 613, y: 408 } },
};
const looseNote = { x: 344, y: 434 };

function rect(ctx, x, y, w, h, r, fill, stroke, width = 1) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.lineWidth = width; ctx.strokeStyle = stroke; ctx.stroke(); }
}

function oval(ctx, x, y, rx, ry, fill, stroke, width = 1) {
  ctx.beginPath(); ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.lineWidth = width; ctx.strokeStyle = stroke; ctx.stroke(); }
}

function poly(ctx, points, fill, stroke, width = 1) {
  ctx.beginPath(); ctx.moveTo(...points[0]);
  for (const point of points.slice(1)) ctx.lineTo(...point);
  if (fill) { ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = width; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.stroke(); }
}

function textAt(ctx, value, x, y, size, color, weight = 700) {
  ctx.font = weight + ' ' + size + 'px ' + officeFont;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = color; ctx.fillText(value, x, y);
}

function wash(ctx, x1, y1, x2, y2, ...colors) {
  const gradient = ctx.createLinearGradient(x1, y1, x2, y2);
  colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
  return gradient;
}

function windowLight(ctx) {
  rect(ctx, 71, 48, 470, 105, 8, '#bdcede', '#a7bbd3', 2);
  rect(ctx, 78, 55, 456, 90, 4, wash(ctx, 0, 55, 0, 145, '#b3d0eb', '#eef7fd'));
  ctx.save();
  ctx.beginPath(); ctx.rect(78, 55, 456, 90); ctx.clip();
  for (let i = 0; i < 17; i++) {
    const height = 20 + (i * 27 % 42);
    const x = 78 + i * 29;
    rect(ctx, x, 149 - height, 24, height, 2, ['#bacde3', '#a6c0da', '#c9d9e8'][i % 3]);
    for (let y = 158 - height; y < 143; y += 9) {
      rect(ctx, x + 6, y, 3, 3, 0, '#eef5fb9c');
      rect(ctx, x + 14, y, 3, 3, 0, '#eef5fb9c');
    }
  }
  ctx.restore();
  for (const x of [164, 258, 354, 448]) {
    rect(ctx, x, 53, 6, 94, 0, '#d8e5ef');
    poly(ctx, [[x + 5, 55], [x + 5, 144]], null, '#aabed3', 1);
  }
  poly(ctx, [[90, 87], [140, 61]], null, '#faffff8c', 3);
  poly(ctx, [[106, 91], [162, 60]], null, '#ffffff73', 2);
  rect(ctx, 65, 144, 483, 10, 3, '#f4f8fc', '#b0c2d6', 1.5);
}

function wallPrint(ctx, x, y, alternative) {
  rect(ctx, x + 2, y + 4, 60, 72, 5, '#7d68532a');
  rect(ctx, x, y, 61, 70, 5, '#b79776', '#947c64', 1.5);
  rect(ctx, x + 4, y + 4, 53, 62, 2, '#fff9e9');
  if (alternative) {
    oval(ctx, x + 32, y + 27, 14, 14, '#e4bf8e');
    poly(ctx, [[x + 8, y + 54], [x + 23, y + 36], [x + 32, y + 48], [x + 43, y + 38], [x + 52, y + 56]], '#a5b2a1');
  } else {
    poly(ctx, [[x + 30, y + 57], [x + 26, y + 39], [x + 39, y + 16]], null, '#789a82', 1.5);
    oval(ctx, x + 23, y + 35, 10, 5, '#a2ba9d');
    oval(ctx, x + 36, y + 27, 10, 4, '#96ac96');
    oval(ctx, x + 40, y + 17, 7, 4, '#c7cd9e');
  }
}

function rug(ctx, x, y, w, h, warm = false) {
  const edge = warm ? '#c7a98c' : '#a9bbd0';
  const base = warm ? '#ecddc7' : '#dce7f2';
  rect(ctx, x + 2, y + 5, w, h, 16, '#4b586719');
  rect(ctx, x, y, w, h, 16, wash(ctx, 0, y, 0, y + h, warm ? '#f0e4cf' : '#e8f0f8', base), edge, 1.8);
  rect(ctx, x + 8, y + 8, w - 16, h - 16, 12, null, warm ? '#ddc3a6' : '#c1d2e4', 1);
  for (let i = x + 19; i < x + w - 15; i += 17) {
    poly(ctx, [[i, y + 11], [i, y + h - 11]], null, warm ? '#fff8e43b' : '#ffffff40', .9);
  }
}

function paintRoom(ctx) {
  const w = ROOM.width;
  const h = ROOM.height;
  rect(ctx, 0, 0, w, h, 0, '#b8c9dc');
  rect(ctx, 12, 12, w - 24, h - 24, 10, '#647d9c', '#7f98b4', 1.8);
  rect(ctx, 21, 19, 998, 151, 6, wash(ctx, 0, 20, 0, 165, '#f2f6fc', '#d2e0ed'));
  rect(ctx, 642, 20, 376, 151, 4, wash(ctx, 642, 23, 990, 161, '#e6e8e9', '#ecd8c1'));
  poly(ctx, [[642, 23], [642, 162]], null, '#bbc9d8', 3);
  for (const x of [45, 584, 685, 962, 1000]) poly(ctx, [[x, 37], [x, 140]], null, '#a4b3c52d', 1.3);
  windowLight(ctx);
  rect(ctx, 557, 64, 68, 59, 5, '#bbc4cf55');
  rect(ctx, 554, 60, 68, 59, 5, '#c2aa8a', '#a28f76', 1.4);
  rect(ctx, 558, 64, 60, 51, 3, '#e6d4bb');
  for (const [x,y,color] of [[565,70,'#f3e7b7'],[586,69,'#d3e1ee'],[578,92,'#e9c5b5']]) {
    rect(ctx, x, y, 16, 15, 1, color, '#b6a591', .75);
    oval(ctx, x + 8, y + 2.6, 1.25, 1.25, '#8a9db8');
    poly(ctx, [[x + 3, y + 7], [x + 13, y + 7]], null, '#9b8c815e', .9);
    poly(ctx, [[x + 3, y + 10], [x + 11, y + 10]], null, '#9b8c815e', .9);
  }
  wallPrint(ctx, 780, 56, false);
  wallPrint(ctx, 854, 48, true);
  rect(ctx, 689, 70, 56, 54, 4, '#fffaf0', '#b6a78f', 1.4);
  rect(ctx, 689, 70, 56, 16, 4, '#9aafac');
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 5; col++) rect(ctx, 696 + col * 9, 91 + row * 9, 5, 4, 1, row === 1 && col === 2 ? '#d59171' : '#c4cdd0');
  }
  rect(ctx, 934, 70, 44, 44, 22, '#f8f5ec', '#ab9b85', 2);
  poly(ctx, [[956, 80], [956, 92], [964, 97]], null, '#636f7b', 2);
  rect(ctx, 25, 151, 990, 14, 2, '#9db0c5');
  poly(ctx, [[28, 153], [1012, 153]], null, '#f7f8f4aa', 2);
  rect(ctx, 20, 164, 1000, 410, 3, '#e0d4be', '#a7aaa0', 1.5);
  ctx.save();
  ctx.beginPath(); ctx.rect(21, 165, 998, 408); ctx.clip();
  for (let row = 0; row < 12; row++) {
    const y = 164 + row * 36;
    for (let col = -1; col < 10; col++) {
      const x = col * 143 + (row % 3) * 48;
      const shades = ['#e6dac7', '#eaddca', '#e2d4bf', '#e8dac6', '#e5d8c3'];
      rect(ctx, x, y, 142, 35, 1, shades[(row * 7 + col + 1) % shades.length]);
      poly(ctx, [[x + 8, y + 5], [x + 133, y + 5]], null, '#f8efdc80', .9);
      poly(ctx, [[x + 38, y + 19], [x + 110, y + 19]], null, '#bb9d8138', .8);
    }
  }
  poly(ctx, [[95, 165], [534, 165], [682, 493], [341, 546]], wash(ctx, 130, 178, 534, 522, '#f7fbffd1', '#fffffa00'));
  poly(ctx, [[129, 164], [160, 164], [421, 541], [390, 546]], '#adbbc930');
  poly(ctx, [[351, 164], [372, 164], [650, 502], [624, 506]], '#a4b9cf1f');
  ctx.restore();
  rug(ctx, 91, 181, 472, 240);
  rug(ctx, 653, 194, 320, 250, true);
  rect(ctx, 818, 334, 168, 177, 15, '#74644c16');
  rect(ctx, 815, 330, 168, 177, 15, wash(ctx, 815, 330, 983, 505, '#ebead9', '#d5ddca'), '#a6b299', 1.7);
  rect(ctx, 823, 338, 152, 161, 11, null, '#fcf8e8', 1);
  for (let y = 344; y < 492; y += 14) poly(ctx, [[827, y], [971, y]], null, '#fffcf15e', 1);
  textAt(ctx, '工位', 120, 395, 16, '#5a7593');
  textAt(ctx, '休息角', 684, 423, 16, '#876f56');
  textAt(ctx, '咖啡角', 875, 487, 16, '#526953');
  rug(ctx, 545, 205, 126, 107);
  textAt(ctx, '会议区', 565, 197, 15, '#526d8a');
  rect(ctx, 641, 451, 164, 81, 12, '#aebbaf6b', '#a5a892', 1.2);
  rect(ctx, 647, 457, 152, 68, 9, null, '#e9ead7', 1.4);
  rect(ctx, 20, 567, 1001, 12, 3, '#aa9983', '#938773', 1.2);
  poly(ctx, [[25, 569], [1017, 569]], null, '#e7d9c2', 1.5);
}

function floorPlant(ctx, x, y, scale, warm = false) {
  ctx.save(); ctx.translate(x, y); ctx.scale(scale, scale);
  oval(ctx, 4, 1, 30, 7, '#54657928');
  poly(ctx, [[-16, -25], [16, -25], [11, -1], [-11, -1]], warm ? '#ae795d' : '#a5b6c6', warm ? '#8e674f' : '#7890a6', 1.8);
  oval(ctx, 0, -25, 17, 5, warm ? '#baa18a' : '#c4d2dc', '#8595a0', 1.1);
  poly(ctx, [[0, -25], [-2, -62], [7, -76]], null, '#668a73', 2);
  for (const [dx, dy, tilt, fill] of [[-14,-62,-.94,'#779c80'],[12,-55,.95,'#93ae8c'],[-8,-78,-.56,'#8fb49a'],[13,-80,.57,'#6f9479']]) {
    ctx.save(); ctx.translate(dx, dy); ctx.rotate(tilt);
    oval(ctx, 0, 0, 6.7, 14.8, fill, '#688e78', .9);
    poly(ctx, [[0, -9], [0, 8]], null, '#acbd99', .8);
    ctx.restore();
  }
  ctx.restore();
}

function keyboard(ctx, x, y) {
  rect(ctx, x - 25, y - 4, 50, 10, 2.6, '#c4d0df', '#8a9eb7', 1);
  for (let i = 0; i < 9; i++) poly(ctx, [[x - 20 + i * 5, y - 1], [x - 20 + i * 5, y + 3]], null, '#e4ecf5', 1);
}

function monitor(ctx, x, y, time, working) {
  rect(ctx, x - 13, y - 5, 26, 6, 2, '#a0b4cb', '#60768f', 1.2);
  rect(ctx, x - 4, y - 14, 8, 12, 2, '#8198b2', '#617794', 1);
  rect(ctx, x - 29, y - 47, 58, 36, 5, '#34465f', '#263952', 1.8);
  rect(ctx, x - 25, y - 43, 50, 28, 3, wash(ctx, 0, y - 42, 0, y - 15, '#bad8fb', '#83addd'));
  rect(ctx, x - 21, y - 39, 17, 21, 2, '#edf5fcbf');
  for (let i = 0; i < 4; i++) {
    const extend = working ? (Math.floor(time * 7) + i) % 3 * 4 : i % 3 * 4;
    poly(ctx, [[x + 1, y - 37 + i * 5], [x + 10 + extend, y - 37 + i * 5]], null, '#eaf5ff', 1.3);
  }
  oval(ctx, x + 22, y - 13.5, 1.2, 1.2, working ? '#a2f1d3' : '#d3e2ef');
}

function paintRearMonitor(ctx) {
  rect(ctx, -13, -5, 26, 6, 2, '#9fb3c9', '#5e7691', 1.2);
  rect(ctx, -4, -16, 8, 13, 2, '#8da4bc', '#677e99', 1);
  rect(ctx, -29, -47, 58, 36, 5, '#546d89', '#3c516c', 1.8);
  rect(ctx, -24, -43, 48, 27, 4, wash(ctx, 0, -43, 0, -15, '#9eb3cb', '#7c95b0'), '#6b849f', 1);
  for (const y of [-36, -32, -28]) poly(ctx, [[-15, y], [-4, y]], null, '#67819d', 1);
  rect(ctx, 1, -31, 17, 13, 2, '#849bb5', '#728ca8', 1);
  oval(ctx, 9, -24, 2.3, 2.3, '#657f9e');
}

function deskWorker(id) {
  return world.actors.find(actor => actor.activity === 'work' && !actor.motion &&
    (actor.mind?.plan?.desk?.computer.id ?? 'left-pc') === id);
}

function typingBeat(actor, time) {
  return Math.sin(time * 10 + actor.phase);
}

function paintDesk(ctx, time) {
  oval(ctx, 321, 318, 193, 19, '#455b7228');
  for (const x of [150, 475]) {
    poly(ctx, [[x, 290], [x + 13, 290], [x + 13, 321], [x + 4, 326], [x, 321]], '#8b9fb6', '#697f9b', 1.3);
  }
  poly(ctx, [[142, 285], [515, 285], [507, 304], [135, 304]], '#99adc5', '#758eac', 1.5);
  poly(ctx, [[155, 215], [520, 215], [514, 286], [138, 286]], wash(ctx, 0, 215, 0, 287, '#f9fcff', '#e8eff7'), '#8ba3c0', 2);
  poly(ctx, [[139, 286], [512, 286]], null, '#fbfdff', 2);
  poly(ctx, [[148, 245], [517, 245]], null, '#899fba', 2.7);
  for (const { id, x, row, label, keyboardY, labelY } of deskStations) {
    const front = row === 'A';
    rect(ctx, x - 31, keyboardY - 9, 62, front ? 16 : 15, 4, front ? '#e1ebf6' : '#d8e5f2');
    ctx.save();
    ctx.translate(x, keyboardY);
    ctx.scale(.78, .78);
    keyboard(ctx, 0, 0);
    const worker = deskWorker(id);
    if (worker) {
      const press = typingBeat(worker, time);
      const side = Math.sign(press);
      ctx.save();
      ctx.globalAlpha *= Math.abs(press) * .65;
      rect(ctx, side * 10 - 3, -4, 6, 3, 1, '#89b7e4');
      ctx.restore();
    }
    oval(ctx, front ? 34 : -34, -1, 4.4, 6, '#a4b8cc', '#8fa6bf');
    ctx.restore();
    const labelX = x + (front ? 0 : 34);
    rect(ctx, labelX - 10, labelY - 5, 20, 10, 2, '#e3edf9');
    textAt(ctx, label, labelX, labelY, 9, '#436789');
  }
  rect(ctx, 153, 258, 11, 12, 2, '#e7dca8', '#b8b69a');
  poly(ctx, [[155, 261], [162, 261]], null, '#afa580', 1);
}

function paintCouch(ctx) {
  oval(ctx, 817, 282, 119, 17, '#7e64512b');
  rect(ctx, 697, 213, 228, 75, 16, '#99775f', '#816049', 2);
  rect(ctx, 700, 209, 218, 43, 12, wash(ctx, 0, 208, 0, 257, '#b39780', '#a18065'), '#896751', 1.8);
  rect(ctx, 715, 239, 192, 34, 9, wash(ctx, 0, 239, 0, 273, '#c4a88c', '#ae9077'), '#96765b', 1.3);
  poly(ctx, [[812, 241], [812, 272]], null, '#9e8169', 1.5);
  rect(ctx, 726, 215, 31, 28, 6, '#e9d8aa', '#bbad84', 1.2);
  rect(ctx, 860, 214, 33, 27, 6, '#9aaea3', '#7d9788', 1.2);
}

function paintCouchFront(ctx) {
  rect(ctx, 696, 234, 23, 54, 9, '#aa8a70', '#896a54', 1.7);
  rect(ctx, 906, 234, 22, 54, 9, '#aa8a70', '#896a54', 1.7);
  rect(ctx, 712, 276, 201, 12, 5, '#a48268', '#8b7059', 1.6);
  for (const x of [716, 893]) rect(ctx, x, 285, 9, 9, 2, '#816a55');
}

function paintTable(ctx) {
  oval(ctx, 756, 401, 47, 9, '#6a5c4630');
  rect(ctx, 751, 375, 11, 28, 3, '#a78869', '#836b55', 1.4);
  oval(ctx, 756, 375, 45, 18, '#b39a7e', '#927b62', 1.6);
  oval(ctx, 756, 369, 45, 17, wash(ctx, 0, 351, 0, 387, '#f7e5c8', '#d9b89a'), '#a2876b', 1.4);
  poly(ctx, [[731,363],[757,358],[762,370],[737,376]], '#d9b59e', '#a4836c', 1.1);
  poly(ctx, [[737,366],[755,362]], null, '#f4dfcc', 1.1);
  rect(ctx, 772, 362, 14, 8, 2, '#b7c9b3', '#97aa94', .9);
}

function paintCoffeeBar(ctx, time) {
  oval(ctx, 902, 418, 70, 12, '#504c3730');
  poly(ctx, [[843, 381], [966, 381], [963, 413], [842, 413]], '#a48565', '#8a7054', 1.5);
  for (const x of [849, 910]) {
    rect(ctx, x, 388, 48, 20, 3, '#bc9a77', '#9a7d60', 1.25);
    poly(ctx, [[x + 20, 395], [x + 29, 395]], null, '#7e684f', 1.4);
  }
  poly(ctx, [[846, 354], [973, 354], [968, 383], [839, 383]], wash(ctx, 0, 355, 0, 385, '#f7e7cf', '#e3c6a4'), '#927858', 1.7);
  poly(ctx, [[842, 382], [966, 382]], null, '#fff1da', 1.45);
  rect(ctx, 849, 342, 40, 35, 5, '#577066', '#445c55', 1.3);
  rect(ctx, 854, 345, 29, 9, 2.2, '#a9bdad', '#718b7e', 1);
  rect(ctx, 856, 356, 25, 17, 3, '#283d40');
  rect(ctx, 854, 371, 29, 5, 2, '#9ba99f', '#5f786f');
  oval(ctx, 877, 349, 2, 2, '#f6d18b');
  for (const [x,y] of [[926,363],[943,365]]) {
    rect(ctx, x - 5, y - 9, 11, 12, 2.6, '#f6edd8', '#9e876e', 1);
    oval(ctx, x + 6, y - 3, 3, 3, null, '#9e876e', 1.1);
  }
  oval(ctx, 957, 372, 7, 4, '#c79b78', '#ad876b');
  for (const [x, color, height] of [[909, '#ad825a', 12], [920, '#879e94', 15]]) {
    rect(ctx, x - 4, 358 - height, 8, height, 2, color, '#80735d', 1);
    rect(ctx, x - 5, 357 - height, 10, 4, 1.5, '#e9dcc6', '#ab947c', .8);
  }
  for (let i = 0; i < 2; i++) {
    const t = (time * .82 + i / 2) % 1;
    ctx.save(); ctx.globalAlpha *= Math.sin(t * Math.PI) * .65;
    const x = supplies.coffee.x + i * 5, y = 360 - t * 15;
    poly(ctx, [[x, y], [x + Math.sin(time * 2 + i) * 4, y - 6], [x + 2, y - 10]], null, '#fff6e8', 1.75);
    ctx.restore();
  }
}

function paintLamp(ctx) {
  oval(ctx, 958, 306, 21, 5.5, '#715f5043');
  oval(ctx, 956, 303, 17, 5, '#9c896d', '#7d715f', 1.3);
  poly(ctx, [[957, 301], [957, 253]], null, '#8c785f', 3);
  const halo = ctx.createRadialGradient(955, 251, 8, 955, 251, 51);
  halo.addColorStop(0, '#fff4c532'); halo.addColorStop(1, '#fff4c500');
  oval(ctx, 955, 251, 51, 42, halo);
  poly(ctx, [[945, 232], [968, 232], [974, 254], [940, 254]], '#eddeae', '#ac9976', 1.25);
  oval(ctx, 957, 254, 16.8, 3.6, '#f5e8be', '#bea684');
}

function paintMeeting(ctx) {
  oval(ctx, 608, 283, 57, 11, '#53677d30');
  for (const x of [571, 639]) rect(ctx, x, 258, 8, 27, 2, '#8092a5', '#607689', 1);
  oval(ctx, 607, 254, 53, 25, '#9aabc0', '#6985a0', 1.4);
  oval(ctx, 607, 246, 53, 24, wash(ctx, 0, 224, 0, 269, '#f9fcff', '#dce6f0'), '#8ca3bc', 1.6);
  poly(ctx, [[571,245],[592,237],[603,247],[580,255]], '#b6ccdf', '#8ca5be', 1);
  poly(ctx, [[579,246],[594,241]], null, '#f0f7ff', 1.3);
  rect(ctx, 607, 232, 29, 16, 3, '#fdf6e9', '#b2a28b', 1);
  poly(ctx, [[611,237],[627,237]], null, '#c6aa87', 1);
  cylCup(ctx, 626, 255);
  cylCup(ctx, 605, 258);
}

function cylCup(ctx, x, y) {
  rect(ctx, x - 3, y - 9, 7, 10, 2, '#f8f4ea', '#97a5ac', 1);
  oval(ctx, x, y - 9, 3.8, 1.8, '#aabfca');
}

function paintCabinet(ctx, x, y, warm) {
  const sat = warm ? '#ccb18f' : '#a5b6c9';
  const edge = warm ? '#90785e' : '#718398';
  oval(ctx, x + 29, y + 1, 35, 7, '#6c635834');
  rect(ctx, x, y - 45, 58, 45, 4, sat, edge, 1.7);
  rect(ctx, x - 2, y - 50, 62, 8, 2, '#e8e3d9', edge, 1.2);
  for (const d of [15, 31]) {
    rect(ctx, x + 5, y - d, 48, 12, 2, '#e9eef244', edge, .9);
    rect(ctx, x + 23, y - d + 4, 12, 3, 2, edge);
  }
  if (warm) {
    rect(ctx, x + 7, y - 24, 44, 19, 3, '#a48b71', '#846e59', 1);
    rect(ctx, x + 10, y - 22, 38, 4, 2, '#5f5f57');
    textAt(ctx, '回收', x + 29, y - 12, 9, '#fff7e5');
  }
}

function paintBench(ctx) {
  oval(ctx, 721, 455, 50, 8, '#54645729');
  rect(ctx, 682, 432, 78, 20, 5, '#8ca29d', '#647f78', 1.5);
  rect(ctx, 679, 427, 84, 13, 5, '#bfcdc3', '#8d9f93', 1.3);
  rect(ctx, 686, 430, 71, 4, 2, '#d9e0d4');
  for (const x of [689, 747]) rect(ctx, x, 447, 7, 9, 1.5, '#627d75');
  rect(ctx, 688, 423, 21, 7, 2, '#d1b19e', '#aa8a75', 1);
  rect(ctx, 693, 419, 18, 5, 1.5, '#e4d2a1', '#b0a07b', 1);
}

const furniture = [
  { bounds: [136, 219, 378, 110], depth: 329, draw: paintDesk },
  { bounds: [696, 214, 230, 65], depth: 279, draw: paintCouch },
  { bounds: [712, 359, 89, 46], depth: 405, draw: paintTable },
  { bounds: [840, 357, 128, 64], depth: 421, draw: paintCoffeeBar },
  { bounds: [938, 291, 37, 17], depth: 308, draw: paintLamp },
  { bounds: [556, 225, 103, 62], depth: 287, draw: paintMeeting },
  { bounds: [67, 334, 58, 33], depth: 367, draw: (ctx) => paintCabinet(ctx, 67, 367, false) },
  { bounds: [539, 408, 58, 33], depth: 441, draw: (ctx) => paintCabinet(ctx, 539, 441, true) },
  { bounds: [681, 436, 82, 18], depth: 455, draw: paintBench },
];

function paintChair(ctx, x, y, facing) {
  if (facing === 'left' || facing === 'right') {
    paintChairProfile(ctx, x, y, facing, false);
    return;
  }
  const front = facing === 'front';
  const wheel = 22;
  oval(ctx, x, y, 24, 6, '#3a526b37');
  poly(ctx, [[x, y - 24], [x, y - 5], [x - wheel, y - 2]], null, '#435a75', 3);
  poly(ctx, [[x, y - 5], [x + wheel, y - 2]], null, '#435a75', 3);
  for (const side of [-1, 1]) oval(ctx, x + side * wheel, y - 1, 4, 3.3, '#354b65');
  if (facing === 'back') rect(ctx, x - 23, y - 23, 46, 15, 6, '#7490b0', '#516b8d', 1.6);
  rect(ctx, x - 14, y - 54, 28, 33, 7, wash(ctx, 0, y - 53, 0, y - 20, '#99b1ca', '#6886ab'), '#4d6686', 2);
  rect(ctx, x - 10, y - 50, 20, 23, 4, front ? '#afc3d8' : '#92a9c4', '#7693b3');
  if (front) {
    rect(ctx, x - 24, y - 25, 48, 17, 6, '#8ca8c5', '#516b8d', 1.6);
    for (const side of [-1, 1]) {
      const edge = x + side * 27;
      poly(ctx, [[edge - 3, y - 28], [edge + 3, y - 28], [edge, y - 13]], null, '#536d8d', 3);
    }
  } else {
    poly(ctx, [[x - 26, y - 28], [x - 20, y - 28]], null, '#536d8d', 3);
    poly(ctx, [[x + 20, y - 28], [x + 26, y - 28]], null, '#536d8d', 3);
  }
}

function paintMeetingChair(ctx, facing) {
  if (facing === 'left' || facing === 'right') {
    paintChairProfile(ctx, 0, 0, facing, true);
    return;
  }
  oval(ctx, 1, 1, 20, 4, '#535f702e');
  for (const x of [-13, 13]) {
    poly(ctx, [[x, -16], [x + Math.sign(x) * 3, 0]], null, '#66747c', 3);
  }
  if (facing === 'back') rect(ctx, -18, -26, 36, 12, 5, '#a38568', '#806850', 1.5);
  rect(ctx, -15, -49, 30, 27, 6, '#c5a989', '#876e57', 1.7);
  rect(ctx, -11, -45, 22, 15, 4, '#decaad', '#ab8e70', 1);
  if (facing === 'front') rect(ctx, -18, -26, 36, 14, 5, '#c2a884', '#806850', 1.5);
  poly(ctx, [[-15, -25], [15, -25]], null, '#e4cfb5', 1.4);
}

function paintChairProfile(ctx, x, y, facing, meeting) {
  ctx.save();
  ctx.translate(x, y);
  if (facing === 'left') ctx.scale(-1, 1);
  const edge = meeting ? '#806850' : '#4d6686';
  oval(ctx, 0, 0, 23, 5, '#3a526b37');
  if (meeting) {
    poly(ctx, [[-13,-22],[-15,0]], null, edge, 3);
    poly(ctx, [[12,-21],[15,0]], null, edge, 3);
  } else {
    poly(ctx, [[1,-20],[1,-6],[-15,-1]], null, '#435a75', 3);
    poly(ctx, [[1,-6],[17,-1]], null, '#435a75', 3);
    for (const wheel of [-15, 17]) oval(ctx, wheel, 0, 3.8, 2.8, '#354b65');
  }
  poly(ctx, [[-14,-19],[-25,-41]], null, edge, 3);
  const backTop = meeting ? -49 : -54;
  rect(ctx, meeting ? -20 : -28, backTop, 13, -23 - backTop, 4, meeting ? '#c5a989' : '#99b1ca', edge, 1.6);
  rect(ctx, -16, -25, 36, 11, 5, meeting ? '#c2a884' : '#8ca8c5', edge, 1.6);
  if (!meeting) poly(ctx, [[-4,-24],[-4,-31],[12,-31]], null, '#536d8d', 2.5);
  ctx.restore();
}

function paintObject(ctx, kind, x, y, scale = 1) {
  ctx.save(); ctx.translate(x, y); ctx.scale(scale, scale);
  if (kind === 'coffee') {
    oval(ctx, 0, 1, 10, 3, '#5d4d3b2b');
    poly(ctx, [[-7, -14], [7, -14], [5, 0], [-5, 0]], '#e8c59a', '#a37a58', 1.3);
    oval(ctx, 0, -14, 8, 3.6, '#fff1d9', '#96775e', 1.2);
    oval(ctx, 0, -14, 5.5, 1.8, '#9b6c4c');
    poly(ctx, [[-5, -7], [5, -7]], null, '#ba8e65', 1.8);
  } else if (kind === 'can') {
    oval(ctx, 1, -12, 9, 8, null, '#4b7790', 2.6);
    poly(ctx, [[-6,-6],[-14,-12],[-16,-15]], null, '#689ab4', 4);
    oval(ctx, -17, -15, 2.4, 3.5, '#8fb6cb', '#507c96', 1);
    rect(ctx, -7, -13, 16, 14, 3, '#94bdd0', '#547b94', 1.3);
    oval(ctx, 1, -13, 5.8, 1.9, '#618eaa', '#517990', 1);
  } else if (kind === 'phone') {
    rect(ctx, -6, -23, 12, 23, 3, '#304359', '#223550', 1.3);
    rect(ctx, -4, -21, 8, 17, 1.5, '#a4d7ef');
    for (const y of [-17, -13, -9]) rect(ctx, -2, y, 4, 1.4, 0, '#f4fbff');
  } else if (kind === 'note') {
    poly(ctx, [[-8,-9], [7,-10], [9,-2], [6,2], [-8,1]], '#f8e4a1', '#ae955d', 1.15);
    poly(ctx, [[-4,-5], [4,-6]], null, '#bc9d69', 1);
    poly(ctx, [[-4,-2], [2,-3]], null, '#bc9d69', 1);
  } else {
    poly(ctx, [[-12, -10], [10, -10], [13, -5], [10, 0], [-12, 0]], '#9eaee1', '#687cae', 1.5);
    poly(ctx, [[-9, -10], [-5, -13], [3, -13], [6, -10]], '#b6bde8', '#687cae', 1.2);
    poly(ctx, [[-8, -5], [7, -5]], null, '#e7effb', 1.6);
  }
  ctx.restore();
}
