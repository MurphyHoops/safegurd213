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

export default defineConfig(({ command, mode }) => {
    const env = loadEnv(mode, '.', '');
    const appVersion = readAppVersion();
    const isDev = command === 'serve';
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
          transformIndexHtml: {
            order: 'post',
            handler(html: string) {
              // 严格排除 /@vite/client、/@react-refresh 等 Vite 开发热更新内部脚本，仅拦截应用主入口脚本
              const isViteInternalSrc = (src: string) =>
                /^\/@|\b@vite\/client\b|\b@react-refresh\b/i.test(src.trim());

              const scriptTagRe = /<script\b([^>]*)\btype=["']module["']([^>]*)\bsrc=["']([^"']+)["']([^>]*)>\s*<\/script>/gi;
              let matchedTag: string | null = null;
              let entrySrc = isDev ? '/index.tsx' : '';
              let m: RegExpExecArray | null;
              while ((m = scriptTagRe.exec(html)) !== null) {
                const candidateSrc = String(m[3] || '').trim();
                if (!candidateSrc || isViteInternalSrc(candidateSrc)) {
                  continue;
                }
                if (isDev) {
                  if (/\/index\.tsx(\?|$)/i.test(candidateSrc)) {
                    matchedTag = m[0];
                    entrySrc = candidateSrc;
                    break;
                  }
                } else {
                  matchedTag = m[0];
                  entrySrc = candidateSrc;
                  break;
                }
              }

              if (!isDev && !entrySrc) {
                console.warn('[savior-build-sig-inject] No production module entry script matched in index.html');
              }

              let out = html
                .replace('__VITE_BUILD_SIG__', stableBuildSig)
                .replace('__VITE_ENTRY_SRC__', entrySrc)
                .replace('__VITE_IS_DEV__', isDev ? 'true' : 'false');

              if (matchedTag) {
                const bootMetaScript = `<script>window.__SAVIOR_ENTRY_SRC__=${JSON.stringify(entrySrc)};window.__SAVIOR_BUILD_SIG__=${JSON.stringify(stableBuildSig)};window.__SAVIOR_IS_DEV__=${isDev ? 'true' : 'false'};</script>`;
                out = out.replace(
                  matchedTag,
                  `${bootMetaScript}\n  ${matchedTag}`
                );
              }
              return out;
            }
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
