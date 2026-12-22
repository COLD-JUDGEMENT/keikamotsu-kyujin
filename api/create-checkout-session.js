// api/create-checkout-session.js
// 審査承認後の有料申込について、Stripe Checkout（決済ページ）のURLを発行する。
// 申込時には課金しない（新課金ルール）。決済リンクの発行は
// 管理画面（管理者認証）か、企業マイページ（本人専用トークン）からのみ行える。
// メール送信基盤が未整備のため、リンクは管理画面で発行して運営が渡すか、
// 企業がマイページから自分で開く形にする。
//
// 必要なVercel環境変数：
//   STRIPE_SECRET_KEY            … Stripeダッシュボード「開発者」→「APIキー」
//   FIREBASE_SERVICE_ACCOUNT_KEY … 申込の検証に使用
//   ADMIN_UID                    … 管理画面からの発行に必要
//   SITE_ORIGIN（任意）           … success/cancel URLのorigin。未設定時はヘッダから取得
//
import Stripe from 'stripe'
import { getDb } from '../lib/firebase-admin.js'
import { verifyAdmin } from '../lib/admin-auth.js'
import { validateCheckoutTarget, buildCheckoutParams } from '../lib/checkout.js'
import { hashMypageToken } from '../lib/billing.js'
import { timingSafeEqualStr } from '../lib/security.js'

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  try {
    const { listingId, mypageToken } = req.body || {}
    if (!listingId || typeof listingId !== 'string') {
      return res.status(400).json({ error: 'listingIdが指定されていません' })
    }

    const db = getDb()
    const snap = await db.collection('listingRequests').doc(listingId).get()
    const listing = snap.exists ? snap.data() : null
    if (!listing) {
      return res.status(404).json({ error: 'listing_not_found' })
    }

    // 認証: 管理者、またはマイページ本人（トークンのハッシュ照合）
    let authorized = false
    if (mypageToken && typeof mypageToken === 'string' && listing.mypageTokenHash) {
      authorized = timingSafeEqualStr(hashMypageToken(mypageToken), listing.mypageTokenHash)
    }
    if (!authorized) {
      const admin = await verifyAdmin(req)
      authorized = admin.ok
    }
    if (!authorized) {
      return res.status(401).json({ error: 'unauthorized' })
    }

    const targetError = validateCheckoutTarget(listing)
    if (targetError) {
      return res.status(400).json({ error: targetError })
    }

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)
    const origin = (process.env.SITE_ORIGIN || req.headers.origin || `https://${req.headers.host}`).replace(/\/$/, '')
    const params = buildCheckoutParams(listing, listingId, origin)

    // 同じ申込への二重発行を抑える冪等キー（1時間単位）。
    // セッションが期限切れになった場合は、時間が変われば再発行できる。
    const bucket = Math.floor(Date.now() / (60 * 60 * 1000))
    const session = await stripe.checkout.sessions.create(params, {
      idempotencyKey: `checkout-${listingId}-${bucket}`,
    })

    await snap.ref.update({
      checkoutSessionId: session.id,
      checkoutIssuedAt: new Date(),
    })

    return res.status(200).json({ url: session.url })
  } catch (err) {
    console.error('Stripeセッション作成エラー', err)
    return res.status(500).json({ error: '決済セッションの作成に失敗しました' })
  }
}
