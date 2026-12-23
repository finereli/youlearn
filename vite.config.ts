// pwa-kit: shell/vite.config.ts v11
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { VitePWA } from 'vite-plugin-pwa'
import { buildNumber, pwaOptions } from './shared/build/pwa-build'

// Seams: MAJOR, the manifest, includeAssets.
const MAJOR = 1

export default defineConfig({
  define: {
    __BUILD__: JSON.stringify(buildNumber(MAJOR)),
  },
  resolve: {
    alias: { $shared: fileURLToPath(new URL('./shared', import.meta.url)) },
  },
  plugins: [
    svelte(),
    VitePWA(
      pwaOptions({
        includeAssets: ['icons/*.png', 'shows/*.jpg'],
        // The show art is part of the home page: precache it with the shell.
        globPatterns: ['**/*.{js,css,html,png,svg,jpg}'],
        // Pictures of shows added to the catalog since this build: kept once seen.
        workbox: {
          runtimeCaching: [
            {
              urlPattern: ({ url, sameOrigin }: { url: URL; sameOrigin: boolean }) => sameOrigin && url.pathname.startsWith('/api/art/'),
              handler: 'CacheFirst',
              options: { cacheName: 'show-art', expiration: { maxEntries: 100 }, cacheableResponse: { statuses: [200] } },
            },
          ],
        },
        manifest: {
          name: 'YouLearn',
          short_name: 'YouLearn',
          description: 'Wild Kratts without the rest of YouTube.',
          lang: 'en',
          dir: 'ltr',
          start_url: '/',
          scope: '/',
          display: 'standalone',
          // Video wants landscape, the episode grid works either way.
          orientation: 'any',
          background_color: '#0f2e2c',
          theme_color: '#0f2e2c',
          icons: [
            { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
            { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
            { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          ],
        },
      })
    ),
  ],
})
