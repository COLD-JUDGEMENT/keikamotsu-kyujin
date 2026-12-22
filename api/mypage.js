// api/mypage.js
// 企業マイページ（本人専用リンク方式）。トークンのハッシュで申込を特定する。
// action: 'get'（表示）/ 'choose_continue'（お試し継続）/ 'cancel'（案件停止・解約）
//         / 'stop_free'（無料掲載停止）
//         / 'stats'（計測集計の取得。第5段階。月次報告書の土台。
//                    body.month 'YYYY-MM' 省略時は当月。対象月と前月を返す）
import Stripe from 'stripe'
import { getDb } from '../lib/firebase-admin.js'
import { hashMypageToken, jstParts } from '../lib/billing.js'
import { mypageView, handleMypageAction } from '../lib/mypage.js'
import { createLineNotifier } from '../lib/notify-line-client.js'
import {
  parseMonthKey, previousMonth, statsDocIdsForMonth, summarizeMonth,
} from '../lib/stats.js'

// 対象月＋前月の日別集計を取得して報告書向けの形に整える
async function fetchStats(db, listingId, monthKey) {
  let target = parseMonthKey(monthKey)
  if (!target) {
    const { year, month } = jstParts(new Date())
    target = { year, month }
  }
  const prev = previousMonth(target.year, target.month)
  const load = async ({ year, month }) => {
    const refs = statsDocIdsForMonth(listingId, year, month)
      .map(id => db.collection('listingStats').doc(id))
    const snaps = await db.getAll(...refs)
    return summarizeMonth(snaps.map(s => (s.exists ? s.data() : null)), year, month)
  }
  const [current, previous] = await Promise.all([load(target), load(prev)])
  return { currentMonth: current, previousMonth: previous }
}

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

    if (action === 'stats') {
      if (body.month !== undefined && !parseMonthKey(body.month)) {
        return res.status(400).json({ error: 'invalid_month' })
      }
      const stats = await fetchStats(db, listingId, body.month)
      return res.status(200).json({ listingId, stats })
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
