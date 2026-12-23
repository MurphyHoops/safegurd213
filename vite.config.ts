import fs from 'fs';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

function readAppVersion(): string {
  try {
    const pkgPath = path.resolve(__dirname, 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    return String(parsed?.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, '.', '');
    const appVersion = readAppVersion();
    // 仅在构建/服务启动时生成一次签名，避免 dev 每次刷新 HTML 都变签名导致误判“版本升级”循环拦截
    const stableBuildSig =
      mode === 'production'
        ? `savior_prod_${appVersion}_${Date.now()}`
        : `savior_dev_${appVersion}`;
    return {
      server: {
        port: 3000,
        host: '0.0.0.0',
        hmr: false,
      },
      plugins: [
        react(),
        {
          name: 'savior-build-sig-inject',
          transformIndexHtml(html: string) {
            return html.replace('__VITE_BUILD_SIG__', stableBuildSig);
          }
        }
      ],
      define: {
        'process.env.API_KEY': JSON.stringify(env.GEMINI_API_KEY),
        'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY)
      },
      resolve: {
        alias: {
          '@': path.resolve(__dirname, '.'),
        }
      }
    };
});
