import { defineConfig } from 'vite'

// The mobile/G2 core modules are plain CommonJS so Node can run them directly in
// tests and in the mobile engine. The browser bundle needs them too, so they are
// wrapped here rather than duplicated: the wrapper supplies `module`/`exports`
// and rewrites relative `require('./x.cjs')` calls into real ESM imports, which
// is what the shared text-safety module needs to reach the renderer.
const SHARED_CJS = [
  '/tools/mobile_g2_display_core.cjs',
  '/tools/mobile_text_safety.cjs',
  '/tools/mobile_audio_frame.cjs',
  '/tools/reader_text.cjs',
  '/tools/g2_chart.cjs',
]

export default defineConfig({
  server: { host: true, port: 5173 },
  build: { target: 'esnext' },
  plugins: [{
    name: 'even-brain-shared-g2-core',
    enforce: 'pre',
    transform(code, id) {
      const normalized = id.replace(/\\/g, '/').split('?')[0]
      if (!SHARED_CJS.some((suffix) => normalized.endsWith(suffix))) return null
      const imports: string[] = []
      const rewritten = code.replace(/require\(\s*["'](\.[^"']+\.cjs)["']\s*\)/g, (_match, specifier) => {
        const binding = `__sharedCjs${imports.length}`
        imports.push(`import ${binding} from '${specifier}';`)
        return binding
      })
      return {
        code: `${imports.join('\n')}\nconst module = { exports: {} }; const exports = module.exports;\n${rewritten}\nexport default module.exports;`,
        map: null,
      }
    },
  }],
})
