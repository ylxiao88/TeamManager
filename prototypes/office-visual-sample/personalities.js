const extraPersonalities = {
  'sleepy-frog': ['daydream', 'nod', '迷糊', '呱……我在省电。', '这一掌算今天的运动。', '放我这儿，我守着它。', '我刚才在梦里开会。', '眼皮比咖啡杯重。', '我想用荷叶给它挡太阳。', '我藏的时候能闭眼吗？', [.4, .4, .08], 16],
  'scruffy-bunny': ['curious', 'jump', '急切', '嗨！我耳朵先到了。', '啪！再来个两连拍？', '给我的吗？两只耳朵都听见了。', '我只是蹲着加载。', '走快一点，耳朵就能当风向标。', '小盆栽，今天也加油长。', '耳朵要一起藏起来。', [.08, .25, .86]],
  'goofy-dog': ['curious', 'wave', '热情', '你一叫我，我就想过来。', '我能同时用两只爪！', '好耶，拿给大家看看。', '谁在门口？我去看看。', '我好像又把椅子当朋友了。', '这一盆归我照顾！', '我听见你笑了。', [.36, .68, .72]],
  'blank-capybara': ['daydream', 'nod', '从容', '你好。先慢慢站稳。', '慢一点，一样算数。', '谢谢，等它凉一点。', '我只是和靠垫意见一致。', '时间过得慢一点，也挺好。', '先浇半壶，让土慢慢喝。', '我在原地也能藏得很好。', [.55, .65, .12], 29],
  'clumsy-panda': ['tidy', 'snug', '慌张', '你好，我刚差点向椅子招手。', '啪！还好是你的手。', '我双手接，这回一定稳。', '我没有把桌子压坏吧？', '为什么直线拐起弯来了？', '慢一点，今天别浇到自己的脚。', '嘘，我刚碰到的是柜子。', [.22, .63, .56]],
  'snort-pig': ['curious', 'jump', '得意', '哼哼，今天气色不错。', '这一声够响！', '我先闻一下，可以吗？', '我以为茶点到了。', '空气里有一点点饼干味。', '这盆闻起来有点渴。', '刚才的哼哼声不是线索。', [.7, .26, .43]],
  'dazed-penguin': ['tidy', 'nod', '认真', '你好，今天排队吗？', '对齐了，一掌通过。', '我用两只翅膀夹住。', '谁动了我的队伍？', '地板有点太适合滑行。', '我给每盆的水量编号。', '找人的路线我已经排好了。', [.28, .73, .26]],
  'shy-hedgehog': ['shy', 'snug', '害羞', '你、你好，别离刺太近。', '我用没有刺的一面。', '谢谢，我会小心收好。', '我是不是滚成球了？', '角落里的影子和我一样安静。', '小叶子不扎手，我挺喜欢。', '我躲好了，刺可能还在外面。', [.18, .61, .65]],
  'grumpy-owl': ['tidy', 'nod', '严肃', '听见了，什么事？', '一次就好，记得记工时。', '放这儿，我稍后处理。', '几点了？我刚才在想事情。', '我看见那张便签歪了。', '水量不能靠感觉。', '我只数三下，别磨蹭。', [.51, .62, .15]],
  'tiny-dinosaur': ['curious', 'jump', '兴奋', '你好！我的尾巴也打招呼。', '啪！这算小恐龙庆祝。', '我手短，但接得住。', '刚才是谁小声吼了？', '桌腿是不是远古遗迹？', '这片叶子有恐龙时代的味道。', '尾巴说它也会藏。', [.14, .56, .8]],
  'floppy-goat': ['daydream', 'wave', '随和', '咩，正好我也闲着。', '再来一次，我的耳朵没跟上。', '谢谢，我保证不咬包装。', '我刚才梦到一张很好吃的纸。', '我应该先闻便签还是先整理？', '绿叶只喝水，我也只看看。', '柜门有点像我家山洞。', [.32, .7, .32], 34],
  'one-eyed-dumpling': ['shy', 'receive', '专注', '我的眼睛正看着你。', '目标锁定，啪！', '我对准了，给我吧。', '我的眼睛刚才去哪了？', '闭一只眼，就什么也看不见了。', '我要对准盆土正中心。', '我只有一只眼，可我看得仔细。', [.38, .64, .74]],
  'squishy-slime': ['curious', 'jump', '软乎乎', '噗，你好！', '手碰上了，我好像扁了一点。', '放心，我黏得住。', '我以为自己化成一摊了。', '今天我有没有慢慢变成圆形？', '土会吸水，我也会。', '我能把自己塞进缝里。', [.26, .68, .89]],
  'horned-bean': ['tidy', 'proud', '自信', '嗨，角先跟你打个招呼。', '响声刚好，我打十分。', '太好了，先给它找个好位置。', '我的角是不是碰到靠垫了？', '别人用手指路，我可以用角。', '我负责检查看哪盆最缺水。', '我的角会不会露出来？', [.6, .58, .68]],
  custom: ['curious', 'wave', '友善', '你好，一起歇会儿？', '击掌成功！', '谢谢，我接到了。', '好像睡过头了。', '今天办公室里有什么新鲜事？', '我看看哪盆需要浇水。', '数到三，我来找你们。', [.34, .34, .38]],
};

function characterProfile(actor) {
  return extraPersonalities[actor.avatarId] ?? extraPersonalities.custom;
}

function extraReaction(actor, action) {
  const [,gesture,mood,greet,highfive,give,wake] = characterProfile(actor);
  if (action === 'wake') return reply('startle', 'stretch', '刚醒', .32, wake, .72);
  if (action === 'greet') return reply('inspect', gesture, mood, .38, greet, .8);
  if (action === 'highfive') return reply('hesitate', 'highfive', mood, .36, highfive, .8);
  if (action === 'give') return reply('inspect', 'receive', mood, .46, give, .67);
  return reply('startle', gesture, mood, .28, extraTapLines[actor.avatarId] ?? '咦，有人在我旁边。', .58);
}

const extraTapLines={
  'sleepy-frog':'呱？我已经醒着半只眼了。','scruffy-bunny':'哎，左耳比我先转头。',
  'goofy-dog':'收到！这是打招呼的暗号吗？','blank-capybara':'我有感觉。等我慢慢回头。',
  'clumsy-panda':'哎！我差点顺势滚出去。','snort-pig':'哼，是谁按了我的响铃？',
  'dazed-penguin':'这一拍需要排队吗？','shy-hedgehog':'吓我一跳，刺还好吧？',
  'grumpy-owl':'我听得见，真不用敲。','tiny-dinosaur':'嗷，小恐龙也会被吓一跳。',
  'floppy-goat':'咩？我以为是哪张纸落下来了。','one-eyed-dumpling':'哦，这次从视野外来的。',
  'squishy-slime':'噗，我又弹回来了。','horned-bean':'好险，还好没有拍到角。',
};

function officeLine(actor, activity) {
  const profile = extraPersonalities[actor.avatarId];
  if(activity==='water')return profile?.[8];
  if(activity==='hide')return profile?.[9];
  if(activity==='phone')return profile?.[7];
  if(activity==='meeting'&&profile)return '我先说一句。'+profile[7];
}
