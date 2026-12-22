// lib/notify-line-client.js
// api/notify-line.js を内部シークレット付きで呼ぶための共通ヘルパー。
import { internalHeaders } from './security.js'

export function createLineNotifier(req) {
  return async function notify(payload) {
    const baseUrl = `https://${req.headers['x-forwarded-host'] || req.headers.host}`
    const res = await fetch(`${baseUrl}/api/notify-line`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...internalHeaders() },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      throw new Error(`notify-line failed: ${res.status}`)
    }
  }
}
