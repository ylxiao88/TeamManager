const thoughtLines = {
  'crooked-cat': {
    routine: ['这行没错，是小数点站歪了。', '电脑风扇比我先叹了口气。', '我盯着光标，光标也盯着我。', '这个逗号怎么比我还倔？', '坐直一点，显得这行很容易。'],
    greet: ['嗯，点一下头显得我很忙。', '一句“你好”，我倒也回得起。'],
    highfive: ['碰一下就好，别把我表情拍掉。', '声音挺响，力度是我控制的。'],
    give: ['再好喝一点，我就要夸了。', '杯子放得好。人也还不错。', '资料来了，小数点开始紧张了。'],
    event: ['有人走反了。我就多看一眼。', '这把椅子还算懂事，没吱声。'],
  },
  'blank-duck': {
    routine: ['脑子里有个好主意。它游走了。', '刚才是不是已经下班过一次？', '我走神了吗？走到哪儿了？', '为什么杯把不长在杯底？'],
    greet: ['这是招手。差点当成打蚊子。', '该说“你好”还是“嘎好”？'],
    highfive: ['手举起来了，现在还来得及吗？', '哦！原来刚才是在等我。', '这次我比尾巴先反应过来。'],
    wake: ['嘎！梦里的会还没散。', '我刚才闭的是眼，又不是脑子。'],
    give: ['给我的？先用左眼确认一下。'],
    growth: ['这回跟上了！脑子还在路上。', '我先伸手。哎，伸早了也挺帅。'],
  },
  'awkward-axolotl': {
    routine: ['先挥两根手指，其他的在开会。', '我把自己缩小，对方就看不见吧。', '今天的腮分工明确。左边负责紧张。', '要不先练习一下不紧张地紧张？'],
    greet: ['今天是我先开的口，六只腮都听见了。', '他刚刚点头了。那我再点一下？', '不用躲，这次只打个招呼。'],
    highfive: ['一只手够了，腮就算了。', '刚才那一声，好像也没那么可怕。'],
    give: ['杯子稳住，紧张可以先放旁边。', '谢谢练得很顺。说出口就两拍。', '咖啡先递过去，话可以晚一点。'],
    growth: ['这位认识我。我可以先挥手。', '这次招呼我先开口，腮负责鼓掌。'],
  },
  'lazy-seal': {
    routine: ['我没睡，我在给靠垫施压。', '这边有点软，像躺在请假条上。', '屁股选好了位置，别的部分稍后到。', '躺平这件事，我也有角度要求。'],
    wake: ['眼睛醒了，尾巴还在请假。', '我只是眨了个比较长的眼。', '再给我半拍，魂还在靠垫里。'],
    greet: ['回个招呼，也算一项伸展运动。', '我坐起来听，你有两秒钟。'],
    highfive: ['啪。今天的运动量有了。'],
    give: ['杯子暖，我再替它保会儿温。', '喝一口，算我今天站过一回。'],
    growth: ['试过两边了，这个角落更接得住我。', '下次还来这边，靠垫已经认熟屁股了。'],
  },
  'toothy-hamster': {
    routine: ['文件齐了，脸颊还不够齐。', '蓝色放左边。等等，我的左边呢？', '这张纸翘了个角，好有主意。', '桌面差一点点，就能照镜子了。'],
    note: ['有张便签在地上偷偷离职。', '找到了！它以为我只会看前面。', '边角一拍齐，我整只都安静了。'],
    greet: ['两只手都没空，我只好用脸颊热情。', '他在招手，手势边缘非常整齐。'],
    highfive: ['刚好拍中掌心，值得单独归档。', '啪，声音和姿势同样规整。'],
    give: ['收到。现在给它找个笔直的家。', '咖啡放稳，先跟文件夹隔一指宽。', '这么齐的一叠，拿在手里就开心。'],
  },
  'three-eyed-fuzz': {
    routine: ['两只眼在工作，第三只眼在看热闹。', '哪边动了？我这就过去看一眼半。', '排队时三只眼该怎么保持安静？', '今天的毛有点兴奋，比我先跳。'],
    invite: ['第三只眼申请先去邀人击掌。', '那只手空着。天呐，好合适。', '对方还没举手，我的手已经上班了。'],
    greet: ['三只眼一起打招呼，会不会太亮？', '嗨是我说的，蹦一下是毛自己做的。'],
    highfive: ['刚才那声啪，够我再开心三个来回。', '碰到了！三只眼都看见了。'],
    give: ['这个给我？三只眼都举手了。', '咖啡太香，第三只眼想晚点闭。', '拿着资料不能跳。那我小跳一下。'],
  },
};

