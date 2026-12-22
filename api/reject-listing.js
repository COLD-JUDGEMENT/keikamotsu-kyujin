// api/reject-listing.js
// 管理画面からの却下を受け付け、Stripeの解約・返金と合わせて処理するサーバーレス関数。
// 認証: Firebase IDトークン（Authorization: Bearer <token>）＋管理者UID照合。
//
// 必要なVercel環境変数：
//   ADMIN_UID                    … 管理者のFirebase Auth UID（未設定時は全て拒否）
//   STRIPE_SECRET_KEY            … 他のapi関数と共通
//   FIREBASE_SERVICE_ACCOUNT_KEY … 他のapi関数と共通
//   INTERNAL_API_SECRET          … 失敗時のLINE通知（notify-line）用
//
import Stripe from 'stripe'
import { initializeApp, cert, getApps } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { getAuth } from 'firebase-admin/auth'
import { rejectListing } from '../lib/reject-listing.js'
import { createLineNotifier } from '../lib/notify-line-client.js'
import { timingSafeEqualStr } from '../lib/security.js'

function getDb() {
  if (getApps().length === 0) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY)
    initializeApp({ credential: cert(serviceAccount) })
  }
  return getFirestore()
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  // 管理者認証（ADMIN_UID未設定時は安全側に倒して拒否）
  const adminUid = process.env.ADMIN_UID
  if (!adminUid) {
    console.error('ADMIN_UID が未設定のため却下APIを拒否しました')
    return res.status(503).json({ error: 'admin_not_configured' })
  }
  const authHeader = req.headers.authorization || ''
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
  if (!idToken) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  try {
    getDb() // Admin SDK初期化
    const decoded = await getAuth().verifyIdToken(idToken)
    if (!timingSafeEqualStr(decoded.uid, adminUid)) {
      return res.status(403).json({ error: 'forbidden' })
    }
  } catch (err) {
    console.error('管理者トークンの検証に失敗しました', err)
    return res.status(401).json({ error: 'unauthorized' })
  }

  const { listingId } = req.body || {}
  if (!listingId || typeof listingId !== 'string') {
    return res.status(400).json({ error: 'listingIdが指定されていません' })
  }

  try {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)
    const result = await rejectListing({
      db: getDb(),
      stripe,
      listingId,
      notify: createLineNotifier(req),
    })
    if (!result.ok) {
      const status = result.action === 'not_found' ? 404 : 502
      return res.status(status).json({ error: result.error, action: result.action })
    }
    return res.status(200).json({ ok: true, action: result.action, refunded: !!result.refunded })
  } catch (err) {
    console.error('却下処理でエラーが発生しました', err)
    return res.status(500).json({ error: 'internal error' })
  }
}
