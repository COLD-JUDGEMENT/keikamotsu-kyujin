// lib/admin-auth.js
// 管理画面API共通の認証: Firebase IDトークン + ADMIN_UID 照合。
// ADMIN_UID 未設定時は安全側に倒して拒否する。
import { getAuth } from 'firebase-admin/auth'
import { timingSafeEqualStr } from './security.js'

// 戻り値: { ok: true, uid } / { ok: false, status, error }
export async function verifyAdmin(req) {
  const adminUid = process.env.ADMIN_UID
  if (!adminUid) {
    console.error('ADMIN_UID が未設定のため管理APIを拒否しました')
    return { ok: false, status: 503, error: 'admin_not_configured' }
  }
  const authHeader = req.headers.authorization || ''
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
  if (!idToken) return { ok: false, status: 401, error: 'unauthorized' }
  try {
    const decoded = await getAuth().verifyIdToken(idToken)
    if (!timingSafeEqualStr(decoded.uid, adminUid)) {
      return { ok: false, status: 403, error: 'forbidden' }
    }
    return { ok: true, uid: decoded.uid }
  } catch (err) {
    console.error('管理者トークンの検証に失敗しました', err)
    return { ok: false, status: 401, error: 'unauthorized' }
  }
}
