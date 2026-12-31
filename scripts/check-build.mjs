import assert from 'node:assert/strict'
import { readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

// Desktop may be linked directly to lib/. Standalone probes must not rebuild a
// running installation or report success for output older than its inputs.
export function checkBuild() {
  const root = dirname(import.meta.dirname)
  const built = Math.min(...['lib/index.js', 'lib/client.js'].map(file => {
    const output = statSync(join(root, file), { throwIfNoEntry: false })
    assert(output?.isFile(), `Missing ${file}; run npm run build first`)
    return output.mtimeMs
  }))
  const sources = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
    .filter(file => file.isFile() && /\.tsx?$/.test(file.name))
    .map(file => join(file.parentPath, file.name))
  const config = ['tsdown.config.ts', 'tsconfig.json', 'tsconfig.client.json', 'package.json', 'package-lock.json']
  for (const input of [...sources, ...config.map(name => join(root, name))]) {
    assert(statSync(input).mtimeMs <= built, `Stale lib/; run npm run build first (${input})`)
  }
}
