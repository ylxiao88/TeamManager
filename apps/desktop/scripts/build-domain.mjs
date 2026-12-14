import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
await build({absWorkingDir:root,entryPoints:['src/workspace/engine-entry.ts'],outfile:process.argv[2],bundle:true,platform:'neutral',format:'iife',target:'es2020',minify:true,legalComments:'none'});