const growthKey = 'teammanager-office-sample-growth-v1';

function readGrowth() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(officeStorageKey(growthKey))); } catch {}
  const count = (n) => Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  const seats = {};
  for (const name of Object.keys(sofaSeats)) {
    const stored = saved?.seats?.[name];
    const visits = count(stored?.visits);
    const quality = Number.isFinite(stored?.quality) ? Math.max(0, Math.min(visits * 5, stored.quality)) : 0;
    seats[name] = { visits, quality };
  }
  return { bond: count(saved?.bond), practice: count(saved?.practice), seats };
}

function saveGrowth() {
  try { localStorage.setItem(officeStorageKey(growthKey), JSON.stringify(world.growth)); } catch {}
}

function preferredSeat() {
  const { left, right } = world.growth.seats;
  if (!left.visits || !right.visits) return null;
  return sofaSeats[left.quality / left.visits > right.quality / right.visits ? 'left' : 'right'];
}

function rememberSeat(actor, interrupted) {
  if (actor.avatarId !== 'lazy-seal' || !actor.seat || actor.restRecorded) return;
  actor.restRecorded = true;
  const seat = world.growth.seats[actor.seat.id];
  const before = preferredSeat();
  seat.visits++;
  seat.quality += 1 + Math.min(2.7, (world.time - actor.activityAt) / 4.1) +
    (interrupted ? 0 : .38) + (actor.seat.id === 'right' ? .28 : 0);
  saveGrowth();
  const after = preferredSeat();
  if (after && after !== before) queueThought(actor, 'growth', .6, 3);
}

function rememberExchange(from, to, action) {
  const duck = [from, to].find((actor) => actor.avatarId === 'blank-duck');
  if (duck && action === 'highfive') {
    world.growth.practice++;
    saveGrowth();
    if ([3, 6].includes(world.growth.practice)) queueThought(duck, 'growth', .55, 3);
  }
  if (isPlayerControlled(from) && to.avatarId === 'awkward-axolotl') {
    world.growth.bond++;
    saveGrowth();
    if (world.growth.bond === 3) queueThought(to, 'growth', .55, 3);
  }
}

function defaultThoughtLines(actor) {
  return thoughtLines[actor.avatarId]?.routine ?? [characterProfile(actor)[7]];
}

function queueThought(actor, key, delay = .15, priority = 1, eventText = null) {
  if (actor.pendingThought?.priority > priority) return;
  const custom = key === 'routine' ? customPopupLines(actor, key, 'reply') : [];
  const choices = eventText ? [eventText] : custom.length ? custom
    : thoughtLines[actor.avatarId]?.[key] ?? defaultThoughtLines(actor);
  const options = choices.filter((line) => line !== actor.lastThought);
  actor.thoughtCount = (actor.thoughtCount ?? 0) + 1;
  const draw = seededOfficeValue('thought:' + actor.id + ':' + actor.thoughtCount);
  const text = (options.length ? options : choices)[Math.floor(draw * (options.length || choices.length))];
  actor.pendingThought = { actor, text, priority, start: world.time + delay, until: world.time + delay + 8 };
}

