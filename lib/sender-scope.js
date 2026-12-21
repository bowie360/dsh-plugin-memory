/**
 * Per-sender memory store scoping for multi-user environments (e.g. dsh-im).
 *
 * Isolates all sender extraction, path sanitization, shared-layer resolution,
 * sender store scaffolding, and single-store migration logic in one module so
 * upstream changes in core files stay minimal and easy to merge.
 *
 * Pure Node builtins plus local pure modules (`scaffold.js`, `paths.js`).
 *
 * @module dsh-plugin-memory/sender-scope
 */

import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { normalizeNewlines } from './paths.js'
import {
  CATEGORY_DIRS,
  INDEX_TEMPLATE,
  LOG_TEMPLATE,
  MEMORY_TEMPLATE,
  ensureMemoryFile,
  ensureMemoryScaffold,
} from './scaffold.js'

/** Default subdirectory under `memoryDir` holding per-sender stores. */
export const DEFAULT_SENDER_DIR_NAME = 'users'

/** Files kept in the global root store and shared across all senders. */
export const DEFAULT_SHARED_FILES = Object.freeze([
  'SOUL.md',
  'BOOTSTRAP.md',
])

/** Allowed keys inside a `dsh-im` `<dsh_im_source>{...}</dsh_im_source>` JSON block. */
export const DSH_IM_SOURCE_FIELDS = new Set([
  'channel',
  'conversationType',
  'senderId',
  'senderName',
  'conversationTitle',
  'chatId',
  'threadId',
  'botId',
  'sentAt',
])

const TAG_DEFS = Object.freeze([
  { kind: 'source', open: '<dsh_im_source>', close: '</dsh_im_source>' },
  { kind: 'guidance', open: '<dsh_im_source_guidance>', close: '</dsh_im_source_guidance>' },
  { kind: 'reply', open: '<dsh_im_reply_to>', close: '</dsh_im_reply_to>' },
  { kind: 'context', open: '<dsh_im_context>', close: '</dsh_im_context>' },
])

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g
const SAFE_ID_RE = /^[A-Za-z0-9._@-]{1,96}$/
const SAFE_CHANNEL_RE = /^[a-z0-9_-]{1,32}$/
const PRIVATE_ROOT_DIRS = Object.freeze([
  ...new Set(CATEGORY_DIRS.map((dir) => dir.split('/')[0])),
])
const PRIVATE_META_FILES = Object.freeze(['MEMORY.md', 'index.md', 'log.md', '.growth-recap.json'])

function normalizeRawId(value) {
  if (typeof value === 'bigint' || (typeof value === 'number' && Number.isFinite(value))) {
    value = String(value)
  }
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(CONTROL_CHARS, '').trim()
  return cleaned.length > 0 ? cleaned : undefined
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseSourceBlockJson(body) {
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const keys = Object.keys(parsed)
  if (keys.length === 0) return null
  if (!keys.every((key) => DSH_IM_SOURCE_FIELDS.has(key))) return null
  return parsed
}

/**
 * Parse consecutive leading `dsh-im` injected context blocks starting at index 0.
 *
 * Only leading blocks are recognized so user prose containing a fake
 * `<dsh_im_source>` block mid-message can never spoof a sender identity.
 *
 * @param {string} text
 * @returns {{ blocks: Array<{ kind: string, raw: string, data?: object }>, rest: string } | null}
 */
export function parseLeadingInjectedBlocks(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const blocks = []
  let cursor = 0

  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1
    let matched = null
    for (const def of TAG_DEFS) {
      if (!text.startsWith(def.open, cursor)) continue
      const end = text.indexOf(def.close, cursor + def.open.length)
      if (end === -1) {
        matched = null
        break
      }
      const body = text.slice(cursor + def.open.length, end)
      if (def.kind === 'source') {
        const data = parseSourceBlockJson(body)
        if (data === null) {
          matched = null
          break
        }
        matched = {
          kind: def.kind,
          raw: text.slice(cursor, end + def.close.length),
          data,
          end: end + def.close.length,
        }
        break
      }
      if (def.kind === 'guidance') {
        const prev = text[end - 1]
        if (end <= cursor + def.open.length || (prev !== '\n' && prev !== '\r')) {
          matched = null
          break
        }
      }
      matched = {
        kind: def.kind,
        raw: text.slice(cursor, end + def.close.length),
        end: end + def.close.length,
      }
      break
    }
    if (matched === null) break
    blocks.push({ kind: matched.kind, raw: matched.raw, ...(matched.data ? { data: matched.data } : {}) })
    cursor = matched.end
  }

  if (blocks.length === 0) return null
  while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1
  return { blocks, rest: text.slice(cursor) }
}

