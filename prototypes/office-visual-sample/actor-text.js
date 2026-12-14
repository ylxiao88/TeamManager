const actorDialogue = {
  recover: {
    focused: ['我去把它找回来。', '先找东西，再做别的。'],
    surprised: ['刚才还在这里。', '位置变了，得重新看看。'],
    pleased: ['找到了，放回好找的地方。', '这次我记住放哪儿了。'],
  },
  rest: {
    tired: ['我想找个地方歇一会儿。', '腿也需要休息。'],
    surprised: ['这边有人了，我去另一边。', '看来得换个座位。'],
    pleased: ['这里刚好能歇一会儿。', '这个位置还不错。'],
  },
  coffee: {
    focused: ['要不要喝杯咖啡？', '也许有人想一起喝杯咖啡。'],
    surprised: ['那我问问别人。', '这位忙着，我换个人问。'],
    pleased: ['给你，拿稳。', '这杯终于送到了。'],
  },
  decline: {
    tired: ['我先歇一会儿，下次吧。', '现在不太想动。'],
    focused: ['我手上还有事，一会儿再聊。', '先把这一件做完吧。'],
  },
  water: {
    focused: ['先看看哪盆土干了。', '这盆叶子好像有点蔫。'],
    surprised: ['盆栽挪了，我去找它。', '得按盆栽的新位置走。'],
    pleased: ['浇好了，等土吸一会儿。', '水够了，这盆可以放心了。'],
  },
};
const actorSpeechStyles={
  'crooked-cat':'嗯，','blank-duck':'嘎，','sleepy-frog':'呱，','goofy-dog':'诶，',
  'snort-pig':'哼哼，','floppy-goat':'咩，','tiny-dinosaur':'嗷，','squishy-slime':'噗，',
  'awkward-axolotl':'那、那个，','shy-hedgehog':'小声说，',
  'scruffy-bunny':'等等，','blank-capybara':'慢慢来。','clumsy-panda':'稳住，',
  'dazed-penguin':'按顺序来。','lazy-seal':'唔……','grumpy-owl':'听我说，',
  'toothy-hamster':'我来整理。','one-eyed-dumpling':'我看清了。','three-eyed-fuzz':'三只眼都看见了。','horned-bean':'我来！',
};
const actorThoughtStyles={
  daydream:'等我想一想。', tidy:'先记下来。', shy:'小声提醒自己。', curious:'这下有意思了。', lounge:'慢慢来。',
};

function actorEventText(actor,event,mood,channel) {
  const lines=actorDialogue[event]?.[mood] ?? actorDialogue[event]?.focused;
  if(!lines)return null;
  const choice=channel==='thought'?1:0;
  const profile=extraPersonalities[actor.avatarId];
  if(event==='water'&&mood==='focused'&&profile&&channel==='speech')return profile[8];
  const prefix=channel==='speech'?actorSpeechStyles[actor.avatarId]??'':actorThoughtStyles[characterProfile(actor)[0]]??'';
  return prefix+lines[choice];
}

function expressActorEvent(actor,event,mood,spoken=false) {
  const mind=actorMind(actor);
  mind.mood=mood;
  if(spoken){
    const text=actorEventText(actor,event,mood,'speech');
    if(text)speak(actor,text);
  }
  const text=actorEventText(actor,event,mood,'thought');
  if(text)queueThought(actor,event,.2,2,text);
}
