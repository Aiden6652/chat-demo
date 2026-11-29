/**
 * 会话云同步：以「同步码」为键，把会话快照 ZIP 存到云端，多设备间双向合并。
 *
 * 同步流程（syncNow）：
 *   1. 导出本地全部会话为 ZIP（复用 exportHistory）
 *   2. 下载云端 ZIP（不存在则视为空）
 *   3. 在 ZIP 层按会话 / 消息树合并两份快照
 *   4. 生成合并后的 ZIP，覆盖式导入本地（复用 importHistory）
 *   5. 把合并后的 ZIP 上传回云端
 *
 * 合并策略：会话按 id 关联；同一会话的消息按 id 取并集，同 id 取更完整/更新的版本；
 * 会话元数据取 updated_at 较新者；图片附件按条目路径取并集。冲突不发生数据丢失。
 */
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate'
import { exportHistory, importHistory } from './backup.js'
import {
  EXPORT_FORMAT_VERSION,
  type ChatMessage,
  type Manifest,
  type SessionFile,
  type SessionIndexEntry,
} from './history/format.js'
import { INDEX_PATH, MANIFEST_PATH } from './history/paths.js'

/** 同步服务地址与访问凭据，与会话一起发布的后端。 */
const SYNC_ORIGIN = 'https://a27c8d2795d3fa1a1.app.workbuddy.host'
const SYNC_SHARECODE = 'C6JHLTA2IQ'
const syncUrl = (code: string, suffix = '') =>
  `${SYNC_ORIGIN}/api/sync/${encodeURIComponent(code)}${suffix}?sharecode=${SYNC_SHARECODE}`

export type SyncResult = {
  localCount: number
  remoteCount: number
  mergedCount: number
  uploaded: boolean
}

export const normalizeSyncCode = (raw: string): string =>
  (raw || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 64) || 'default'

const json = (value: unknown) => strToU8(JSON.stringify(value))

type ParsedArchive = {
  sessions: Map<string, SessionFile>
  images: Map<string, Uint8Array>
  manifest: Manifest
}

/** 解析一份归档 ZIP 为会话表 + 图片表；空归档返回 null。 */
const parseArchive = (bytes: Uint8Array): ParsedArchive | null => {
  if (
    bytes.length < 4 ||
    bytes[0] !== 0x50 ||
    bytes[1] !== 0x4b ||
    bytes[2] !== 0x03 ||
    bytes[3] !== 0x04
  ) {
    return null
  }
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes)
  } catch {
    return null
  }
  let manifest: Manifest = { export_format_version: EXPORT_FORMAT_VERSION }
  try {
    const m = JSON.parse(strFromU8(files[MANIFEST_PATH]))
    if (m && m.export_format_version === EXPORT_FORMAT_VERSION) {
      manifest = m
    }
  } catch {
    // 用默认版本
  }
  const sessions = new Map<string, SessionFile>()
  const images = new Map<string, Uint8Array>()
  for (const [path, data] of Object.entries(files)) {
    if (path === MANIFEST_PATH || path === INDEX_PATH || path === 'user.json') {
      continue
    }
    const match = /^chat_sessions\/([^/]+)\.json$/.exec(path)
    if (match) {
      try {
        const session = JSON.parse(strFromU8(data)) as SessionFile
        if (session && typeof session.id === 'string' && Array.isArray(session.messages)) {
          sessions.set(session.id, session)
        }
      } catch {
        // 跳过无法解析的会话
      }
      continue
    }
    if (path.startsWith('chat_sessions/') && path.includes('_files/')) {
      images.set(path.normalize('NFC'), data)
    }
  }
  return { sessions, images, manifest }
}

/** 消息「信息量」评分：状态更完整、正文更长视为更优，用于同 id 冲突取舍。 */
const messageScore = (m: ChatMessage): number => {
  let size = 0
  for (const f of m.fragments) {
    const content = (f as { content?: unknown }).content
    if (typeof content === 'string') {
      size += content.length
    }
  }
  const statusBonus = m.status === 'FINISHED' ? 1000 : 0
  return size + statusBonus
}

/** 合并同一会话的消息树：按 id 取并集，同 id 选信息量更大者。 */
const mergeMessages = (a: ChatMessage[], b: ChatMessage[]): ChatMessage[] => {
  const byId = new Map<number, ChatMessage>()
  for (const m of a) {
    byId.set(m.id, m)
  }
  for (const m of b) {
    const prev = byId.get(m.id)
    if (!prev || messageScore(m) > messageScore(prev)) {
      byId.set(m.id, m)
    }
  }
  return [...byId.values()].sort((x, y) => x.id - y.id)
}