/**
 * Strip valid leading `dsh-im` injected context blocks from a user message text.
 *
 * Returns the original text untouched when no valid leading block is present.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripInjectedContextBlocks(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const parsed = parseLeadingInjectedBlocks(text)
  return parsed === null ? text : parsed.rest
}

function normalizeChannel(value) {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(CONTROL_CHARS, '').trim().toLowerCase()
  return SAFE_CHANNEL_RE.test(cleaned) ? cleaned : undefined
}

function mergeContextFromBlocks(out, blocks) {
  for (const block of blocks) {
    if (block.kind !== 'source' || !block.data) continue
    if (out.senderId === undefined) out.senderId = normalizeRawId(block.data.senderId)
    if (out.channel === undefined) out.channel = normalizeChannel(block.data.channel)
    if (out.conversationType === undefined) {
      const conv = normalizeRawId(block.data.conversationType)?.toLowerCase()
      if (conv === 'group' || conv === 'direct') out.conversationType = conv
    }
    if (out.chatId === undefined) out.chatId = normalizeRawId(block.data.chatId)
  }
}

/**
 * Extract structured sender/channel/conversation context from a DSH inbox message.
 *
 * Priority:
 * 1. Direct structured fields (`source.*`, top-level `senderId`, `sender.id`, `metadata.*`)
 * 2. Leading `<dsh_im_source>` block in `message.content` (string or content-part array)
 *
 * @param {unknown} message
 * @returns {{ senderId?: string, channel?: string, conversationType?: string, chatId?: string }}
 */
export function extractMessageContext(message) {
  const out = {}
  if (message === null || typeof message !== 'object') return out

  const directSender = [
    message.source?.senderId,
    message.senderId,
    message.sender?.id,
    message.metadata?.senderId,
  ]
  for (const candidate of directSender) {
    const normalized = normalizeRawId(candidate)
    if (normalized !== undefined) {
      out.senderId = normalized
      break
    }
  }

  for (const candidate of [message.source?.channel, message.metadata?.channel]) {
    const normalized = normalizeChannel(candidate)
    if (normalized !== undefined) {
      out.channel = normalized
      break
    }
  }

  for (const candidate of [message.source?.conversationType, message.metadata?.conversationType]) {
    const normalized = normalizeRawId(candidate)?.toLowerCase()
    if (normalized === 'group' || normalized === 'direct') {
      out.conversationType = normalized
      break
    }
  }

  for (const candidate of [message.source?.chatId, message.metadata?.chatId]) {
    const normalized = normalizeRawId(candidate)
    if (normalized !== undefined) {
      out.chatId = normalized
      break
    }
  }

  const content = message.content
  if (typeof content === 'string') {
    const parsed = parseLeadingInjectedBlocks(content)
    if (parsed !== null) mergeContextFromBlocks(out, parsed.blocks)
    return out
  }

  if (Array.isArray(content)) {
    for (const part of content) {
      const partText = typeof part === 'string'
        ? part
        : (part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string'
          ? part.text
          : undefined)
      if (partText === undefined) break
      const parsed = parseLeadingInjectedBlocks(partText)
      if (parsed === null) break
      mergeContextFromBlocks(out, parsed.blocks)
      if (parsed.rest.length > 0) break
    }
  }

  return out
}

/**
 * Extract `senderId` from a DSH inbox message.
 *
 * @param {unknown} message
 * @returns {string | undefined}
 */
export function extractSenderId(message) {
  return extractMessageContext(message).senderId
}

/**
 * Validate `senderDirName` as a single safe directory segment.
 *
 * Falls back to `DEFAULT_SENDER_DIR_NAME` (`'users'`) if invalid.
 *
 * @param {unknown} name
 * @returns {string}
 */
export function sanitizeSenderDirName(name) {
  if (typeof name !== 'string') return DEFAULT_SENDER_DIR_NAME
  const cleaned = name.replace(CONTROL_CHARS, '').trim()
  if (
    cleaned.length === 0
    || cleaned === '.'
    || cleaned === '..'
    || cleaned.includes('/')
    || cleaned.includes('\\')
    || cleaned.includes('\0')
    || cleaned.includes('..')
  ) {
    return DEFAULT_SENDER_DIR_NAME
  }
  return cleaned
}

/**
 * Convert a raw `senderId` into a filesystem-safe directory segment.
 *
 * Rejects path traversal / separator attempts (returns `undefined` so callers
 * safely fall back to the global store). Safe IDs matching `[A-Za-z0-9._@-]`
 * up to 96 chars are kept verbatim; IDs with other characters (e.g. Matrix
 * `@alice:example.org` or spaces) are sanitized and suffixed with a short
 * SHA-256 hash to prevent collisions.
 *
 * @param {unknown} raw
 * @returns {string | undefined}
 */
