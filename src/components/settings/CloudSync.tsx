import { useState } from 'react'
import { IconUploadOutline14 } from '../base/icons.js'
import { Button } from '../base/Button.js'
import { useTranslate } from '../../i18n/index.js'
import {
  isConfigReady,
  normalizeConfigUrl,
  normalizeSyncCode,
  syncNow,
  type SyncConfig,
  type SyncResult,
} from '../../services/chat/sync.js'
import styles from './Settings.module.css'

const CODE_KEY = 'chat-sync-code'
const URL_KEY = 'chat-sync-url'
const KEY_KEY = 'chat-sync-key'

const readStored = (key: string): string => {
  try {
    return localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

const writeStored = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value)
  } catch {
    // 存储不可用时忽略，仅在本次会话内有效
  }
}

const fieldStyle = {
  boxSizing: 'border-box' as const,
  width: '100%',
  marginTop: 8,
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid var(--dsw-alias-border-l2-darkmode-thin)',
  background: 'var(--dsw-alias-bg-input)',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 14,
}

/** 云同步设置单元：Supabase 配置 + 同步码输入 + 立即同步按钮 + 结果提示。 */
export const CloudSync = ({ disabled }: { disabled: boolean }) => {
  const t = useTranslate()
  const [code, setCode] = useState(() => readStored(CODE_KEY))
  const [url, setUrl] = useState(() => readStored(URL_KEY))
  const [anonKey, setAnonKey] = useState(() => readStored(KEY_KEY))
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null)

  const onSync = async () => {
    const normalized = normalizeSyncCode(code)
    const config: SyncConfig = { url: normalizeConfigUrl(url), anonKey: anonKey.trim() }
    if (!isConfigReady(config)) {
      setMessage({ text: t('cloudSyncConfigRequired'), error: true })
      return
    }
    if (!normalized) {
      setMessage({ text: t('cloudSyncCodeRequired'), error: true })
      return
    }
    setBusy(true)
    setMessage(null)
    try {
      const result: SyncResult = await syncNow(config, code)
      writeStored(CODE_KEY, normalized)
      writeStored(URL_KEY, config.url)
      writeStored(KEY_KEY, config.anonKey)
      setCode(normalized)
      setUrl(config.url)
      setAnonKey(config.anonKey)
      setMessage({
        text: t('cloudSyncSuccess', {
          local: String(result.localCount),
          remote: String(result.remoteCount),
          merged: String(result.mergedCount),
        }),
        error: false,
      })
    } catch (error) {
      setMessage({
        text: t('cloudSyncFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        error: true,
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.cell} style={{ display: 'block', paddingTop: 16, paddingBottom: 16 }}>
      <div
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
      >
        <div className={styles.label}>{t('cloudSyncTitle')}</div>
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={disabled || busy}
          onClick={() => void onSync()}
        >
          <IconUploadOutline14 />
          {t(busy ? 'cloudSyncing' : 'cloudSyncButton')}
        </Button>
      </div>
      <div
        style={{
          color: 'var(--dsw-alias-text-secondary)',
          fontSize: 12,
          lineHeight: '18px',
          marginTop: 6,
        }}
      >
        {t('cloudSyncDescription')}
      </div>
      <input
        type="text"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder={t('cloudSyncUrlPlaceholder')}
        style={fieldStyle}
      />
      <input
        type="text"
        value={anonKey}
        onChange={(e) => setAnonKey(e.target.value)}
        placeholder={t('cloudSyncKeyPlaceholder')}
        style={fieldStyle}
      />
      <input
        type="text"
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder={t('cloudSyncCodePlaceholder')}
        style={fieldStyle}
      />
      {message ? (
        <div
          style={{
            color: message.error ? 'var(--dsw-alias-text-error)' : 'var(--dsw-alias-text-success)',
            fontSize: 12,
            lineHeight: '18px',
            marginTop: 8,
          }}
        >
          {message.text}
        </div>
      ) : null}
    </div>
  )
}
