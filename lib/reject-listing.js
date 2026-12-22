// lib/reject-listing.js
// 掲載申込の却下処理（管理画面 api/reject-listing.js と LINE api/line-webhook.js の共通処理）。
//
// 方針（DECISIONS D-028）:
// - 有料申込を運営が却下したら、Stripeのサブスクリプション解約と直近請求分の返金を一緒に行う。
// - Stripe処理が失敗したら status は変えず、エラーとして扱い LINE で運営に知らせる。
//   （statusだけ却下にして課金が残る事故を防ぐため）
// - すでに却下済み・返金済み（満枠自動返金 oversold_refund_pending 含む）なら何もしない。
// - 二重実行対策: Stripeの冪等キー（reject-cancel-{listingId} / reject-refund-{listingId}）。

// 返金済みとして扱う paymentStatus（これ以上Stripe処理をしない）
export const REFUNDED_PAYMENT_STATUSES = ['refunded', 'oversold_refund_pending']

// 却下時に何をすべきかの判定（純粋関数・単体テスト対象）
// 戻り値: { action, reason }
//   'already_done'      … 却下済みかつ返金済み／無料。何もしない
//   'status_only'       … Stripe処理不要。status=rejected にするだけ
//   'cancel_and_refund' … 解約＋返金してから却下
//   'cancel_only'       … 解約のみ（未払いだがサブスクリプションが存在する場合）
//   'manual_required'   … 支払い済みだがStripe IDが無く自動処理できない（手動対応）
export function decideRejectAction(listing) {
  if (!listing) return { action: 'not_found', reason: '申込が見つかりません' }

  const refunded = REFUNDED_PAYMENT_STATUSES.includes(listing.paymentStatus)

  if (listing.status === 'rejected' && (refunded || listing.plan === 'free')) {
    return { action: 'already_done', reason: 'すでに却下済みです' }
  }
  // 満枠自動返金済み・返金済みは二重返金しない。statusだけ却下にそろえる
  if (refunded) {
    return { action: 'status_only', reason: '返金済みのためstatusのみ更新' }
  }
  if (listing.plan === 'free' || listing.paymentStatus === 'not_required') {
    return { action: 'status_only', reason: '無料掲載のためStripe処理なし' }
  }
  if (listing.paymentStatus === 'paid') {
    if (!listing.stripeSubscriptionId) {
      return {
        action: 'manual_required',
        reason: '支払い済みですがStripeサブスクリプションIDが保存されていないため、自動解約・返金ができません。Stripeダッシュボードで手動対応してください',
      }
    }
    return { action: 'cancel_and_refund', reason: '有料・支払い済みのため解約＋返金' }
  }
  // 未払い等: 課金は発生していないが、サブスクリプションがあれば念のため解約する
  if (listing.stripeSubscriptionId) {
    return { action: 'cancel_only', reason: '未払いだがサブスクリプションが存在するため解約のみ' }
  }
  return { action: 'status_only', reason: '未払いのためStripe処理なし' }
}

// すでに解約済みのサブスクリプションを再度解約しても失敗扱いにしない
async function cancelSubscriptionSafe(stripe, subscriptionId, listingId) {
  try {
    await stripe.subscriptions.cancel(
      subscriptionId,
      {},
      { idempotencyKey: `reject-cancel-${listingId}` },
    )
  } catch (err) {
    // 解約済みなら成功として扱う（再実行時の冪等性）
    try {
      const sub = await stripe.subscriptions.retrieve(subscriptionId)
      if (sub.status === 'canceled') return
    } catch {
      // retrieveも失敗したら元のエラーを投げる
    }
    throw err
  }
}

// 直近invoiceのpayment_intentを返金する。課金が無ければ返金なしで正常終了。
// 戻り値: 返金を実行したら true
async function refundLatestInvoice(stripe, listing, listingId) {
  let invoiceId = listing.stripeInvoiceId || null
  // 直近の請求を優先する（保存済みinvoiceは申込時のもののため）
  try {
    const sub = await stripe.subscriptions.retrieve(listing.stripeSubscriptionId)
    if (sub.latest_invoice) {
      invoiceId = typeof sub.latest_invoice === 'string'
        ? sub.latest_invoice
        : sub.latest_invoice.id
    }
  } catch {
    // 取得できなければ保存済みinvoiceで試みる
  }
  if (!invoiceId) return false

  const invoice = await stripe.invoices.retrieve(invoiceId)
  const paymentIntent = typeof invoice.payment_intent === 'string'
    ? invoice.payment_intent
    : invoice.payment_intent?.id
  if (!paymentIntent) return false // お試し中等で課金が無い

  try {
    await stripe.refunds.create(
      { payment_intent: paymentIntent },
      { idempotencyKey: `reject-refund-${listingId}` },
    )
    return true
  } catch (err) {
    // すでに返金済みなら成功として扱う
    if (err?.code === 'charge_already_refunded') return true
    throw err
  }
}

// 却下処理の本体。db / stripe / notify は注入可能（単体テスト用）。
// notify: async ({ type, listingId, companyName, jobTitle, areaLabel, reason }) => void
// 戻り値: { ok, action, refunded?, error? }
export async function rejectListing({ db, stripe, listingId, notify }) {
  const ref = db.collection('listingRequests').doc(listingId)
  const snap = await ref.get()
  if (!snap.exists) {
    return { ok: false, action: 'not_found', error: '申込が見つかりません' }
  }
  const listing = snap.data()
  const { action, reason } = decideRejectAction(listing)

  if (action === 'already_done') {
    return { ok: true, action, refunded: REFUNDED_PAYMENT_STATUSES.includes(listing.paymentStatus) }
  }

  if (action === 'manual_required') {
    await notifyFailure(notify, listingId, listing, reason)
    return { ok: false, action, error: reason }
  }

  let refunded = false
  try {
    if (action === 'cancel_and_refund' || action === 'cancel_only') {
      await cancelSubscriptionSafe(stripe, listing.stripeSubscriptionId, listingId)
    }
    if (action === 'cancel_and_refund') {
      refunded = await refundLatestInvoice(stripe, listing, listingId)
    }
  } catch (err) {
    console.error('却下時のStripe解約・返金に失敗しました', listingId, err)
    const message = `Stripeの解約・返金に失敗しました。statusは変更していません。手動確認が必要です（${err?.message || err}）`
    await notifyFailure(notify, listingId, listing, message)
    return { ok: false, action, error: message }
  }

  // Stripe処理が成功してからFirestoreを更新する
  const update = {
    status: 'rejected',
    rejectedAt: new Date(),
    // 却下時は有料枠を手放す
    slotReserved: false,
    slotReleasedAt: new Date(),
    slotReleaseReason: 'rejected',
  }
  if (refunded) {
    update.paymentStatus = 'refunded'
  } else if (action === 'cancel_only' || action === 'cancel_and_refund') {
    // 解約したが返金対象の課金が無かった場合
    update.paymentStatus = 'cancelled'
  }
  await ref.update(update)

  return { ok: true, action, refunded }
}

async function notifyFailure(notify, listingId, listing, reason) {
  if (!notify) return
  try {
    await notify({
      type: 'reject_failed',
      listingId,
      companyName: listing.companyName || '(不明)',
      jobTitle: listing.jobTitle,
      areaLabel: listing.areaId || listing.prefId || listing.regionId,
      reason,
    })
  } catch (err) {
    console.error('却下失敗のLINE通知に失敗しました', err)
  }
}
