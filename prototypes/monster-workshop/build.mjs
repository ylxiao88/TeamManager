import { mkdir, readFile, writeFile } from 'node:fs/promises';

const here = (path) => new URL(path, import.meta.url);
const assets = (path) => here('../../apps/desktop/src/assets/user-avatars/' + path);
const output = here('../../output/monster-workshop/');
const read = (path) => readFile(here(path), 'utf8');
const { assets: avatarManifest } = JSON.parse(await readFile(assets('manifest.json'), 'utf8'));
const { sheets } = JSON.parse(await read('assets/atlas-manifest.json'));
const avatarNames = new Map(avatarManifest.map(({ id, name }) => [id, name]));
const avatars = sheets.flatMap(({ avatarIds }) => avatarIds.map((id) => {
  const name = avatarNames.get(id);
  if (!name) throw new Error('Missing avatar metadata for ' + id);
  return { id, name };
}));
const readAtlas = (key) => Promise.all(sheets.map(async (sheet) => {
  const png = await readFile(here('assets/' + sheet[key]));
  return 'data:image/png;base64,' + png.toString('base64');
}));
const [spriteSheets, rearSpriteSheets] = await Promise.all([readAtlas('asset'), readAtlas('rearAsset')]);
const [html, css, ...modules] = await Promise.all([
  'index.html', 'workshop.css', 'art.js', 'characters.js', 'navigation.js', 'behavior.js', 'bowling.js', 'game.js',
].map(read));
const script = [
  '"use strict";',
  'const avatarCatalog = ' + JSON.stringify(avatars).replaceAll('<', '\\u003c') + ';',
  'const spriteSheets = ' + JSON.stringify(spriteSheets) + ';',
  'const rearSpriteSheets = ' + JSON.stringify(rearSpriteSheets) + ';',
  ...modules,
].join('\n');
await mkdir(output, { recursive: true });
const artifact = new URL('monster-workshop.html', output);
await writeFile(artifact, html.replace('/* WORKSHOP_STYLE */', () => css).replace('/* WORKSHOP_SCRIPT */', () => script));
console.log(artifact.pathname);
