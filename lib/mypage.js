// lib/mypage.js
// 企業マイページの処理（api/mypage.js から呼ぶ。単体テスト対象）。
//
// - お試し中の継続/解約選択
// - 案件停止（解約）: 2段階確認の同意を記録し、先にStripe解約、成功後に掲載停止。
//   返金なし（D-016）。枠を手放す。
// - 無料掲載の停止
import {
  PAID_PLANS, toDate, trialChoiceDeadlineFor, nextBillingDate, firstBillingTimestamp,
} from './billing.js'

// マイページに返す表示用データ（個人情報・内部IDは含めない）
export function mypageView(listing, now = new Date()) {
  const deadline = toDate(listing.trialChoiceDeadline) || trialChoiceDeadlineFor(listing.listingStartDate)
  let nextBilling = null
  if (PAID_PLANS.includes(listing.plan) && listing.status === 'approved') {
    if (listing.paymentStatus === 'trialing' && listing.trialChoice !== 'cancel') {
      const ts = firstBillingTimestamp(listing.listingStartDate)
      nextBilling = ts ? new Date(ts * 1000) : nextBillingDate(now)
    } else if (listing.paymentStatus === 'paid') {
      nextBilling = nextBillingDate(now)
    }
  }
  return {
    companyName: listing.companyName || '',
    jobTitle: listing.jobTitle || '',
    plan: listing.plan,
    status: listing.status,
    paymentStatus: listing.paymentStatus,
    listingStartDate: listing.listingStartDate || null,
    trialEligible: listing.trialEligible ?? null,
    trialChoice: listing.trialChoice || null,
    trialChoiceDeadline: deadline ? deadline.toISOString() : null,
    nextBillingDate: nextBilling ? nextBilling.toISOString() : null,
    needsCheckout:
      PAID_PLANS.includes(listing.plan) &&
      listing.status === 'approved' &&
      ['unpaid', 'payment_failed'].includes(listing.paymentStatus),
  }
}

async function cancelStripeSubscription(stripe, listing, listingId) {
  if (!listing.stripeSubscriptionId) return
  try {
    await stripe.subscriptions.cancel(
      listing.stripeSubscriptionId,
      {},
      { idempotencyKey: `mypage-cancel-${listingId}` },
    )
  } catch (err) {
    try {
      const sub = await stripe.subscriptions.retrieve(listing.stripeSubscriptionId)
      if (sub.status === 'canceled') return
    } catch { /* 元のエラーを投げる */ }
    throw err
  }
}

// action: 'choose_continue' | 'cancel' | 'stop_free'
// 戻り値: { ok, error?, view? }
export async function handleMypageAction({ db, stripe, listingId, listing, action, body = {}, notify, now = new Date() }) {
  const ref = db.collection('listingRequests').doc(listingId)

  if (action === 'choose_continue') {
    if (listing.plan === 'free' || listing.trialEligible !== true) {
      return { ok: false, error: 'お試し期間の対象ではありません' }
    }
    if (listing.status !== 'approved') {
      return { ok: false, error: '承認済みの掲載ではありません' }
    }
    const deadline = toDate(listing.trialChoiceDeadline) || trialChoiceDeadlineFor(listing.listingStartDate)
    if (deadline && now.getTime() > deadline.getTime()) {
      return { ok: false, error: '継続の選択期限を過ぎています' }
    }
    await ref.update({ trialChoice: 'continue', trialChoiceAt: now })
    return { ok: true, view: mypageView({ ...listing, trialChoice: 'continue' }, now) }
  }

  if (action === 'cancel') {
    // 2段階確認（D-016）: 両方の確認が無ければ実行しない
    if (body.confirmStop !== true || body.confirmNoRefund !== true) {
      return { ok: false, error: '確認チェックが不足しています' }
    }
    if (listing.plan === 'free') {
      return { ok: false, error: '無料掲載は停止ボタンから手続きしてください' }
    }
    if (listing.status === 'cancelled' || listing.status === 'rejected') {
      return { ok: true, view: mypageView(listing, now) }
    }
    // 先にStripe解約、成功してから掲載停止（失敗時は状態を変えない）
    try {
      await cancelStripeSubscription(stripe, listing, listingId)
    } catch (err) {
      console.error('マイページ解約のStripe処理に失敗しました', listingId, err)
      if (notify) {
        try {
          await notify({
            type: 'reject_failed',
            listingId,
            companyName: listing.companyName || '(不明)',
            jobTitle: listing.jobTitle,
            areaLabel: listing.areaId || listing.prefId || listing.regionId,
            reason: `企業マイページからの解約でStripe処理に失敗しました。statusは変更していません（${err?.message || err}）`,
          })
        } catch { /* 通知失敗は握りつぶす */ }
      }
      return { ok: false, error: '解約処理に失敗しました。時間をおいて再度お試しください' }
    }
    const update = {
      status: 'cancelled',
      paymentStatus: 'cancelled',
      cancelledAt: now,
      trialChoice: listing.trialEligible === true ? 'cancel' : (listing.trialChoice || null),
      // 枠を手放す
      slotReserved: false,
      slotReleasedAt: now,
      slotReleaseReason: listing.trialEligible === true && listing.paymentStatus === 'trialing'
        ? 'trial_cancel'
        : 'cancelled',
      // 2段階確認の同意記録（D-016）
      cancelConsentVersion: typeof body.consentVersion === 'string' ? body.consentVersion.slice(0, 50) : '',
      cancelConsentAt: now,
    }
    await ref.update(update)
    return { ok: true, view: mypageView({ ...listing, ...update }, now) }
  }

  if (action === 'stop_free') {
    if (listing.plan !== 'free') {
      return { ok: false, error: '有料掲載は解約ボタンから手続きしてください' }
    }
    if (listing.status === 'stopped') {
      return { ok: true, view: mypageView(listing, now) }
    }
    const update = { status: 'stopped', stoppedAt: now }
    await ref.update(update)
    return { ok: true, view: mypageView({ ...listing, ...update }, now) }
  }

  return { ok: false, error: '不明な操作です' }
}
