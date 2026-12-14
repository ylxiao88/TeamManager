const ROOM = { width: 1040, height: 606 };
const chairFrontDepth = 12;
const WALK = { left: 31, right: 1009, top: 145, bottom: 575 };
const LANDING = { x: 858, y: 474 };
const font = 'Inter, "Microsoft YaHei UI", "PingFang SC", sans-serif';

function rounded(ctx, x, y, w, h, radius, fill, stroke, lineWidth = 2) {
  ctx.beginPath(); ctx.roundRect(x, y, w, h, radius);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
}

function oval(ctx, x, y, rx, ry, fill, stroke, lineWidth = 2) {
  ctx.beginPath(); ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
  ctx.fillStyle = fill; ctx.fill();
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
}

function line(ctx, points, color, width = 2) {
  ctx.beginPath(); ctx.moveTo(...points[0]);
  for (const point of points.slice(1)) ctx.lineTo(...point);
  ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.stroke();
}

function shape(ctx, draw, fill, stroke, width = 1.8) {
  ctx.beginPath(); draw(ctx); ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
  if (stroke) { ctx.lineJoin = 'round'; ctx.strokeStyle = stroke; ctx.lineWidth = width; ctx.stroke(); }
}

function label(ctx, text, x, y, size, color, weight = 700) {
  ctx.font = weight + ' ' + size + 'px ' + font;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = color; ctx.fillText(text, x, y);
}

function burst(ctx, x, y, size, color) {
  shape(ctx, (c) => {
    c.moveTo(x, y - size);
    c.quadraticCurveTo(x + size * .23, y - size * .23, x + size, y);
    c.quadraticCurveTo(x + size * .23, y + size * .23, x, y + size);
    c.quadraticCurveTo(x - size * .23, y + size * .23, x - size, y);
    c.quadraticCurveTo(x - size * .23, y - size * .23, x, y - size);
  }, color);
}

function pill(ctx, text, x, y, fill = '#ffffff', color = '#33445f', stroke = '#bacbe0') {
  ctx.font = '700 14px ' + font;
  const half = ctx.measureText(text).width / 2 + 9;
  const center = Math.max(half + 18, Math.min(ROOM.width - half - 18, x));
  rounded(ctx, center - half, y - 11, half * 2, 22, 7, fill, stroke, 1.3);
  label(ctx, text, center, y, 14, color);
}

function skyline(ctx, x, width) {
  rounded(ctx, x - 2, 34, width + 4, 90, 4, '#647b972f');
  rounded(ctx, x, 28, width, 89, 4, '#a9bbd1');
  const glass = ctx.createLinearGradient(0, 30, 0, 112);
  glass.addColorStop(0, '#bfdbf1'); glass.addColorStop(1, '#e9f1f9');
  rounded(ctx, x + 4, 32, width - 8, 81, 2, glass);
  ctx.save(); ctx.beginPath(); ctx.rect(x + 4, 32, width - 8, 81); ctx.clip();
  for (let i = 0; i < width / 22; i++) {
    const high = 14 + ((i * 19 + width) % 43);
    const left = x + 7 + i * 22;
    const tone = ['#b5c9df', '#a6bed7', '#c3d3e4'][i % 3];
    rounded(ctx, left, 113 - high, 19, high + 1, 1, tone);
    for (let row = 0; row < Math.floor(high / 9) - 1; row++) {
      rounded(ctx, left + 4, 118 - high + row * 9, 3, 3, 0, '#eef6ff99');
      rounded(ctx, left + 11, 118 - high + row * 9, 3, 3, 0, '#eef6ff99');
    }
  }
  line(ctx, [[x + 19, 63], [x + 82, 33]], '#f7fcff97', 3);
  line(ctx, [[x + 41, 68], [x + 111, 34]], '#f7fcff56', 2);
  ctx.restore();
  for (let bar = 1; bar < 3; bar++) {
    const split = x + width * bar / 3;
    line(ctx, [[split, 33], [split, 113]], '#9eb4cd', 4);
    line(ctx, [[split + 2, 33], [split + 2, 113]], '#deebf7', 1);
  }
  rounded(ctx, x - 4, 111, width + 8, 10, 3, '#f0f5fc', '#9aadc4', 1.4);
}

function plant(ctx, x, y, scale = 1) {
  ctx.save(); ctx.translate(x, y); ctx.scale(scale, scale);
  oval(ctx, 2, 0, 20, 6, '#354a6532');
  rounded(ctx, -12, -20, 24, 21, 5, '#e8eef7', '#9aacc3', 1.5);
  rounded(ctx, -15, -22, 30, 7, 2, '#f6f8fc', '#9aacc3', 1.5);
  line(ctx, [[0, -18], [-2, -48]], '#5e8c79', 2);
  for (const [lx, ly, rotation, color] of [[-10, -34, -.8, '#72a78a'], [10, -43, .65, '#689680'], [-4, -51, -.26, '#90ba99']]) {
    ctx.save(); ctx.translate(lx, ly); ctx.rotate(rotation);
    oval(ctx, 0, 0, 6, 12, color, '#648e77', 1);
    ctx.restore();
  }
  ctx.restore();
}

