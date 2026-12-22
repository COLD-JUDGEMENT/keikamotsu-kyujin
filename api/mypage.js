// api/mypage.js
// 企業マイページ（本人専用リンク方式）。トークンのハッシュで申込を特定する。
// action: 'get'（表示）/ 'choose_continue'（お試し継続）/ 'cancel'（案件停止・解約）
//         / 'stop_free'（無料掲載停止）
import Stripe from 'stripe'
import { getDb } from '../lib/firebase-admin.js'
import { hashMypageToken } from '../lib/billing.js'
import { mypageView, handleMypageAction } from '../lib/mypage.js'
import { createLineNotifier } from '../lib/notify-line-client.js'

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ error: 'Method Not Allowed' })
  }
  try {
    const { token, action, ...body } = req.body || {}
    if (!token || typeof token !== 'string' || token.length < 20) {
      return res.status(401).json({ error: 'unauthorized' })
    }
    const db = getDb()
    const snap = await db.collection('listingRequests')
      .where('mypageTokenHash', '==', hashMypageToken(token))
      .limit(1)
      .get()
    if (snap.empty) {
      return res.status(401).json({ error: 'unauthorized' })
    }
    const doc = snap.docs[0]
    const listingId = doc.id
    const listing = doc.data()

    if (!action || action === 'get') {
      return res.status(200).json({ listingId, view: mypageView(listing) })
    }

    const result = await handleMypageAction({
      db,
      stripe: new Stripe(process.env.STRIPE_SECRET_KEY),
      listingId,
      listing,
      action,
      body,
      notify: createLineNotifier(req),
    })
    if (!result.ok) {
      return res.status(400).json({ error: result.error })
    }
    return res.status(200).json({ listingId, view: result.view })
  } catch (err) {
    console.error('マイページ処理でエラーが発生しました', err)
    return res.status(500).json({ error: 'internal error' })
  }
}
