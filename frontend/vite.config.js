import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig(({ mode }) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const settings = loadEnv(mode, root, 'ADMIN_');
  const backend = settings.ADMIN_API_TARGET || 'http://127.0.0.1:8080';
  return {
    plugins: [vue()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      proxy: {
        '/v1/admin/service-configuration': { target: backend, changeOrigin: false },
        '/v1/admin/node': { target: backend, changeOrigin: false },
        '/v1/admin': backend,
        '/admin/auth': backend,
        '/docs': backend,
        '/openapi.json': backend,
      },
    },
  };
});
