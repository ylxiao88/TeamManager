import { buildOfficeAssets } from './build.mjs';

const contentTypes = {
  'index.html': 'text/html; charset=utf-8',
  'office.css': 'text/css; charset=utf-8',
  'office.js': 'application/javascript; charset=utf-8',
};

export function officeRoomPlugin() {
  return {
    name: 'teammanager-office-room',
    async generateBundle() {
      const { desktop } = await buildOfficeAssets();
      for (const [name, source] of Object.entries(desktop)) {
        this.emitFile({ type: 'asset', fileName: 'office-room/' + name, source });
      }
    },
    configureServer(server) {
      let office;
      server.middlewares.use('/office-room', async (request, response, next) => {
        const name = request.url?.split('?')[0].slice(1);
        if (!Object.hasOwn(contentTypes, name)) return next();
        try {
          if (!office || name === 'index.html') office = buildOfficeAssets();
          const { desktop } = await office;
          response.setHeader('Content-Type', contentTypes[name]);
          response.setHeader('Cache-Control', 'no-store');
          response.end(desktop[name]);
        } catch (error) {
          next(error);
        }
      });
    },
  };
}
