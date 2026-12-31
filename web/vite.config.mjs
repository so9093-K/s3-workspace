import { defineConfig } from 'vite';

const port = Number(process.env.WORKSPACE_API_PORT ?? 8080);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WORKSPACE_API_PORT 형식 오류');
const local = {
  host: '127.0.0.1',
  strictPort: true,
  cors: false,
  fs: { allow: ['.', '../node_modules', '../sdk/typescript/dist'] },
  proxy: {
    '^/v1/': {
      target: 'http://127.0.0.1:' + port,
      followRedirects: false,
      configure(proxy) {
        proxy.on('proxyReq', request => request.removeHeader('cookie'));
      },
    },
  },
};

export default defineConfig({ server: local, preview: local });
