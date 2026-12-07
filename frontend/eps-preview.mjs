import { once } from 'node:events'
import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))
export const epsCandidateVersion = '170ed28611ed56ef994626be3ada1c843ba26405'

async function listen(server, port, host) {
  if (port !== 0) return server.listen()
  const listening = once(server.httpServer, 'listening')
  server.httpServer.listen(0, host)
  await listening
}

export async function startEpsPreviewServer({ candidate, namelists, surfaceFiles, base, host, port, allowedHosts = [], solverPlugins = [] }) {
  if (!base.startsWith('/') || !base.endsWith('/') || base.startsWith('//')) {
    throw new Error('VITE_BASE_PATH must be an absolute path ending in /.')
  }
  if (!namelists.plasim_namelist || !namelists.planet_namelist) throw new Error('Missing T21 namelists.')
  const candidateBase = `${base}_eps-candidate/`
  const requireCandidate = createRequire(join(candidate, 'package.json'))
  const candidateVite = await import(join(dirname(requireCandidate.resolve('vite/package.json')), 'dist/node/index.js'))
  const solver = await candidateVite.createServer({
    root: candidate,
    base: candidateBase,
    publicDir: false,
    configFile: false,
    resolve: { alias: { '@': join(candidate, 'src') } },
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: '127.0.0.1', port: 0, watch: null, hmr: false,
      fs: { allow: [candidate], deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', `${candidate}/public/**`, `${candidate}/dist/**`] } },
    plugins: [...solverPlugins, {
      name: 'eps-aquaplanet-fixture',
      configureServer(server) {
        server.middlewares.use(`${candidateBase}fixture.json`, (_request, response) => {
          response.setHeader('Content-Type', 'application/json')
          response.end(JSON.stringify({ version: epsCandidateVersion, namelists, surfaceFiles }))
        })
      },
    }],
  })

  let app
  const close = async () => { await Promise.all([app?.close(), solver.close()]) }
  try {
    await listen(solver, 0, '127.0.0.1')
    const solverPort = solver.httpServer.address().port
    app = await createServer({
      root,
      base,
      define: { 'import.meta.env.VITE_EPS_LIVE_PREVIEW': JSON.stringify('1') },
      plugins: base === '/' ? [] : [{
        name: 'eps-preview-proxy-base',
        configureServer(server) {
          const prefix = base.slice(0, -1)
          server.middlewares.use((request, _response, next) => {
            const url = request.url
            if (url?.startsWith('/') && !url.startsWith(base) && url.split('?')[0] !== prefix) {
              request.url = `${prefix}${url}`
            }
            next()
          })
        },
      }],
      server: {
        host, allowedHosts, port,
        strictPort: true,
        hmr: false,
        proxy: { [candidateBase]: { target: `http://127.0.0.1:${solverPort}`, changeOrigin: true } },
      },
    })
    await listen(app, port, host)
    return { app, close }
  } catch (error) {
    await close()
    throw error
  }
}

async function runPreview() {
  const [candidatePath, fixturePath] = process.argv.slice(2)
  if (!candidatePath || !fixturePath) {
    throw new Error('Usage: node eps-preview.mjs <candidate checkout> <T21 aquaplanet namelist directory>')
  }
  const candidate = resolve(candidatePath)
  const fixture = resolve(fixturePath)
  const base = process.env.VITE_BASE_PATH ?? '/'
  const namelists = Object.fromEntries(await Promise.all((await readdir(fixture))
    .filter(name => name.endsWith('_namelist'))
    .map(async name => [name, await readFile(join(fixture, name), 'utf8')])))
  process.chdir(root)
  const { app, close } = await startEpsPreviewServer({ candidate, namelists, base,
    host: process.env.EPS_PREVIEW_HOST ?? '127.0.0.1',
    allowedHosts: process.env.EPS_PREVIEW_ALLOWED_HOST ? [process.env.EPS_PREVIEW_ALLOWED_HOST] : [],
    port: Number(process.env.EPS_PREVIEW_PORT ?? 8001),
  })
  try {
    app.printUrls()
    console.log(`EPS live map: ${base}dev/eps`)
    await new Promise(done => {
      process.once('SIGINT', done)
      process.once('SIGTERM', done)
    })
  } finally {
    await close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runPreview()
