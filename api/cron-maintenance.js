// api/cron-maintenance.js
// 定期処理: お試し無選択の自動解約、期限切れ申込の枠解放。
// Vercel Cron（vercel.json）から毎日0:00 JSTに呼ばれる想定。
// 認証: Vercel Cron の Authorization: Bearer <CRON_SECRET>、
// または内部シークレット（x-internal-secret）。どちらも未設定なら拒否。
import Stripe from 'stripe'
import { getDb } from '../lib/firebase-admin.js'
import { isInternalAuthorized, timingSafeEqualStr } from '../lib/security.js'
import { runMaintenance } from '../lib/maintenance.js'
import { createLineNotifier } from '../lib/notify-line-client.js'

function isCronAuthorized(req) {
  if (isInternalAuthorized(req.headers)) return true
  const cronSecret = process.env.CRON_SECRET
  if (!cronSecret) return false
  const authHeader = req.headers.authorization || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
  return timingSafeEqualStr(token, cronSecret)
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST')
    return res.status(405).json({ error: 'Method Not Allowed' })
  }
  if (!isCronAuthorized(req)) {
    return res.status(401).json({ error: 'unauthorized' })
  }
  try {
    const result = await runMaintenance({
      db: getDb(),
      stripe: new Stripe(process.env.STRIPE_SECRET_KEY),
      notify: createLineNotifier(req),
    })
    return res.status(200).json({ ok: true, ...result })
  } catch (err) {
    console.error('定期処理でエラーが発生しました', err)
    return res.status(500).json({ error: 'internal error' })
  }
}