/** 合并两个会话；元数据取 updated_at 较新的一份，消息树取并集。 */
const mergeSession = (a: SessionFile, b: SessionFile): SessionFile => {
  const base = a.updated_at >= b.updated_at ? a : b
  const other = base === a ? b : a
  return {
    ...base,
    messages: mergeMessages(base.messages, other.messages),
    pinned: base.pinned || other.pinned,
    current_message_id: Math.max(base.current_message_id, other.current_message_id),
    updated_at: base.updated_at >= other.updated_at ? base.updated_at : other.updated_at,
    inserted_at: base.inserted_at <= other.inserted_at ? base.inserted_at : other.inserted_at,
  }
}

/** 由合并后的会话表 + 图片表生成合法归档 ZIP（顺序符合导入器要求）。 */
const buildArchive = (parsed: ParsedArchive): Uint8Array => {
  const entries: Record<string, Uint8Array> = {}
  entries[MANIFEST_PATH] = json(parsed.manifest)
  const index: SessionIndexEntry[] = []
  for (const session of parsed.sessions.values()) {
    entries[`chat_sessions/${session.id}.json`] = json(session)
    index.push({
      id: session.id,
      title: session.title,
      pinned: session.pinned,
      message_count: session.messages.length,
      inserted_at: session.inserted_at,
      updated_at: session.updated_at,
    })
  }
  entries[INDEX_PATH] = json(index)
  for (const [path, data] of parsed.images) {
    entries[path] = data
  }
  return zipSync(entries, { level: 0 })
}

const blobBytes = async (blob: Blob): Promise<Uint8Array> =>
  new Uint8Array(await blob.arrayBuffer())

/** 下载云端快照；不存在返回 null。 */
const fetchRemote = async (code: string): Promise<Uint8Array | null> => {
  let res: Response
  try {
    res = await fetch(syncUrl(code), { cache: 'no-store' })
  } catch {
    throw new Error('network')
  }
  if (res.status === 404) {
    return null
  }
  if (!res.ok) {
    throw new Error(`http ${res.status}`)
  }
  return new Uint8Array(await res.arrayBuffer())
}

/** 上传快照（覆盖）。 */
const pushRemote = async (code: string, bytes: Uint8Array, device: string): Promise<void> => {
  const res = await fetch(syncUrl(code), {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip', 'X-Sync-Device': device },
    body: bytes as BodyInit,
  })
  if (!res.ok) {
    throw new Error(`http ${res.status}`)
  }
}

/**
 * 立即同步：本地 → 合并云端 → 覆盖导入本地 → 上传云端。
 * 返回各部分会话数量，供界面提示。
 */
export const syncNow = async (rawCode: string, device: string): Promise<SyncResult> => {
  const code = normalizeSyncCode(rawCode)
  // 1. 本地快照
  const local = await exportHistory()
  const localBytes = await blobBytes(local.blob)
  const localParsed = parseArchive(localBytes)
  if (!localParsed) {
    throw new Error('local-archive')
  }

  // 2. 云端快照
  const remoteBytes = await fetchRemote(code)
  const remoteParsed = remoteBytes ? parseArchive(remoteBytes) : null

  // 3. 合并
  const merged: ParsedArchive = {
    manifest: localParsed.manifest,
    sessions: new Map(localParsed.sessions),
    images: new Map(localParsed.images),
  }
  if (remoteParsed) {
    for (const [id, session] of remoteParsed.sessions) {
      const prev = merged.sessions.get(id)
      merged.sessions.set(id, prev ? mergeSession(prev, session) : session)
    }
    for (const [path, data] of remoteParsed.images) {
      if (!merged.images.has(path)) {
        merged.images.set(path, data)
      }
    }
  }

  // 4. 生成合并 ZIP 并覆盖导入本地
  const mergedBytes = buildArchive(merged)
  const mergedFile = new File([mergedBytes as BlobPart], 'deepseek_data-sync.zip', {
    type: 'application/zip',
  })
  await importHistory(mergedFile)

  // 5. 上传云端
  await pushRemote(code, mergedBytes, device)

  return {
    localCount: localParsed.sessions.size,
    remoteCount: remoteParsed ? remoteParsed.sessions.size : 0,
    mergedCount: merged.sessions.size,
    uploaded: true,
  }
}

/** 查询云端快照是否存在及时间。 */
export const syncInfo = async (
  rawCode: string
): Promise<{ exists: boolean; updated?: string; device?: string }> => {
  const code = normalizeSyncCode(rawCode)
  const res = await fetch(syncUrl(code, '/info'), { cache: 'no-store' })
  if (!res.ok) {
    return { exists: false }
  }
  const data = await res.json()
  return { exists: !!data.exists, updated: data.updated, device: data.device }
}