function advanceThoughts() {
  if (world.thought?.end < world.time) world.thought = null;
  for (const actor of world.actors) {
    if (actor.pendingThought?.until < world.time) actor.pendingThought = null;
    if (actor.guest || actor.hidden || officeInvolves(actor) || bowlingInvolves(actor) || isPlayerControlled(actor) || actor.nextThought > world.time) continue;
    actor.nextThought = world.time + 17 + actor.index * 1.8;
    if (actor.activity !== 'sleeping') queueThought(actor, 'routine');
  }
  if (world.thought || world.time < world.nextThought || world.menu) return;
  const ready = world.actors.map((actor) => actor.pendingThought).filter((item) =>
    item && item.start <= world.time && !item.actor.hidden && !bowlingInvolves(item.actor) &&
      !item.actor.motion && !(item.actor.bubble?.end > world.time));
  ready.sort((a, b) => b.priority - a.priority || a.start - b.start);
  if (!ready.length) return;
  const chosen = ready[0];
  world.thought = { ...chosen, since: world.time, end: world.time + 3.05 };
  chosen.actor.lastThought = chosen.text;
  chosen.actor.pendingThought = null;
  world.nextThought = world.time + 4.05;
}

function thoughtRows(ctx, text) {
  const lines = [''];
  const closingPunctuation = '，。！？、；：）》】」』”';
  for (const glyph of text) {
    const index = lines.length - 1;
    if (lines[index] && !closingPunctuation.includes(glyph) && ctx.measureText(lines[index] + glyph).width > 230) lines.push(glyph);
    else lines[index] += glyph;
  }
  const last = lines.length - 1;
  if (last > 0 && Array.from(lines[last]).length < 4) {
    const before = Array.from(lines[last - 1]);
    const take = Math.min(4 - Array.from(lines[last]).length, before.length - 1);
    if (take > 0) {
      lines[last] = before.splice(-take).join('') + lines[last];
      lines[last - 1] = before.join('');
    }
  }
  return lines;
}

function paintThought(ctx, thought, occupied, time) {
  if (!thought || world.menu || thought.actor.hidden || thought.actor.bubble?.end > time) return;
  const { actor, text, since, end } = thought;
  ctx.font = '650 16px ' + officeFont;
  const rows = thoughtRows(ctx, text);
  const w = Math.ceil(Math.max(...rows.map((line) => ctx.measureText(line).width))) + 22;
  const h = rows.length * 22 + 10;
  const anchor = actor.y - actorArtHeight(actor) - 14;
  const x = clamp(actor.x, w / 2 + 22, ROOM.width - w / 2 - 22);
  const preferred = anchor - h / 2 - 12 - ease((time - since) / 1.8) * 11;
  const options = [preferred, preferred - 25, preferred - 49];
  const y = options.find((row) => row >= h / 2 + 14 && occupied.every((box) =>
    Math.abs(x - box.x) >= (w + box.width) / 2 + 3 || Math.abs(row - box.y) >= h / 2 + box.halfHeight + 5));
  if (y === undefined) return;
  ctx.save();
  ctx.globalAlpha *= Math.min(ease((time - since) / .32), ease((end - time) / .36));
  rect(ctx, x - w / 2 + 1, y - h / 2 + 3, w, h, 13, '#50658123');
  rect(ctx, x - w / 2, y - h / 2, w, h, 13, '#f9f8ff', '#b6b9d7', 1.15);
  const tailX = clamp(actor.x, x - w / 2 + 11, x + w / 2 - 11);
  oval(ctx, tailX - 3, y + h / 2 + 5, 3.3, 3.1, '#f9f8ff', '#b6b9d7', .9);
  oval(ctx, tailX + 1, y + h / 2 + 12, 2.1, 2, '#f9f8ff', '#b6b9d7', .85);
  for (const [index, line] of rows.entries()) textAt(ctx, line, x, y + (index - (rows.length - 1) / 2) * 22, 16, '#484460', 650);
  ctx.restore();
}
