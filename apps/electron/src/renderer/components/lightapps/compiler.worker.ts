// Only parse text here. Generated code is executed exclusively in the sandbox.
import { transform } from 'sucrase'
import { compile } from 'tailwindcss'
import theme from 'tailwindcss/theme.css?raw'
import preflight from 'tailwindcss/preflight.css?raw'

self.onmessage = async ({ data }: MessageEvent<string>) => {
  try {
    const { code } = transform(data, { transforms: ['typescript', 'jsx', 'imports'], production: true, filePath: 'App.tsx' })
    const tokens = data.match(/[-\w:./!%#\[\],()]+/g) ?? []
    const candidates = [...new Set(tokens.filter(token => token.length <= 150))].slice(0, 5000)
    const css = (await compile(theme + '\n' + preflight + '\n@tailwind utilities;')).build(candidates)
    self.postMessage({ code, css })
  } catch (error) {
    self.postMessage({ error: String(error) })
  }
}
