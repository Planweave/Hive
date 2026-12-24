import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { ProgressError } from '../core/src/progress/index.js'
import { RuleError } from '../core/src/types.js'
import { Service } from './service.js'
import { check } from './store.js'

const files: Record<string, true> = {
  '/index.html': true,
  '/client.js': true,
  '/desktop.js': true,
  '/desktop.css': true,
  '/projection.js': true,
  '/timeline/timeline.js': true,
  '/timeline/timeline.css': true,
}

const requestLimit = 256 * 1024
const tooLarge = 'REQUEST_TOO_LARGE'
async function parse(req: IncomingMessage) {
  if (Number(req.headers['content-length']) > requestLimit) {
    req.resume()
    throw Error(tooLarge)
  }
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += chunk.length
    if (size <= requestLimit) chunks.push(chunk)
  }
  check(size <= requestLimit, tooLarge)
  return JSON.parse(Buffer.concat(chunks).toString())
}

export async function listen(service: Service, shutdown?: () => void) {
  const token = randomBytes(32).toString('hex')
  let host = ''
  let stopping = false
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    )
    const path = req.url === '/' ? '/index.html' : req.url!
    const deny = () => res.writeHead(403).end()
    if (
      !host ||
      req.headers.host !== host ||
      (req.headers.origin !== undefined && req.headers.origin !== 'http://' + host)
    )
      return deny()
    if (req.method === 'GET' && Object.hasOwn(files, path)) {
      const type = path.endsWith('.html')
        ? 'text/html'
        : path.endsWith('.css')
          ? 'text/css'
          : 'text/javascript'
      res.setHeader('Content-Type', type + '; charset=utf-8')
      return res.end(readFileSync(join(import.meta.dirname, '../web', path)))
    }
    if (
      req.method !== 'POST' ||
      !path.startsWith('/api/') ||
      req.headers.authorization !== 'Bearer ' + token ||
      req.headers['content-type'] !== 'application/json' ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')
    )
      return deny()
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    try {
      const body = await parse(req)
      // Stop accepting work before acknowledging shutdown, including a request
      // whose body was still being read on another connection.
      check(!stopping, 'SERVICE_STOPPING')
      const { meta, planId, request, draft, text } = body
      let result
      switch (path) {
        case '/api/stop':
          if (!shutdown) return deny()
          check(!service.isBusy(), 'ACTIVE_REQUESTS')
          stopping = true
          res.once('finish', shutdown)
          return res.end(JSON.stringify({ stopped: true }))
        case '/api/info':
          result = service.info()
          break
        case '/api/getSettings':
          result = service.getSettings()
          break
        case '/api/updateSettings':
          result = await service.updateSettings(meta)
          break
        case '/api/previewCorrection':
          result = service.previewCorrection(planId, meta)
          break
        case '/api/correctBranch':
          result = await service.correctBranch(planId, meta)
          break
        case '/api/list':
          result = service.list()
          break
        case '/api/drafts':
          result = service.drafts()
          break
        case '/api/plan':
          result = await service.plan(text, meta)
          break
        case '/api/revise':
          result = await service.revise(text, meta)
          break
        case '/api/retryValidation':
          result = await service.retryValidation(planId, meta)
          break
        case '/api/resumeComparison':
          check(
            Object.keys(body).every((k) => k === 'planId' || k === 'meta'),
            'FORBIDDEN',
          )
          result = await service.resumeComparison(planId, meta)
          break
        case '/api/confirm':
          result = await service.confirm(draft, meta)
          break
        case '/api/propose':
          result = await service.propose(planId, request, meta)
          break
        case '/api/done':
          result = await service.done(planId, request, meta)
          break
        case '/api/decide':
          result = await service.decide(planId, request, meta)
          break
        case '/api/correctDecision':
          result = await service.correctDecision(planId, request, meta)
          break
        default:
          return deny()
      }
      res.end(JSON.stringify(result))
    } catch (e) {
      if (e instanceof Error && e.message === tooLarge) {
        res
          .writeHead(413)
          .end(JSON.stringify({ code: tooLarge, error: '请求超过 256 KiB，请精简文字或减少附件后重试' }))
        return
      }
      if (e instanceof ProgressError) {
        const payload: Record<string, unknown> = { error: e.code, code: e.code }
        if (e.withdrawal) payload.withdrawal = e.withdrawal
        res.writeHead(409).end(JSON.stringify(payload))
        return
      }
      if (e instanceof RuleError) {
        res.writeHead(409).end(JSON.stringify({ error: e.code, code: e.code }))
        return
      }
      const rawMessage = e instanceof Error ? e.message : ''
      const normalized = rawMessage === 'STALE_DRAFT_RESPONSE' ? 'STALE_DRAFT' : rawMessage
      const safe = /^[A-Z0-9_\u4e00-\u9fff，、。：；（）！？·\- ]{1,120}$/.test(normalized)
      const message = safe ? normalized : '请求无效或服务不可用，请刷新核对'
      res
        .writeHead(409)
        .end(
          JSON.stringify({
            error: message,
            ...((path === '/api/resumeComparison' ||
              ['CHOICE_REQUIRED', 'CONDITION_REQUIRED', 'CONDITION_UNMET', 'SERVICE_STOPPING'].includes(
                message,
              )) &&
              /^[A-Z_]+$/.test(message) && { code: message }),
          }),
        )
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  check(address && typeof address !== 'string', '监听失败')
  host = '127.0.0.1:' + address.port
  return {
    url: 'http://' + host,
    token,
    close() {
      server.close()
      server.closeAllConnections()
      service.close()
    },
  }
}
