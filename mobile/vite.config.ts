import path from 'path'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import pkg from '../package.json'

// Phone-optimised second entry point. Reuses everything in ../src via the `@` alias.
// Served at <host>/mobile/ and (via MOBILE_HOST) at the root of its own subdomain.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, path.resolve(__dirname, '..'), '')
  const port = Number(env.VITE_MOBILE_PORT || 5174)

  return {
    root: __dirname,
    base: '/mobile/',
    publicDir: path.resolve(__dirname, '../public'),
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '../src'),
      },
    },
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
    },
    build: {
      outDir: path.resolve(__dirname, '../dist/mobile'),
      emptyOutDir: true,
      chunkSizeWarningLimit: 3000,
      rollupOptions: {
        onwarn(warning, defaultHandler) {
          if (warning.message?.includes("didn't resolve at build time")) return
          if (warning.code === 'MIXED_DYNAMIC_STATIC') return
          defaultHandler(warning)
        },
      },
    },
    css: {
      postcss: path.resolve(__dirname, '..'),
    },
    plugins: [
      react(),
      VitePWA({
        registerType: 'autoUpdate',
        // The SW is registered manually in main.tsx (scope depends on path vs. subdomain)
        injectRegister: null,
        includeAssets: ['icons/favicon-black.png', 'icons/favicon-white.png', 'apple-touch-icon-180x180.png'],
        manifest: {
          name: 'Oksskolten Mobile',
          short_name: 'Oksskolten',
          description: 'Personal RSS Reader (mobile)',
          lang: 'en',
          theme_color: '#ffffff',
          background_color: '#4D6782',
          display: 'standalone',
          scope: './',
          start_url: './inbox',
          icons: [
            { src: 'pwa-64x64.png', sizes: '64x64', type: 'image/png' },
            { src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' },
            { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png' },
            { src: 'maskable-icon-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
            { src: 'icons/favicon-black.png', sizes: '64x64', type: 'image/png' },
          ],
        },
        workbox: {
          maximumFileSizeToCacheInBytes: 2 * 1024 * 1024,
          globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
          navigateFallback: '/mobile/index.html',
          navigateFallbackDenylist: [/^\/api\//],
          runtimeCaching: [
            {
              urlPattern: /google\.com\/s2\/favicons/,
              handler: 'CacheFirst',
              options: {
                cacheName: 'favicons',
                expiration: { maxEntries: 200, maxAgeSeconds: 2592000 },
              },
            },
            {
              urlPattern: /\/api\/articles\/by-url/,
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'article-detail',
                expiration: { maxEntries: 200, maxAgeSeconds: 604800 },
              },
            },
            {
              urlPattern: ({ url }: { url: URL }) =>
                url.pathname.startsWith('/api/')
                && url.pathname !== '/api/health'
                && url.pathname !== '/api/me'
                && url.pathname !== '/api/login'
                && url.pathname !== '/api/logout'
                && !url.pathname.startsWith('/api/auth/')
                && !url.pathname.startsWith('/api/oauth/'),
              handler: 'NetworkFirst',
              options: {
                cacheName: 'api',
                expiration: { maxEntries: 100, maxAgeSeconds: 86400 },
              },
            },
            {
              urlPattern: /\.(png|jpg|jpeg|webp|gif)$/,
              handler: 'CacheFirst',
              options: {
                cacheName: 'images',
                expiration: { maxEntries: 100, maxAgeSeconds: 2592000 },
              },
            },
          ],
        },
      }),
    ],
    server: {
      host: '0.0.0.0',
      port,
      proxy: {
        '/api': env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:3000',
      },
    },
  }
})
