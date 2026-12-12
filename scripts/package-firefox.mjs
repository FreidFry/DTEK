import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const buildDirectory = resolve(projectRoot, 'dist')
const manifestPath = resolve(buildDirectory, 'manifest.json')
const artifactsDirectory = resolve(projectRoot, 'artifacts')
const archivePath = resolve(artifactsDirectory, 'dtek-address-extension.zip')
const xpiPath = resolve(artifactsDirectory, 'dtek-address-extension.xpi')

if (!existsSync(manifestPath)) {
  throw new Error('Сначала выполните сборку: npm run build')
}

mkdirSync(artifactsDirectory, { recursive: true })

const result = spawnSync('zip', ['-r', '-FS', archivePath, '.'], {
  cwd: buildDirectory,
  stdio: 'inherit',
})

if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)

copyFileSync(archivePath, xpiPath)

console.log(`Firefox AMO package: ${archivePath}`)
console.log(`Firefox XPI package: ${xpiPath}`)
