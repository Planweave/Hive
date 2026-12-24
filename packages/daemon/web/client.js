import { mountDesktop } from './desktop.js'

export function client(post, source, capabilities = []) {
  return {
    source,
    capabilities,
    info: () => post('info'),
    getSettings: () => post('getSettings'),
    updateSettings: (meta) => post('updateSettings', { meta }),
    previewCorrection: (planId, meta) => post('previewCorrection', { planId, meta }),
    correctBranch: (planId, meta) => post('correctBranch', { planId, meta }),
    resumeComparison: (planId, meta) => post('resumeComparison', { planId, meta }),
    list: () => post('list'),
    drafts: () => post('drafts'),
    plan: (text, meta) => post('plan', { text, meta }),
    revise: (text, meta) => post('revise', { text, meta }),
    retryValidation: (planId, meta) => post('retryValidation', { planId, meta }),
    confirm: (draft, meta) => post('confirm', { draft, meta }),
    propose: (planId, request, meta) => post('propose', { planId, request, meta }),
    done: (planId, request, meta) => post('done', { planId, request, meta }),
    decide: (planId, request, meta) => post('decide', { planId, request, meta }),
    correctDecision: (planId, request, meta) => post('correctDecision', { planId, request, meta }),
  }
}
async function start(host) {
  const key = 'hive-simulation'
  if (location.hash) {
    const token = location.hash.slice(1)
    history.replaceState(null, '', '/')
    sessionStorage.setItem(key, token)
  }
  const post = async (path, body = {}) => {
    const encoded = JSON.stringify(body)
    if (new TextEncoder().encode(encoded).length > 256 * 1024) {
      const error = new Error('请求超过 256 KiB，请精简文字或减少附件后重试')
      error.code = 'REQUEST_TOO_LARGE'
      throw error
    }
    const response = await fetch('/api/' + path, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + sessionStorage.getItem(key),
        'Content-Type': 'application/json',
      },
      body: encoded,
    })
    if (response.status === 403) throw Error('请使用本机服务启动时提供的完整链接')
    const value = await response.json()
    if (!response.ok) {
      const err = Error(value.error)
      if (value.code) err.code = value.code
      if (value.withdrawal) err.withdrawal = value.withdrawal
      throw err
    }
    return value
  }
  const { source, capabilities } = await post('info')
  window.hiveService = client(post, source, capabilities)
  window.__hiveDesktop = mountDesktop(host, window.hiveService)
}
if (typeof document !== 'undefined') {
  const host = document.querySelector('#hive')
  start(host).catch((e) => {
    host.textContent = '本机服务未连接 · ' + e.message
  })
}