function floorArt(ctx) {
  rounded(ctx, 0, 0, ROOM.width, ROOM.height, 0, '#d5dfeb');
  rounded(ctx, 11, 11, 1018, 584, 11, '#edf2f8', '#9dacbf', 2);
  const wall = ctx.createLinearGradient(0, 12, 0, 151);
  wall.addColorStop(0, '#edf3fa'); wall.addColorStop(1, '#dbe5f0');
  rounded(ctx, 17, 17, 1006, 134, 7, wall, '#b8c7da', 1.5);
  for (let x = 20; x < 1020; x += 53) line(ctx, [[x, 18], [x, 32]], '#bfcde04f', 1);
  skyline(ctx, 51, 311);
  skyline(ctx, 396, 278);
  rounded(ctx, 744, 38, 236, 67, 8, '#a5b7ce50');
  rounded(ctx, 741, 34, 236, 66, 8, '#f9fbfe', '#a7b8cf', 1.7);
  rounded(ctx, 761, 55, 24, 24, 5, '#3478f6');
  label(ctx, 'T', 773, 67, 17, '#fff', 800);
  label(ctx, 'TeamManager', 879, 67, 22, '#33455f', 750);
  rounded(ctx, 16, 136, 1008, 12, 2, '#afbed2', '#a0b1c7', 1.4);
  rounded(ctx, 17, 148, 1006, 432, 3, '#dce6f1', '#adbfd4', 1.4);
  ctx.save(); ctx.beginPath(); ctx.rect(18, 149, 1004, 429); ctx.clip();
  const tones = ['#e3ebf4', '#e8eef6', '#e0e9f3', '#e5edf6'];
  for (let row = 0; row < 10; row++) {
    for (let col = -1; col < 12; col++) {
      const x = col * 98 + (row % 2 ? 49 : 0);
      const y = 149 + row * 48;
      rounded(ctx, x, y, 97, 47, 0, tones[(row * 3 + col + 1) % tones.length]);
      line(ctx, [[x + 3, y + 2], [x + 94, y + 2]], '#f7faff64', 1);
    }
  }
  const light = ctx.createLinearGradient(53, 106, 375, 458);
  light.addColorStop(0, '#f8fcffce'); light.addColorStop(1, '#f8fcff00');
  shape(ctx, (c) => {
    c.moveTo(57, 148); c.lineTo(663, 148); c.lineTo(876, 493); c.lineTo(305, 493);
  }, light);
  ctx.restore();
  rounded(ctx, 18, 577, 1004, 11, 2, '#b0bfd2', '#92a6bf', 1.4);

  rounded(ctx, 82, 187, 316, 145, 13, '#cedceb53', '#b7c7db80', 1.4);
  rounded(ctx, 82, 344, 316, 139, 13, '#cedceb53', '#b7c7db80', 1.4);
  rounded(ctx, 492, 175, 276, 180, 14, '#c8d8e9a6', '#adc1d9', 1.4);
  rounded(ctx, 792, 177, 185, 122, 14, '#d8deedb0', '#b7c3d9', 1.4);
  rounded(ctx, 704, 375, 286, 177, 14, '#d5e3f2', '#a8bfdc', 1.6);
  ctx.save(); ctx.setLineDash([6, 6]);
  rounded(ctx, 714, 385, 266, 157, 10, null, '#90acce', 1.7);
  ctx.restore();
  oval(ctx, LANDING.x, LANDING.y, 38, 21, '#e5edf7', '#a8c3e4', 2);
  oval(ctx, LANDING.x, LANDING.y, 23, 12, '#d9e6f6', '#acc6e6', 1.5);
  line(ctx, [[LANDING.x - 8, LANDING.y], [LANDING.x + 8, LANDING.y]], '#86a6ce', 2);
  line(ctx, [[LANDING.x, LANDING.y - 5], [LANDING.x, LANDING.y + 5]], '#86a6ce', 2);
  label(ctx, '解压区', 853, 513, 18, '#52759f');
  label(ctx, '办公区', 237, 314, 17, '#677f9d');
  label(ctx, '会议区', 632, 334, 17, '#627d9c');
  label(ctx, '休息区', 888, 163, 16, '#657c99');
}

