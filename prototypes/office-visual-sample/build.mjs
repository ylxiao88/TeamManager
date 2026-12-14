import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const here = (relative) => new URL(relative, import.meta.url);
const read = (relative) => readFile(here(relative), 'utf8');

export async function buildOfficeAssets() {
  const oldAssets = '../monster-workshop/assets/';
  const { sheets } = JSON.parse(await read(oldAssets + 'atlas-manifest.json'));
  const { assets } = JSON.parse(await read('../../apps/desktop/src/assets/user-avatars/manifest.json'));
  const side = JSON.parse(await read('assets/side-atlas.json'));
  const names = new Map(assets.map(({ id, name }) => [id, name]));
  const allAvatarSpecs = sheets.flatMap(({ avatarIds }, sheet) => avatarIds.map((id, cell) => ({
    id, name: names.get(id), sheet, cell, sideIndex: side.avatarIds.indexOf(id),
  })));
  const avatarSpecs = side.avatarIds.map((id, sideIndex) => {
    const spec = allAvatarSpecs.find((entry) => entry.id === id);
    if (!spec?.name || spec.sideIndex !== sideIndex) throw new Error('Missing avatar ' + id);
    return spec;
  });

  const png = async (relative) => 'data:image/png;base64,' + (await readFile(here(relative))).toString('base64');
  const poseKinds = ['coffee-hold', 'coffee-sip', 'typing-front', 'typing-back'];
  const [front, rear, profile, poses, template, css, ...scripts] = await Promise.all([
    Promise.all(sheets.map(({ asset }) => png(oldAssets + asset))),
    Promise.all(sheets.map(({ rearAsset }) => png(oldAssets + rearAsset))),
    png('assets/' + side.asset),
    Promise.all(poseKinds.map(async kind => [
      kind, await Promise.all(sheets.map((_, i) => png('assets/' + kind + '-' + (i + 1) + '.png'))),
    ])),
    ...['index.html', 'sample.css', 'scene-art.js', '../monster-workshop/navigation.js', 'sprites.js', 'handheld-art.js', 'personalities.js', 'thoughts.js',
      'autonomy.js', 'props.js', 'furniture-interaction.js', 'office-events.js', 'sample-bowling.js', 'evolution.js', 'actor-text.js', 'actor-plans.js', 'office-mess.js',
      'activity-balance.js', 'actor-leisure.js', 'scene-state.js', 'office-roster.js', 'bubble-editor.js', 'sample.js'].map(read),
  ]);

  const script = [
    '"use strict";',
    'const avatarSpecs = ' + JSON.stringify(avatarSpecs).replaceAll('<', '\\u003c') + ';',
    'const allAvatarSpecs = ' + JSON.stringify(allAvatarSpecs).replaceAll('<', '\\u003c') + ';',
    'const atlasSources = ' + JSON.stringify({ front, rear, profile, poses: Object.fromEntries(poses) }) + ';',
    ...scripts,
  ].join('\n');
  return {
    desktop: {
      'index.html': template
        .replace('<style>/* SAMPLE_STYLE */</style>', '<link rel="stylesheet" href="./office.css">')
        .replace('<script>/* SAMPLE_SCRIPT */</script>', '<script src="./office.js"></script>'),
      'office.css': css,
      'office.js': script,
    },
    standalone: () => template.replace('/* SAMPLE_STYLE */', () => css).replace('/* SAMPLE_SCRIPT */', () => script),
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const assets = await buildOfficeAssets();
  if (process.argv.includes('--desktop')) {
    const portable = here('../../apps/desktop/public/office-room/');
    await mkdir(portable, { recursive: true });
    await Promise.all(Object.entries(assets.desktop).map(([file, source]) => writeFile(new URL(file, portable), source)));
  } else {
    const output = here('../../output/office-visual-sample/');
    await mkdir(output, { recursive: true });
    const artifact = new URL('office-visual-sample.html', output);
    await writeFile(artifact, assets.standalone());
    console.log(artifact.pathname);
  }
}
