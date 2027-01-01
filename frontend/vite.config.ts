import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { createHash } from 'node:crypto'
import { execFileSync, execSync } from 'child_process'
import { cpSync, createReadStream, existsSync, readdirSync, readFileSync } from 'fs'
import { parse } from 'yaml'
import { ebmPackages, playgroundRuntime, playgroundRuntimePath } from './playgroundRuntime'

const CESIUM_MIME: Record<string, string> = {
  '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.ktx2': 'image/ktx2',
  '.html': 'text/html', '.xml': 'application/xml', '.txt': 'text/plain',
}

/**
 * Cesium loads its Workers, ThirdParty, Assets and Widgets from
 * `window.CESIUM_BASE_URL` at runtime, so they must exist as plain static files
 * next to the app: served from node_modules in dev, copied into the build output
 * for production. They are third-party runtime assets, never committed.
 */
function cesiumStaticAssets(base: string): Plugin {
  const source = path.resolve(__dirname, 'node_modules/cesium/Build/Cesium')
  const directories = ['Workers', 'ThirdParty', 'Assets', 'Widgets']
  // Dev requests always use an absolute path even when the build base is './'.
  const prefix = `${(base.startsWith('/') ? base : '/').replace(/\/$/, '')}/cesium/`
  let outDir = ''
  return {
    name: 'dreamulator-cesium-assets',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = decodeURIComponent((request.url ?? '').split('?')[0])
        if (!url.startsWith(prefix)) {
          next()
          return
        }
        const relative = url.slice(prefix.length)
        const file = path.resolve(source, relative)
        if (!directories.some(dir => relative.startsWith(`${dir}/`)) || !file.startsWith(source) || !existsSync(file)) {
          response.statusCode = 404
          response.end()
          return
        }
        response.setHeader('Content-Type', CESIUM_MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream')
        createReadStream(file).pipe(response)
      })
    },
    closeBundle() {
      // Vitest runs the build pipeline with a dummy outDir; never copy assets there.
      if (process.env.VITEST) return
      for (const dir of directories) {
        cpSync(path.join(source, dir), path.join(outDir, 'cesium', dir), { recursive: true })
      }
    },
  }
}

/** Preview-only: missing /data/ files answer 404 instead of index.html. */
function previewMissingData404(): Plugin {
  let directory = ''
  return {
    name: 'preview-missing-data-404',
    configResolved(config) {
      directory = path.resolve(config.root, config.build.outDir)
    },
    configurePreviewServer(server) {
      // Registered before Vite's static middleware, so missing data files
      // answer 404 instead of falling through to the SPA index.
      server.middlewares.use((request, response, next) => {
        const pathname = decodeURIComponent((request.url ?? '').split('?')[0])
        if (!pathname.startsWith('/data/') || existsSync(path.join(directory, pathname))) {
          next()
          return
        }
        response.statusCode = 404
        response.end()
      })
    },
  }
}

function gitCommitHash(): string {
  try {
    if (!existsSync(path.resolve(__dirname, '../.git'))) return ''
    const options = { cwd: __dirname, encoding: 'utf-8' as const }
    if (execSync('git status --porcelain --untracked-files=no', options).trim()) return ''
    return execSync('git rev-parse --short HEAD', options).trim()
  } catch {
    return ''
  }
}

// Main and worker builds have separate Rollup graphs. Share only the inventory
// for this build, so the final declaration also covers lazy workers.
function distribution() {
  const packages = new Set<string>()
  const root = path.resolve(__dirname, '..')
  function collect(): Plugin {
    return {
      name: 'dreamulator-collect-credits',
      generateBundle(_, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk') continue
          for (const [id, info] of Object.entries(chunk.modules)) {
            if (!info.renderedLength) continue
            const file = id.replace(/^\0/, '').split('?')[0].replaceAll('\\', '/')
            const offset = file.lastIndexOf('/node_modules/')
            if (offset === -1) continue
            const tail = file.slice(offset + 14).split('/')
            const directory = file.slice(0, offset + 14) + tail.slice(0, tail[0].startsWith('@') ? 2 : 1).join('/')
            packages.add(path.relative(__dirname, directory).split(path.sep).join('/'))
          }
        }
      },
    }
  }
  function generate(command: string, input?: string) {
    return execFileSync('uv', ['run', '--no-project', 'python', 'scripts/release/web_distribution.py', command],
      { cwd: root, input, maxBuffer: 96 * 1024 * 1024 })
  }
  let source: Buffer
  let sha256: string
  let runtime: string
  const publish: Plugin = {
    name: 'dreamulator-source-notices',
    apply: 'build',
    enforce: 'post',
    config() {
      source = generate('source')
      sha256 = createHash('sha256').update(source).digest('hex')
      return { define: { __SOURCE_SHA256__: JSON.stringify(sha256) } }
    },
    configResolved(config) {
      runtime = path.join(config.publicDir, playgroundRuntimePath)
    },
    generateBundle() {
      const filename = 'dreamulator-' + sha256 + '.zip'
      const directory = path.resolve(root, 'src/dreamulator/notices')
      const emit = (name: string, contents: string | Buffer) =>
        this.emitFile({ type: 'asset', fileName: 'notices/' + name, source: contents })
      emit(filename, source)
      emit('source.sha256', sha256 + '  ' + filename + '\n')
      emit('LICENSE.txt', readFileSync(path.resolve(root, 'LICENSE')))
      for (const name of readdirSync(directory).filter(name => name.endsWith('.txt'))) {
        emit(name, readFileSync(path.join(directory, name)))
      }
      emit('THIRD-PARTY.txt', generate('notices', JSON.stringify({ packages: [...packages], runtime })))
    },
  }
  return { collect, publish }
}

