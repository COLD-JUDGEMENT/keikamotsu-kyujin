// lib/maintenance.js
// 定期処理（api/cron-maintenance.js から呼ぶ。単体テスト対象）。
// - お試し中に継続を選ばず期限を過ぎた申込を自動解約し、枠を手放す
// - 承認されないまま期限を過ぎた申込の枠を手放す
// - 却下・解約済みで枠フラグが残っているものを掃除する
import { shouldAutoCancelTrial, shouldReleasePendingSlot } from './billing.js'

export async function runMaintenance({ db, stripe, notify, now = new Date() }) {
  const result = { trialCancelled: 0, slotsReleased: 0, errors: [] }
  const snap = await db.collection('listingRequests').get()
  const listings = snap.docs.map(d => ({ id: d.id, ref: d.ref, ...d.data() }))

  for (const listing of listings) {
    try {
      if (shouldAutoCancelTrial(listing, now)) {
        // 先にStripe解約（あれば）、成功後に状態更新
        if (listing.stripeSubscriptionId && stripe) {
          try {
            await stripe.subscriptions.cancel(
              listing.stripeSubscriptionId,
              {},
              { idempotencyKey: `trial-no-choice-cancel-${listing.id}` },
            )
          } catch (err) {
            let alreadyCancelled = false
            try {
              const sub = await stripe.subscriptions.retrieve(listing.stripeSubscriptionId)
              alreadyCancelled = sub.status === 'canceled'
            } catch { /* 元のエラーを扱う */ }
            if (!alreadyCancelled) throw err
          }
        }
        await listing.ref.update({
          status: 'cancelled',
          paymentStatus: 'cancelled',
          cancelledAt: now,
          trialChoice: 'cancel',
          slotReserved: false,
          slotReleasedAt: now,
          slotReleaseReason: 'trial_no_choice',
        })
        result.trialCancelled += 1
        continue
      }

      if (shouldReleasePendingSlot(listing, now)) {
        await listing.ref.update({
          slotReserved: false,
          slotReleasedAt: now,
          slotReleaseReason: 'pending_expired',
        })
        result.slotsReleased += 1
        continue
      }

      // 却下・解約・停止済みで枠フラグが残っているものの掃除
      if (
        listing.slotReserved === true &&
        ['rejected', 'cancelled', 'stopped'].includes(listing.status)
      ) {
        await listing.ref.update({
          slotReserved: false,
          slotReleasedAt: now,
          slotReleaseReason: listing.status,
        })
        result.slotsReleased += 1
      }
    } catch (err) {
      console.error('定期処理でエラーが発生しました', listing.id, err)
      result.errors.push({ listingId: listing.id, error: String(err?.message || err) })
      if (notify) {
        try {
          await notify({
            type: 'reject_failed',
            listingId: listing.id,
            companyName: listing.companyName || '(不明)',
            jobTitle: listing.jobTitle,
            areaLabel: listing.areaId || listing.prefId || listing.regionId,
            reason: `定期処理（お試し自動解約・枠解放）に失敗しました（${err?.message || err}）`,
          })
        } catch { /* 通知失敗は握りつぶす */ }
      }
    }
  }
  return result
}
