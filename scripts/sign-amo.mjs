// Отправка на подпись в AMO: собирает пакет, архив исходников и загружает оба
// через web-ext sign. Ключи берутся только из переменных окружения (или .env.local),
// в репозиторий их не класть.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { version } = JSON.parse(readFileSync(resolve(root, 'public/manifest.json'), 'utf8'))

const apiKey = process.env.AMO_JWT_ISSUER ?? process.env.WEB_EXT_API_KEY
const apiSecret = process.env.AMO_JWT_SECRET ?? process.env.WEB_EXT_API_SECRET
const channel = process.env.AMO_CHANNEL ?? 'unlisted'

if (!apiKey || !apiSecret) {
  console.error('Нет ключей AMO. Задайте AMO_JWT_ISSUER и AMO_JWT_SECRET')
  console.error('(https://addons.mozilla.org/developers/addon/api/key/) в окружении или в .env.local.')
  process.exit(1)
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run('npm', ['run', 'package:amo'])

const sourceZip = resolve(root, 'artifacts', `dtek-address-extension-${version}-source.zip`)
if (!existsSync(sourceZip)) throw new Error(`Не найден архив исходников: ${sourceZip}`)

// approval_notes — «Notes to Reviewer», release_notes — заметки к версии (если файл есть).
const readText = (path) => (existsSync(path) ? readFileSync(path, 'utf8').trim() : '')
const approvalNotes = readText(resolve(root, 'amo', 'approval-notes.txt'))
const releaseNotes = readText(resolve(root, 'amo', 'release-notes', `${version}.txt`))
const metadata = { version: {} }
if (approvalNotes) metadata.version.approval_notes = approvalNotes
if (releaseNotes) metadata.version.release_notes = { uk: releaseNotes }

const signedDir = resolve(root, 'artifacts', 'signed')
mkdirSync(signedDir, { recursive: true })
const metadataPath = resolve(signedDir, 'amo-metadata.json')
writeFileSync(metadataPath, JSON.stringify(metadata, null, 2))

run('npx', [
  'web-ext', 'sign',
  '--source-dir', 'dist',
  '--artifacts-dir', signedDir,
  '--channel', channel,
  '--api-key', apiKey,
  '--api-secret', apiSecret,
  '--upload-source-code', sourceZip,
  '--amo-metadata', metadataPath,
  '--approval-timeout', process.env.AMO_APPROVAL_TIMEOUT ?? '900000',
])

console.log(`Подписанный xpi: ${signedDir}`)
