import { createServer } from 'vite';

const server = await createServer({
  cacheDir: 'doc/material/deferred-raster-vite',
  server: { host: '127.0.0.1', port: 12672, strictPort: true, hmr: false },
});
await server.listen();
server.printUrls();
