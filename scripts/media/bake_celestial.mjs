// node scripts/media/bake_celestial.mjs gas_giant 4096
// node scripts/media/bake_celestial.mjs star 4096 5772
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const frontend = join(root, 'frontend')
const require = createRequire(join(frontend, 'package.json'))
const { build } = await import(pathToFileURL(require.resolve('vite/package.json').replace(/package\.json$/, 'dist/node/index.js')))
const [type, pixels = '4096', value] = process.argv.slice(2)
const width = Number(pixels)
if (!['gas_giant', 'ice_giant', 'star', 'terrestrial', 'ocean_world'].includes(type) ||
    ![512, 1024, 2048, 4096, 8192].includes(width)) {
  throw new Error('Expected a surface type and a power-of-two width from 512 to 8192')
}
const style = type === 'star' ? { body_type: type, temperature: Number(value ?? 5772) }
  : { planet_type: type, hydrosphere: value === undefined ? undefined : { water_coverage: Number(value) } }
if (type === 'star' ? !(style.temperature >= 1000 && style.temperature <= 40000)
  : value !== undefined && !(type === 'terrestrial' && Number(value) >= 0 && Number(value) <= 1)) {
  throw new Error('Optional argument is stellar temperature in K or terrestrial water fraction')
}

// Bundle only the shared material, without starting a site or loading a world.
const result = await build({
  root: frontend, configFile: false, logLevel: 'error', publicDir: false,
  build: {
    write: false,
    lib: { entry: 'src/viewers/celestial/bake.ts', name: 'Celestial', formats: ['iife'] },
  },
})
const { code } = result[0].output[0]
const output = join(root, 'exports/video/celestial')
mkdirSync(output, { recursive: true })
const html = join(output, 'bake-' + process.pid + '.html')
const chrome = process.env.CHROME_PATH || (process.platform === 'win32'
  ? join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe') : 'google-chrome')
const suffix = type === 'star' ? '-' + style.temperature + 'K' : value ? '-' + Number(value) : ''
const target = join(output, type + suffix + '-' + width + '.png')
if (existsSync(html)) throw new Error('Temporary HTML already exists')
writeFileSync(html, `<!doctype html><body><script>
${code.replace(/<\/script/gi, '<\\/script')}
try { document.body.textContent = Celestial.bake(${JSON.stringify(style)}, ${width}) }
catch (error) { document.body.textContent = error.message }
</script></body>`, { flag: 'wx' })
try {
  const proc = spawnSync(chrome, ['--headless=new', '--enable-gpu', '--disable-background-networking',
    '--dump-dom', pathToFileURL(html).href], { windowsHide: true, timeout: 120000, maxBuffer: 192 << 20 })
  if (proc.error) throw proc.error
  const body = proc.stdout.toString().split('<body>')[1]?.split('</body>')[0] ?? ''
  const prefix = 'data:image/png;base64,'
  if (proc.status || !body.startsWith(prefix)) throw new Error(body.slice(0, 500) || proc.stderr.toString())
  writeFileSync(target, Buffer.from(body.slice(prefix.length), 'base64'))
  console.log(target)
} finally {
  unlinkSync(html)
}
