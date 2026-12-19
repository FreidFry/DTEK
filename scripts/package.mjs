// Упаковка собранного dist/ под браузер: node scripts/package.mjs firefox|chrome
//
// firefox: dist/ как есть → artifacts/dtek-address-extension.zip и .xpi (для AMO).
// chrome:  копия dist/ без Firefox-ключей манифеста → dist-chrome/ (распакованное
//          расширение) и artifacts/dtek-address-extension-chrome.zip (для Chrome Web Store).
import { cpSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zipDirectory } from './zip.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = resolve(root, 'dist')
const artifactsDir = resolve(root, 'artifacts')
const target = process.argv[2]

if (target !== 'firefox' && target !== 'chrome') {
  console.error('Использование: node scripts/package.mjs firefox|chrome')
  process.exit(1)
}
if (!existsSync(resolve(buildDir, 'manifest.json'))) {
  console.error('Сначала выполните сборку: npm run build')
  process.exit(1)
}

mkdirSync(artifactsDir, { recursive: true })

if (target === 'firefox') {
  const zipPath = resolve(artifactsDir, 'dtek-address-extension.zip')
  const xpiPath = resolve(artifactsDir, 'dtek-address-extension.xpi')
  zipDirectory(buildDir, zipPath)
  copyFileSync(zipPath, xpiPath)
  console.log(`Firefox AMO package: ${zipPath}`)
  console.log(`Firefox XPI package: ${xpiPath}`)
} else {
  const chromeDir = resolve(root, 'dist-chrome')
  const zipPath = resolve(artifactsDir, 'dtek-address-extension-chrome.zip')

  rmSync(chromeDir, { recursive: true, force: true })
  // Карты исходников Chrome Web Store не нужны.
  cpSync(buildDir, chromeDir, { recursive: true, filter: (src) => !src.endsWith('.map') })

  const manifestPath = resolve(chromeDir, 'manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  // Chrome не знает этот ключ и показывает на него предупреждение.
  delete manifest.browser_specific_settings
  // Chrome Web Store отклоняет описание длиннее 132 символов.
  const descriptionLength = [...(manifest.description ?? '')].length
  if (descriptionLength > 132) {
    console.error(`description в manifest.json: ${descriptionLength} символов, Chrome допускает 132.`)
    process.exit(1)
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  zipDirectory(chromeDir, zipPath)
  console.log(`Chrome unpacked:  ${chromeDir}`)
  console.log(`Chrome package:   ${zipPath}`)
}
