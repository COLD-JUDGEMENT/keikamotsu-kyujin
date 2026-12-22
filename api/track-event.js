// api/track-event.js
// 計測イベントの受付（第5段階）。求職者向け画面から呼ばれる公開エンドポイント。
//
// イベント: list_view（一覧表示）/ detail_view（詳細閲覧）/
//           phone_click（電話クリック）/ mail_click（メールクリック）
// 単体 { listingId, type } とバッチ { events: [...] }（最大20件）の両方を受ける。
//
// 保存: Firestore listingStats/{listingId}_{yyyymmdd}（JST）へ日別集計を
// インクリメントする。個人情報（IP・UA等）は保存しない。
// 重複・水増し対策:
//   - クライアント側で同一セッション短時間の再送を抑制（App.jsx）
//   - サーバー側で同一バッチ内の重複を除去、公開中の求人のみ計測、
//     明らかなボットUAは数えない、同一IP（ハッシュ化・メモリ内のみ）
//     から同一求人・同一種別は30秒に1回まで
// listingStats はクライアント直接書き込み不可・サーバー経由のみの前提。
// Firestoreルール未確認のため、ルール側での遮断確認が必要（報告参照）。
import { FieldValue } from 'firebase-admin/firestore'
import { getDb } from '../lib/firebase-admin.js'
import { isPublicListing } from '../lib/billing.js'
import {
  parseTrackBody, isBotUserAgent, createRateLimiter, rateLimitKey,
  jstDateKey, jstHour, statsDocId, hourlyField, EVENT_FIELDS,
} from '../lib/stats.js'

// インスタンス単位のレート制限（永続化しない）
const limiter = createRateLimiter({ windowMs: 30 * 1000, max: 1 })

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded) return forwarded.split(',')[0].trim()
  return req.socket?.remoteAddress || ''
}

// 他サイトからの埋め込み送信を弾く（Originがある場合のみ照合）。
// SITE_ORIGIN が設定されていればそれを正とし、無ければHostと比べる。
function isAllowedOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true
  const expected = process.env.SITE_ORIGIN
  if (expected) return origin.replace(/\/$/, '') === expected.replace(/\/$/, '')
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ error: 'Method Not Allowed' })
  }
  try {
    if (!isAllowedOrigin(req)) {
      return res.status(403).json({ error: 'forbidden_origin' })
    }
    const parsed = parseTrackBody(req.body)
    if (parsed.error) {
      return res.status(400).json({ error: parsed.error })
    }
    // ボット・スクリプトは静かに数えない（エラーで手がかりを与えない）
    if (isBotUserAgent(req.headers['user-agent'])) {
      return res.status(200).json({ ok: true, counted: 0 })
    }

    const now = new Date()
    const ip = clientIp(req)
    const candidates = parsed.events.filter(event =>
      limiter.allow(rateLimitKey({ ip, listingId: event.listingId, type: event.type, date: now }), now.getTime()),
    )
    if (candidates.length === 0) {
      return res.status(200).json({ ok: true, counted: 0 })
    }

    const db = getDb()
    // 公開中の求人だけを計測する（存在しない・審査中・非公開は数えない）
    const listingIds = [...new Set(candidates.map(e => e.listingId))]
    const snaps = await db.getAll(
      ...listingIds.map(id => db.collection('listingRequests').doc(id)),
    )
    const publicIds = new Set()
    snaps.forEach((snap, i) => {
      if (snap.exists && isPublicListing(snap.data(), now)) publicIds.add(listingIds[i])
    })

    const dateKey = jstDateKey(now)
    const hour = jstHour(now)
    const batch = db.batch()
    let counted = 0
    for (const event of candidates) {
      if (!publicIds.has(event.listingId)) continue
      const field = EVENT_FIELDS[event.type]
      const ref = db.collection('listingStats').doc(statsDocId(event.listingId, dateKey))
      batch.set(ref, {
        listingId: event.listingId,
        date: dateKey,
        [field]: FieldValue.increment(1),
        [hourlyField(hour, field)]: FieldValue.increment(1),
        updatedAt: now,
      }, { merge: true })
      counted++
    }
    if (counted > 0) await batch.commit()
    return res.status(200).json({ ok: true, counted })
  } catch (err) {
    // 計測失敗で求職者の操作を止めない。詳細はログのみ。
    console.error('計測イベントの記録に失敗しました', err)
    return res.status(500).json({ error: 'internal error' })
  }
}
