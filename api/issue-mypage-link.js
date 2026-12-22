// api/issue-mypage-link.js
// 管理画面から企業マイページの本人専用リンクを再発行する。
// 再発行すると旧リンクは無効になる。メール基盤が未整備のため、
// 発行したリンクは運営が企業へ渡す想定。
// 認証: Firebase IDトークン + ADMIN_UID 照合。
import { getDb } from '../lib/firebase-admin.js'
import { verifyAdmin } from '../lib/admin-auth.js'
import { generateMypageToken, hashMypageToken } from '../lib/billing.js'

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ error: 'Method Not Allowed' })
  }
  const db = getDb()
  const admin = await verifyAdmin(req)
  if (!admin.ok) return res.status(admin.status).json({ error: admin.error })

  const { listingId } = req.body || {}
  if (!listingId || typeof listingId !== 'string') {
    return res.status(400).json({ error: 'listingIdが指定されていません' })
  }
  try {
    const ref = db.collection('listingRequests').doc(listingId)
    const snap = await ref.get()
    if (!snap.exists) return res.status(404).json({ error: 'listing_not_found' })

    const token = generateMypageToken()
    await ref.update({
      mypageTokenHash: hashMypageToken(token),
      mypageTokenIssuedAt: new Date(),
    })
    const origin = (process.env.SITE_ORIGIN || req.headers.origin || `https://${req.headers.host}`).replace(/\/$/, '')
    return res.status(200).json({ mypageUrl: `${origin}/?mypage=${token}` })
  } catch (err) {
    console.error('マイページリンク発行でエラーが発生しました', err)
    return res.status(500).json({ error: 'internal error' })
  }
}
