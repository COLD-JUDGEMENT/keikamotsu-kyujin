// api/approve-listing.js
// 管理画面からの承認。掲載開始日・お試し判定をサーバー側で確定する。
// 認証: Firebase IDトークン + ADMIN_UID 照合。
import { getDb } from '../lib/firebase-admin.js'
import { verifyAdmin } from '../lib/admin-auth.js'
import { approveListing } from '../lib/approve-listing.js'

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
    const result = await approveListing({ db, listingId })
    if (!result.ok) {
      const status = result.action === 'not_found' ? 404 : 409
      return res.status(status).json({ error: result.error, action: result.action })
    }
    return res.status(200).json(result)
  } catch (err) {
    console.error('承認処理でエラーが発生しました', err)
    return res.status(500).json({ error: 'internal error' })
  }
}