function desk(ctx, x, y) {
  const w = 270;
  rounded(ctx, x + 4, y + 32, w, 47, 6, '#3f557333');
  rounded(ctx, x + 11, y + 44, 12, 23, 3, '#9baec5');
  rounded(ctx, x + w - 23, y + 44, 12, 23, 3, '#9baec5');
  rounded(ctx, x, y + 15, w, 44, 6, '#91a8c2', '#7c93b0', 1.4);
  rounded(ctx, x, y, w, 51, 7, '#f5f8fc', '#a0b3cc', 1.7);
  line(ctx, [[x + 135, y + 1], [x + 135, y + 50]], '#cbd7e5', 1.4);
  for (const pad of [x + 18, x + 153]) {
    rounded(ctx, pad, y + 11, 99, 32, 4, '#e1eaf6');
    rounded(ctx, pad + 25, y + 31, 42, 8, 2, '#afc0d5', '#91a7c3', 1);
    for (let t = 0; t < 8; t++) line(ctx, [[pad + 29 + t * 5, y + 34], [pad + 29 + t * 5, y + 36]], '#d5e0ee', 1.1);
    oval(ctx, pad + 77, y + 35, 4, 5, '#c0cddd', '#a1b4ce', .8);
  }
  rounded(ctx, x + 127, y + 17, 17, 8, 3, '#cad7e7', '#a9bbd1', 1);
  rounded(ctx, x + 132, y - 8, 5, 32, 2, '#a8bdd6', '#8da6c6', 1);
  for (const [cx, shade, name] of [
    [x + 5, y < 300 ? '#cee0ee' : '#dce5d5', y < 300 ? 'A1' : 'B1'],
    [x + 139, y < 300 ? '#dcddef' : '#e8dfd1', y < 300 ? 'A2' : 'B2'],
  ]) {
    rounded(ctx, cx, y + 44, 24, 12, 2.5, shade, '#9cb0c6', .8);
    label(ctx, name, cx + 12, y + 50, 8.5, '#385a80');
  }
  for (const [dx, color] of [[0, '#b9cee6'], [5, '#a3c3b5'], [10, '#d7bfc2']]) {
    rounded(ctx, x + 104 + dx, y + 6, 5, 14, 1, color, '#91a6be', .8);
  }
  rounded(ctx, x + 9, y + 8, 20, 14, 2, y < 300 ? '#e8dcb8' : '#dbe6ce', '#b1bdd0', .8);
  line(ctx, [[x + 11, y + 13], [x + 25, y + 13]], '#9ca9a5', 1);
  line(ctx, [[x + 11, y + 17], [x + 20, y + 17]], '#9ca9a5', 1);
  plant(ctx, x + 254, y + 19, .39);
  rounded(ctx, x + 246, y + 42, 17, 4, 2, '#b5c9de');
  line(ctx, [[x + 254, y + 43], [x + 253, y + 29], [x + 241, y + 23]], '#809cbf', 1.5);
  rounded(ctx, x + 236, y + 21, 11, 5, 2, '#a3b9d4', '#839fbe', .8);
}

function drawActiveMonitor(ctx, x, y, time) {
  rounded(ctx, x - 17, y - 32, 34, 18, 2, '#8fb9ed');
  rounded(ctx, x - 15, y - 30, 12, 14, 2, '#c4dcf5');
  const rows = Math.floor(time * 7) % 4;
  for (let i = 0; i < 3; i++) {
    line(ctx, [[x, y - 27 + i * 4], [x + 5 + ((i + rows) % 3) * 3, y - 27 + i * 4]], '#eff7ff', 1.15);
  }
  oval(ctx, x + 14, y - 15, 1.3, 1.3, '#b9f4db');
}

function meeting(ctx) {
  rounded(ctx, 536, 235, 190, 62, 17, '#3f55732e');
  for (const x of [562, 606, 651, 697]) {
    rounded(ctx, x - 14, 202, 28, 26, 6, '#8ea6c4', '#708bb0', 1.4);
    rounded(ctx, x - 14, 267, 28, 30, 6, '#8ea6c4', '#708bb0', 1.4);
  }
  rounded(ctx, 532, 226, 198, 51, 14, '#9bacbf', '#8195af', 1.6);
  rounded(ctx, 532, 214, 198, 51, 14, '#f4f7fb', '#9eb1ca', 1.7);
  rounded(ctx, 594, 232, 74, 15, 3, '#dce6f3', '#b4c5da', 1);
  for (const x of [553, 582, 682, 705]) {
    rounded(ctx, x, 225 + (x % 2) * 14, 13, 9, 2, '#c6d9ee', '#a7bfdc', 1);
    line(ctx, [[x + 3, 229 + (x % 2) * 14], [x + 10, 229 + (x % 2) * 14]], '#8ba8cc', 1);
  }
}

