// lib/approve-listing.js
// 掲載申込の承認処理（管理画面 api/approve-listing.js と LINE api/line-webhook.js の共通処理）。
//
// 承認時に行うこと:
// - 有料枠の上限チェック（安全装置。枠自体は申込時に確保済み）
// - 掲載開始日の決定（承認が25日までなら翌月1日、でなければ翌々月1日）
// - お試し対象かどうかの判定（電話番号かメールアドレスの一致で過去利用を確認）
// - お試し選択期限の保存
// 無料掲載は開始日のルールが無いため、承認後すぐに表示対象になる。
import {
  PAID_PLANS,
  listingStartDateFor,
  trialChoiceDeadlineFor,
  isTrialEligible,
  isSlotFull,
} from './billing.js'

// 戻り値: { ok, action, listingStartDate?, trialEligible?, error? }
// action: 'approved' | 'already_approved' | 'not_found' | 'full' | 'oversold' | 'not_pending'
export async function approveListing({ db, listingId, now = new Date() }) {
  const ref = db.collection('listingRequests').doc(listingId)
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    if (!snap.exists) return { ok: false, action: 'not_found', error: '申込が見つかりません' }
    const listing = { id: listingId, ...snap.data() }

    if (listing.status === 'approved') {
      return {
        ok: true,
        action: 'already_approved',
        listingStartDate: listing.listingStartDate || null,
        trialEligible: listing.trialEligible ?? null,
      }
    }
    if (listing.status !== 'pending_review') {
      return { ok: false, action: 'not_pending', error: '審査待ちの申込ではありません' }
    }
    if (listing.paymentStatus === 'oversold_refund_pending' || listing.paymentStatus === 'refunded') {
      return { ok: false, action: 'oversold', error: '満枠のため返金済みの申込です' }
    }

    const isPaid = PAID_PLANS.includes(listing.plan)
    let trialEligible = null

    if (isPaid) {
      // 同プランの申込を読み、枠の上限とお試し判定に使う
      const samePlanSnap = await tx.get(
        db.collection('listingRequests').where('plan', '==', listing.plan)
      )
      const samePlan = samePlanSnap.docs.map(d => ({ id: d.id, ...d.data() }))

      // 枠の安全装置: 申込時に確保できていない申込（旧データ・期限切れ解放後）は
      // 空きが無ければ承認しない。確保済みの申込は自分の枠が数えられている。
      if (listing.slotReserved !== true && isSlotFull(samePlan, listing, now)) {
        return { ok: false, action: 'full', error: 'この枠は既に満枠です' }
      }

      // お試し判定は電話/メール一致のため、他プランも含めて確認する
      const allSnap = await tx.get(db.collection('listingRequests'))
      const all = allSnap.docs.map(d => ({ id: d.id, ...d.data() }))
      trialEligible = isTrialEligible(listing, all)
    }

    const update = { status: 'approved', approvedAt: now }
    let listingStartDate = null
    if (isPaid) {
      listingStartDate = listingStartDateFor(now)
      update.listingStartDate = listingStartDate
      update.trialEligible = trialEligible
      if (trialEligible) {
        update.trialUsed = true
        update.trialChoiceDeadline = trialChoiceDeadlineFor(listingStartDate)
        if (!listing.trialChoice) update.trialChoice = null
      }
      // 承認時点で枠を確保状態にそろえる（旧データ・解放後の再承認対策）
      update.slotReserved = true
      update.slotReleasedAt = null
      update.slotReleaseReason = null
    }
    tx.update(ref, update)
    return { ok: true, action: 'approved', listingStartDate, trialEligible }
  })
}
