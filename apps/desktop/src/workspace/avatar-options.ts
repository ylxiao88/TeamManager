export const avatarOptions = [
  ['crooked-cat', '歪嘴猫'], ['blank-duck', '发呆鸭'],
  ['sleepy-frog', '困困蛙'], ['scruffy-bunny', '炸毛兔'],
  ['goofy-dog', '歪牙狗'], ['blank-capybara', '放空豚'],
  ['clumsy-panda', '迷糊熊猫'], ['snort-pig', '哼唧猪'],
  ['dazed-penguin', '呆呆企鹅'], ['shy-hedgehog', '害羞刺猬'],
  ['lazy-seal', '懒懒海豹'], ['grumpy-owl', '皱眉猫头鹰'],
  ['tiny-dinosaur', '笨笨恐龙'], ['awkward-axolotl', '社恐六角龙'],
  ['toothy-hamster', '仓鼠团子'], ['floppy-goat', '咩咩羊'],
  ['one-eyed-dumpling', '独眼团子'], ['three-eyed-fuzz', '三眼毛球'],
  ['squishy-slime', '软泥怪'], ['horned-bean', '长角豆包'],
] as const;

export const isAvatarId = (value:string) => avatarOptions.some(([id])=>id===value);