/**
 * Stamp the deployment mode into the built index.html so the API server can
 * tell a static bundle (read-only site) from the API-mode app it is meant to
 * serve; neither the copied data directory nor the bundled strings differ.
 */
function buildModeStamp(staticMode: boolean): Plugin {
  return {
    name: 'dreamulator-build-mode',
    transformIndexHtml() {
      return [{
        tag: 'meta',
        attrs: { name: 'dreamulator-build-mode', content: staticMode ? 'static' : 'api' },
        injectTo: 'head',
      }]
    },
  }
}

export default defineConfig(({ mode, isPreview }) => {
  // Load env vars from .env, .env.[mode], etc.
  const env = loadEnv(mode, process.cwd(), '')
  const base = env.VITE_BASE_PATH || '/'
  const release = distribution()
  const apiPrefix = base.startsWith('/') ? base.replace(/\/$/, '') : ''

  // Read version from package.json so it stays in sync automatically.
  const pkg = JSON.parse(
    readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8'),
  ) as { version: string }

  // Keep the imported world on the same stellar, orbital and planetary defaults as Earthlike.
  const system = parse(readFileSync(
    path.resolve(__dirname, '../data/templates/earthlike/layers/astronomy/input/stellar.yaml'), 'utf-8',
  ))
  const earthlike = parse(readFileSync(
    path.resolve(__dirname, '../data/templates/earthlike/layers/geological/input/planets.yaml'), 'utf-8',
  ))

  return {
    // GitHub Pages serves at /<repo-name>/ — set via VITE_BASE_PATH or default to '/'
    base,

    // The dev server keeps Vite's SPA fallback for BrowserRouter deep links.
    // Static previews still answer missing data files with 404 via the
    // preview-only middleware below, matching GitHub Pages for map fallbacks.

    plugins: [react(), release.collect(), release.publish, previewMissingData404(), buildModeStamp(env.VITE_STATIC_MODE === 'true'), cesiumStaticAssets(base), !isPreview && mode !== 'test' && playgroundRuntime(true)],
    worker: { format: 'es', plugins: () => [release.collect()] },

    // Inject build-time constants so version numbers never go stale.
    define: {
      __SOURCE_SHA256__: JSON.stringify(''),
      __APP_VERSION__: JSON.stringify(pkg.version),
      __EARTHLIKE_SYSTEM__: JSON.stringify(system),
      __EARTHLIKE_PLANET__: JSON.stringify(earthlike.planets[0]),
      __GIT_COMMIT__: JSON.stringify(gitCommitHash()),
      __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10)),
      __PLAYGROUND_RUNTIME_PATH__: JSON.stringify(playgroundRuntimePath),
      __EBM_PACKAGES__: JSON.stringify(ebmPackages),
    },

    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
        // Single-source colour palette shared with the Python backend.
        '@dreamulator/palettes': path.resolve(__dirname, '../src/dreamulator/map/palettes.json'),
        '@dreamulator/layer-export': path.resolve(__dirname, '../src/dreamulator/map/layer_export.json'),
        // Single-source parameter registry (see parameter_registry.py).
        '@dreamulator/parameters': path.resolve(
          __dirname,
          '../src/dreamulator/parameter_registry.json',
        ),
      },
    },
    // Support top-level await (required by Three.js WebGPU module)
    build: {
      target: ['chrome89', 'edge89', 'firefox89', 'safari15'],
      // Static builds carry the exported world data and the static-mode flag;
      // they go to their own directory so `dreamulator serve`, which mounts
      // `dist/`, never hands out a read-only bundle as if it were the app.
      outDir: env.VITE_STATIC_MODE === 'true' ? 'dist-static' : 'dist',
    },
    optimizeDeps: {
      // The ZIP writer is imported only inside the export worker. Discovering
      // it on first use would reload the dev page in the middle of a download.
      include: ['fflate'],
      esbuildOptions: {
        target: 'es2022',
      },
    },
    server: {
      fs: {
        // Allow the frontend project root (serves index.html) plus the shared
        // palette JSON in the backend src/ tree. Specifying `allow` REPLACES
        // Vite's default scope, so the root must be listed explicitly.
        allow: [path.resolve(__dirname, '.'), path.resolve(__dirname, '../src')],
      },
      port: 5173,
      proxy: {
        [`${apiPrefix}/api`]: {
          target: 'http://127.0.0.1:8000',
          changeOrigin: true,
          rewrite: url => url.slice(apiPrefix.length),
        },
      },
    },
  }
})