export function sanitizeSenderId(raw) {
  const cleaned = normalizeRawId(raw)
  if (cleaned === undefined) return undefined
  if (
    cleaned === '.'
    || cleaned === '..'
    || cleaned.includes('/')
    || cleaned.includes('\\')
    || cleaned.includes('\0')
    || cleaned.includes('..')
  ) {
    return undefined
  }
  if (SAFE_ID_RE.test(cleaned)) return cleaned
  const base = cleaned
    .replace(/[^A-Za-z0-9._@-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'sender'
  const hash = createHash('sha256').update(cleaned).digest('hex').slice(0, 8)
  return `${base}-${hash}`
}

/**
 * Resolve the path to a boot file, redirecting shared files to `sharedDir`.
 *
 * @param {string} memoryDir active (sender or global) memory store directory
 * @param {string} fileName file name requested in `bootFiles`
 * @param {{ sharedDir?: string, sharedFiles?: string[] }} [options]
 * @returns {string}
 */
export function resolveBootFilePath(memoryDir, fileName, options = {}) {
  const sharedDir = options.sharedDir
  const sharedFiles = Array.isArray(options.sharedFiles) ? options.sharedFiles : []
  if (sharedDir && sharedDir !== memoryDir && sharedFiles.includes(fileName)) {
    const sharedPath = join(sharedDir, fileName)
    if (existsSync(sharedPath) || !existsSync(join(memoryDir, fileName))) {
      return sharedPath
    }
  }
  return join(memoryDir, fileName)
}

/**
 * Rewrite root-level links to shared files in `index.md` content so they point
 * to the shared root directory using POSIX relative paths (e.g. `../../SOUL.md`).
 *
 * @param {string} content
 * @param {string} sharedDir
 * @param {string} targetDir
 * @param {string[]} sharedFiles
 * @returns {string}
 */
export function rewriteSharedLinksInIndex(content, sharedDir, targetDir, sharedFiles = DEFAULT_SHARED_FILES) {
  if (typeof content !== 'string' || !sharedDir || sharedDir === targetDir) return content
  let result = content
  for (const fileName of sharedFiles) {
    const relLink = relative(targetDir, join(sharedDir, fileName)).split(sep).join('/')
    const pattern = new RegExp(`(\\]\\()(?:\\.\\/)?${escapeRegExp(fileName)}(\\))`, 'g')
    result = result.replace(pattern, `$1${relLink}$2`)
  }
  return result
}

/**
 * Create a per-sender store scaffold without duplicating shared files.
 *
 * Creates category directories, `log.md`, and `index.md` (with shared-file
 * links rewritten relative to `sharedDir`). Idempotent.
 *
 * @param {string} senderDir absolute path to the sender's private store
 * @param {{ sharedDir?: string, sharedFiles?: string[] }} [options]
 * @returns {string[]} created paths
 */
export function ensureSenderScaffold(senderDir, options = {}) {
  const sharedDir = options.sharedDir ? resolve(options.sharedDir) : undefined
  const sharedFiles = Array.isArray(options.sharedFiles)
    ? options.sharedFiles.filter((f) => typeof f === 'string' && f.trim().length > 0)
    : [...DEFAULT_SHARED_FILES]
  const created = []

  mkdirSync(senderDir, { recursive: true })
  for (const dir of CATEGORY_DIRS) {
    const target = join(senderDir, dir)
    if (!existsSync(target)) {
      mkdirSync(target, { recursive: true })
      created.push(target)
    }
  }

  const indexTemplate = sharedDir
    ? rewriteSharedLinksInIndex(INDEX_TEMPLATE, sharedDir, resolve(senderDir), sharedFiles)
    : INDEX_TEMPLATE

  const files = {
    ...(sharedFiles.includes('MEMORY.md') ? {} : { 'MEMORY.md': MEMORY_TEMPLATE }),
    'index.md': indexTemplate,
    'log.md': LOG_TEMPLATE,
  }
  for (const [fileName, template] of Object.entries(files)) {
    const target = join(senderDir, fileName)
    if (ensureMemoryFile(target, template)) created.push(target)
  }

  return created
}

function normalizeSharedFiles(sharedFiles) {
  if (!Array.isArray(sharedFiles)) return [...DEFAULT_SHARED_FILES]
  const filtered = sharedFiles.filter((f) => typeof f === 'string' && f.trim().length > 0)
  return filtered.length > 0 ? filtered : [...DEFAULT_SHARED_FILES]
}

/**
 * Resolve the effective memory store scope for a given `senderId`.
 *
 * - When `enabled` is false: returns the global store untouched (`excludeDirs: []`, `skipped: false`).
 * - When `conversationType === 'group'`: honors `groupMode` (`'skip'` default, `'global'`, `'sender'`).
 * - When `rawSenderId` is missing/empty/invalid (or unknown with `autoCreate: false`):
 *   honors `unknownMode` (`'global'` default, `'skip'`).
 * - Supports optional `namespaceByChannel` (`<channel>_<senderId>`) and `channel:senderId` aliases.
 *
 * @param {string} globalMemoryDir
 * @param {string | undefined} rawSenderId
 * @param {{
 *   enabled?: boolean,
 *   senderDirName?: string,
 *   sharedFiles?: string[],
 *   autoCreate?: boolean,
 *   scaffold?: boolean,
 *   aliases?: Record<string, string>,
 *   channel?: string,
 *   conversationType?: string,
 *   groupMode?: 'skip' | 'global' | 'sender',
 *   unknownMode?: 'global' | 'skip',
 *   namespaceByChannel?: boolean,
 * }} [options]
 */
export function resolveSenderStore(globalMemoryDir, rawSenderId, options = {}) {
  const globalDir = resolve(globalMemoryDir)
  const dirName = sanitizeSenderDirName(options.senderDirName)
  const sharedFiles = normalizeSharedFiles(options.sharedFiles)
  const groupMode = options.groupMode === 'global' || options.groupMode === 'sender' ? options.groupMode : 'skip'
  const unknownMode = options.unknownMode === 'skip' ? 'skip' : 'global'
  const channel = normalizeChannel(options.channel)
  const conversationType = typeof options.conversationType === 'string'
    ? options.conversationType.trim().toLowerCase()
    : undefined

  if (!options.enabled) {
    return {
      memoryDir: globalDir,
      sharedDir: globalDir,
      sharedFiles: [],
      scoped: false,
      skipped: false,
      excludeDirs: [],
    }
  }

  if (conversationType === 'group') {
    if (groupMode === 'skip') {
      return {
        memoryDir: globalDir,
        sharedDir: globalDir,
        sharedFiles: [],
        scoped: false,
        skipped: true,
        reason: 'group-chat',
        excludeDirs: [dirName],
      }
    }
    if (groupMode === 'global') {
      return {
        memoryDir: globalDir,
        sharedDir: globalDir,
        sharedFiles: [],
        scoped: false,
        skipped: false,
        reason: 'group-global',
        excludeDirs: [dirName],
      }
    }
  }

  const unknownFallback = (extra = {}) => (unknownMode === 'skip'
    ? {
        memoryDir: globalDir,
        sharedDir: globalDir,
        sharedFiles: [],
        scoped: false,
        skipped: true,
        reason: 'unknown-sender',
        excludeDirs: [dirName],
        ...extra,
      }
    : {
        memoryDir: globalDir,
        sharedDir: globalDir,
        sharedFiles: [],
        scoped: false,
        skipped: false,
        excludeDirs: [dirName],
        ...extra,
      })

  const normalizedRaw = normalizeRawId(rawSenderId)
  if (normalizedRaw === undefined) return unknownFallback()

  const aliases = options.aliases && typeof options.aliases === 'object' ? options.aliases : {}
  const channelAlias = channel && typeof aliases[`${channel}:${normalizedRaw}`] === 'string'
    ? aliases[`${channel}:${normalizedRaw}`].trim()
    : ''
  const plainAlias = typeof aliases[normalizedRaw] === 'string' ? aliases[normalizedRaw].trim() : ''
  const aliasValue = channelAlias.length > 0 ? channelAlias : plainAlias
  const targetRaw = aliasValue.length > 0
    ? aliasValue
    : (options.namespaceByChannel === true && channel ? `${channel}_${normalizedRaw}` : normalizedRaw)
  const safeId = sanitizeSenderId(targetRaw)
  if (safeId === undefined) return unknownFallback()

  const usersRoot = resolve(globalDir, dirName)
  const senderDir = resolve(usersRoot, safeId)
  if (!senderDir.startsWith(usersRoot + sep)) return unknownFallback()

  if (!existsSync(senderDir)) {
    if (options.autoCreate === false) return unknownFallback({ rawSenderId: normalizedRaw })
    if (options.scaffold !== false) {
      ensureMemoryScaffold(globalDir)
      ensureSenderScaffold(senderDir, { sharedDir: globalDir, sharedFiles })
    }
  }

  return {
    memoryDir: senderDir,
    sharedDir: globalDir,
    sharedFiles,
    scoped: true,
    skipped: false,
    senderId: safeId,
    rawSenderId: normalizedRaw,
    ...(channel ? { channel } : {}),
    excludeDirs: [],
  }
}

/**
 * List existing per-sender stores under `<globalMemoryDir>/<senderDirName>/`.
 *
 * @param {string} globalMemoryDir
 * @param {{ senderDirName?: string }} [options]
 * @returns {{ senderId: string, path: string }[]}
 */
export function listSenderStores(globalMemoryDir, options = {}) {
  const dirName = sanitizeSenderDirName(options.senderDirName)
  const usersRoot = join(resolve(globalMemoryDir), dirName)
  if (!existsSync(usersRoot)) return []
  let entries
  try {
    entries = readdirSync(usersRoot, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({
      senderId: entry.name,
      path: join(usersRoot, entry.name),
    }))
}

/**
 * Migrate an existing single-store layout into a specific sender's directory.
 *
 * Shared files (`SOUL.md`, `MEMORY.md`, `BOOTSTRAP.md` by default) remain in
 * `globalMemoryDir` and are never duplicated. Private category directories,
 * `index.md` (with shared links rewritten to relative paths), `log.md`, and
 * `.growth-recap.json` are copied or moved into `<globalMemoryDir>/<dirName>/<safeId>/`.
 *
 * @param {string} globalMemoryDir
 * @param {string} targetSenderId
 * @param {{
 *   mode?: 'copy' | 'move',
 *   senderDirName?: string,
 *   sharedFiles?: string[],
 *   dryRun?: boolean,
 *   force?: boolean,
 * }} [options]
 */
export function migrateSingleStoreToSender(globalMemoryDir, targetSenderId, options = {}) {
  const globalDir = resolve(globalMemoryDir)
  const mode = options.mode ?? 'copy'
  if (mode !== 'copy' && mode !== 'move') {
    throw new Error(`Invalid migration mode "${mode}" (expected "copy" or "move")`)
  }
  const safeId = sanitizeSenderId(targetSenderId)
  if (safeId === undefined) {
    throw new Error(`Invalid target senderId: ${JSON.stringify(targetSenderId)}`)
  }
  const dirName = sanitizeSenderDirName(options.senderDirName)
  const sharedFiles = normalizeSharedFiles(options.sharedFiles)
  const sharedSet = new Set(sharedFiles)
  const usersRoot = resolve(globalDir, dirName)
  const targetDir = resolve(usersRoot, safeId)
  if (!targetDir.startsWith(usersRoot + sep)) {
    throw new Error(`Resolved target path escapes sender root: ${targetDir}`)
  }
  const dryRun = options.dryRun === true
  const force = options.force === true

  if (!dryRun && existsSync(targetDir) && !force) {
    throw new Error(`Target sender store already exists: ${targetDir} (pass --force to overwrite)`)
  }

  const entries = []
  for (const dir of PRIVATE_ROOT_DIRS) {
    if (dir === dirName) continue
    if (existsSync(join(globalDir, dir))) entries.push(dir)
  }
  for (const fileName of PRIVATE_META_FILES) {
    if (sharedSet.has(fileName)) continue
    if (existsSync(join(globalDir, fileName))) entries.push(fileName)
  }
  const sharedKept = sharedFiles.filter((fileName) => existsSync(join(globalDir, fileName)))

  if (dryRun) {
    return {
      senderId: safeId,
      targetDir,
      mode,
      dryRun: true,
      entries,
      sharedKept,
    }
  }

  if (force && existsSync(targetDir)) {
    rmSync(targetDir, { recursive: true, force: true })
  }
  ensureSenderScaffold(targetDir, { sharedDir: globalDir, sharedFiles })

  const migrated = []
  for (const entry of entries) {
    const src = join(globalDir, entry)
    const dst = join(targetDir, entry)
    if (entry === 'index.md') {
      const raw = normalizeNewlines(readFileSync(src, 'utf8'))
      const rewritten = rewriteSharedLinksInIndex(raw, globalDir, targetDir, sharedFiles)
      writeFileSync(dst, rewritten, 'utf8')
    } else {
      rmSync(dst, { recursive: true, force: true })
      cpSync(src, dst, { recursive: true })
    }
    migrated.push(entry)
  }

  if (mode === 'move') {
    for (const entry of migrated) {
      rmSync(join(globalDir, entry), { recursive: true, force: true })
    }
    ensureMemoryScaffold(globalDir)
  }

  return {
    senderId: safeId,
    targetDir,
    mode,
    dryRun: false,
    migrated,
    sharedKept,
  }
}