function sofa(ctx) {
  rounded(ctx, 811, 193, 151, 57, 10, '#34465f32');
  rounded(ctx, 813, 179, 148, 62, 11, '#6880a1', '#536d8e', 1.9);
  rounded(ctx, 822, 180, 130, 28, 7, '#8fa5c2', '#6e88a9', 1.4);
  rounded(ctx, 827, 205, 118, 24, 6, '#a7b8ce', '#7691b4', 1.5);
  line(ctx, [[888, 205], [888, 228]], '#8da2bf', 1.3);
  rounded(ctx, 813, 197, 17, 34, 6, '#8098b9', '#6883a5', 1.3);
  rounded(ctx, 944, 197, 17, 34, 6, '#8098b9', '#6883a5', 1.3);
  rounded(ctx, 843, 187, 20, 14, 4, '#d6e4f5', '#a5bad3', 1.1);
}

function cabinet(ctx) {
  rounded(ctx, 438, 166, 43, 51, 4, '#51678535');
  rounded(ctx, 436, 154, 41, 58, 4, '#839ab7', '#6883a7', 1.4);
  rounded(ctx, 436, 151, 41, 12, 4, '#c4d2e3', '#95abc7', 1.4);
  for (const y of [164, 180, 196]) {
    rounded(ctx, 441, y, 31, 14, 2, '#d3ddeb', '#a7bad2', 1);
    line(ctx, [[453, y + 4], [460, y + 4]], '#748ca9', 1.2);
  }
}

const furniture = [
  { bounds: [105, 207, 270, 61], draw: (ctx) => desk(ctx, 105, 195) },
  { bounds: [105, 363, 270, 61], draw: (ctx) => desk(ctx, 105, 351) },
  { bounds: [532, 220, 198, 78], draw: meeting },
  { bounds: [813, 188, 148, 53], draw: sofa },
  { bounds: [436, 160, 41, 54], draw: cabinet },
  { bounds: [42, 165, 27, 18], draw: (ctx) => plant(ctx, 55, 177, .85) },
  { bounds: [970, 162, 26, 19], draw: (ctx) => plant(ctx, 983, 175, .84) },
  { bounds: [951, 553, 30, 19], draw: (ctx) => plant(ctx, 966, 567, .9) },
  { bounds: [49, 548, 28, 20], draw: (ctx) => plant(ctx, 63, 563, 1) },
];

const itemTypes = {
  computer: { name: '电脑', color: '#83b4fb', radius: 24, height: 37 },
  chair: { name: '办公椅', color: '#a5b9d3', radius: 24, height: 43 },
  box: { name: '纸箱', color: '#d9af83', radius: 20, height: 27 },
};

function drawItem(ctx, type, x, y, scale = 1, angle = 0) {
  ctx.save(); ctx.translate(x, y); ctx.scale(scale, scale); ctx.rotate(angle);
  if (type === 'computer') {
    rounded(ctx, -15, -6, 30, 5, 2, '#92a8c3', '#4c6380', 1.3);
    rounded(ctx, -4, -13, 8, 10, 2, '#7a91ad', '#4c6380', 1.2);
    rounded(ctx, -21, -36, 42, 26, 4, '#354760', '#253850', 1.6);
    rounded(ctx, -17, -32, 34, 18, 2, '#8db9f2', '#a3c7f6', .8);
    rounded(ctx, -15, -30, 13, 14, 1, '#c5ddfc');
    line(ctx, [[2, -27], [13, -27]], '#e9f3ff', 1.6);
    line(ctx, [[2, -22], [10, -22]], '#e0edff', 1.5);
    oval(ctx, 17, -13, 1, 1, '#a6eccd');
  } else if (type === 'chair') {
    line(ctx, [[0, -22], [0, -5], [-15, -2]], '#435872', 3);
    line(ctx, [[0, -5], [15, -2]], '#435872', 3);
    oval(ctx, -15, -2, 3, 3, '#435872'); oval(ctx, 15, -2, 3, 3, '#435872');
    oval(ctx, 0, -1, 3, 3, '#435872');
    rounded(ctx, -13, -42, 26, 29, 6, '#5c7293', '#3d5270', 1.7);
    rounded(ctx, -9, -38, 18, 17, 3, '#7f97b4');
    rounded(ctx, -16, -20, 32, 11, 5, '#8299b8', '#4a6283', 1.5);
    line(ctx, [[-19, -23], [-15, -23]], '#526989', 3);
    line(ctx, [[15, -23], [19, -23]], '#526989', 3);
  } else {
    rounded(ctx, -16, -24, 32, 23, 3, '#cfa37b', '#9f7b5e', 1.5);
    rounded(ctx, -16, -26, 32, 7, 2, '#e7c5a3', '#9f7b5e', 1.3);
    rounded(ctx, -4, -26, 8, 12, 1, '#f4dcc0');
    line(ctx, [[6, -7], [12, -7]], '#9f7b5e', 1.3);
  }
  ctx.restore();
}
