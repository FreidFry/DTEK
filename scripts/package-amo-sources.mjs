// Архив исходников для ревьюеров AMO: только закоммиченные файлы (git archive),
// без node_modules, dist, artifacts и локальных секретов.
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { version } = JSON.parse(readFileSync(resolve(root, 'public/manifest.json'), 'utf8'))
const outputDir = resolve(root, 'artifacts')
const zipPath = resolve(outputDir, `dtek-address-extension-${version}-source.zip`)

function git(args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    console.error(result.stderr)
    process.exit(result.status ?? 1)
  }
  return result.stdout
}

// Ревьюер собирает из архива, поэтому он должен совпадать с тем, из чего собран dist/.
const dirty = git(['status', '--porcelain', '--untracked-files=no']).trim()
if (dirty && !process.argv.includes('--allow-dirty')) {
  console.error('Есть незакоммиченные изменения: архив исходников не совпадёт со сборкой.')
  console.error('Закоммитьте их или запустите с --allow-dirty.')
  console.error(dirty)
  process.exit(1)
}

mkdirSync(outputDir, { recursive: true })
rmSync(zipPath, { force: true })
git(['archive', '--format=zip', '--prefix=dtek-address-extension/', '-o', zipPath, 'HEAD'])

console.log(`AMO source archive: ${zipPath}`)
