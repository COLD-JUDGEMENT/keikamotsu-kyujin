// api/stripe-webhook.js
// Stripeからの決済完了通知（Webhook）を受け取り、Firestoreの該当申込の
// paymentStatus を 'unpaid' → 'paid' に更新するサーバーレス関数。
//
// 【重複登録防止】
// 有料枠（トップ特別広告=全国1社、エリア有料枠=各エリア5社）は、申込〜決済完了までの間に
// 複数社が同時に手続きを進める可能性がある。決済が確定するこのタイミングで、Firestore
// トランザクションを使って「他に支払い済みの件数」を数え直し、枠が既に埋まっていた場合は
// 自動的にStripe側を返金・サブスクリプション解約し、LINEでT2yに通知する。
//
// 【2026-11-21 修正】
// 枠を数えるとき、却下（status: 'rejected'）された申込は数えない。
// （管理画面で却下しても paymentStatus は 'paid' のままなので、それまでは却下済みの申込が
//   枠をふさいでいるものとして数えられ、新しい申込が満枠扱いで自動返金されていた）
//
// 必要なVercel環境変数：
//   STRIPE_SECRET_KEY            … create-checkout-session.jsと共通
//   STRIPE_WEBHOOK_SECRET        … Stripeダッシュボード「開発者」→「Webhook」→
//                                   対象エンドポイントの「署名シークレット」（whsec_...）
//   FIREBASE_SERVICE_ACCOUNT_KEY … 既存のFirebase Admin用サービスアカウントキー（line-webhook.jsと共通）
//
// StripeダッシュボードでのWebhookエンドポイント設定：
//   URL: https://keikamotsu-kyujin.vercel.app/api/stripe-webhook
//   購読するイベント: checkout.session.completed / invoice.payment_failed /
//                     customer.subscription.deleted / charge.refunded
//
// 新課金ルール（第3段階）:
// - 決済リンクは承認後に発行。お試しありは Checkout 時点で請求0円（カード登録のみ）で
//   paymentStatus='trialing'、初回請求は掲載開始月25日（trial_end 設定済み）。
// - お試しなしは掲載開始月分を一回払いで課金し paymentStatus='paid'。
// - 枠は申込時に確保済みのため、満枠チェックは安全装置として残す。
//
import Stripe from 'stripe'
import { initializeApp, cert, getApps } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { internalHeaders } from '../lib/security.js'
import { countActiveSlots } from '../lib/billing.js'

// 各プランの上限枠数（PROJECT_CONTEXT.md 5章の料金体系と一致させること）
const CAPACITY = { premium: 1, area: 5 }

// Vercelの自動bodyパースを無効化し、署名検証に必要な「生のリクエストボディ」を扱えるようにする
export const config = {
  api: {
    bodyParser: false,
  },
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function getDb() {
  if (getApps().length === 0) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY)
    initializeApp({ credential: cert(serviceAccount) })
  }
  return getFirestore()
}

// トランザクション内で「この申込を支払い済みにしてよいか」を枠数付きで判定し、Firestoreを更新する。
// StripeのID（customer/subscription/invoice）もここで保存する（却下時の解約・返金に必要）。
// paymentStatusの遷移は一方向に制限する: 返金済み（refunded / oversold_refund_pending）や
// 却下済みの申込にWebhookが再送されても paid に戻さない（冪等性）。
// 戻り値: { oversold: boolean, alreadyProcessed?: boolean, listing: object }
async function finalizePaidListing(db, listingId, stripeIds = {}, isTrial = false) {
  const idFields = {}
  if (stripeIds.customerId) idFields.stripeCustomerId = stripeIds.customerId
  if (stripeIds.subscriptionId) idFields.stripeSubscriptionId = stripeIds.subscriptionId
  if (stripeIds.invoiceId) idFields.stripeInvoiceId = stripeIds.invoiceId
  if (stripeIds.paymentIntentId) idFields.stripePaymentIntentId = stripeIds.paymentIntentId
  return db.runTransaction(async (tx) => {
    const listingRef = db.collection('listingRequests').doc(listingId)
    const listingSnap = await tx.get(listingRef)
    if (!listingSnap.exists) {
      throw new Error(`listingRequests/${listingId} が見つかりません`)
    }
    const listing = listingSnap.data()

    // すでに返金済み・却下済みなら状態を戻さない（IDだけ補完する）
    if (
      listing.paymentStatus === 'refunded' ||
      listing.paymentStatus === 'oversold_refund_pending' ||
      listing.status === 'rejected'
    ) {
      if (Object.keys(idFields).length > 0) tx.update(listingRef, idFields)
      return { oversold: false, alreadyProcessed: true, listing }
    }
    // 同じサブスクリプションで支払い済みなら再送として扱う
    if (
      listing.paymentStatus === 'paid' &&
      stripeIds.subscriptionId &&
      listing.stripeSubscriptionId === stripeIds.subscriptionId
    ) {
      if (Object.keys(idFields).length > 0) tx.update(listingRef, idFields)
      return { oversold: false, alreadyProcessed: true, listing }
    }

    const capacity = CAPACITY[listing.plan]

    const nextPaymentStatus = isTrial ? 'trialing' : 'paid'
    // 上限のないプラン（free等）はそのまま確定する
    if (!capacity) {
      tx.update(listingRef, { paymentStatus: nextPaymentStatus, ...idFields })
      return { oversold: false, listing }
    }

    // 安全装置: 申込時に枠を確保済みのはずだが、旧データや競合に備えて数え直す。
    // 自分が枠を確保済みなら、他が上限に達していても自分の枠は有効。
    const existingSnap = await tx.get(
      db.collection('listingRequests').where('plan', '==', listing.plan)
    )
    const others = existingSnap.docs.map(d => ({ id: d.id, ...d.data() }))
    const otherPaidCount = countActiveSlots(others, { id: listingId, ...listing })

    if (listing.slotReserved !== true && otherPaidCount >= capacity) {
      // 既に枠が埋まっている＝この申込は決済タイミングが重なった重複分。返金対象としてマークする
      // 返金対象にすると同時に、掲載の状態も「却下」にする。
      // （申込直後にLINEで承認済みになっていても、満枠と分かった時点で承認を取り消し、広告として表示されないようにするため）
      tx.update(listingRef, { paymentStatus: 'oversold_refund_pending', status: 'rejected', slotReserved: false, slotReleasedAt: new Date(), slotReleaseReason: 'oversold', ...idFields })
      return { oversold: true, listing }
    }

    tx.update(listingRef, { paymentStatus: nextPaymentStatus, slotReserved: true, ...idFields })
    return { oversold: false, listing }
  })
}

// StripeのIDから申込を探す（invoice / subscription / charge イベント用）
async function findListingByStripeField(db, field, value) {
  if (!value) return null
  const snap = await db.collection('listingRequests').where(field, '==', value).limit(1).get()
  if (snap.empty) return null
  return { id: snap.docs[0].id, ref: snap.docs[0].ref, ...snap.docs[0].data() }
}

// invoice.payment_failed / customer.subscription.deleted / charge.refunded の同期
async function syncStripeEvent(db, event, req) {
  const obj = event.data.object
  let listing = null
  if (event.type === 'invoice.payment_failed') {
    const subId = typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id
    listing = await findListingByStripeField(db, 'stripeSubscriptionId', subId)
    if (!listing) return
    if (['refunded', 'oversold_refund_pending', 'cancelled'].includes(listing.paymentStatus)) return
    await listing.ref.update({ paymentStatus: 'payment_failed', stripeInvoiceId: obj.id })
    await sendLineNotification(req, {
      type: 'payment_failed',
      listingId: listing.id,
      companyName: listing.companyName,
      jobTitle: listing.jobTitle,
      areaLabel: listing.areaId || listing.prefId || listing.regionId,
      reason: 'Stripeの自動請求が失敗しました。カード情報の確認が必要です',
    })
    return
  }
  if (event.type === 'customer.subscription.deleted') {
    listing = await findListingByStripeField(db, 'stripeSubscriptionId', obj.id)
    if (!listing) return
    // 却下済み・返金済みは状態を戻さない
    if (listing.status === 'rejected' || listing.paymentStatus === 'refunded' || listing.paymentStatus === 'oversold_refund_pending') return
    await listing.ref.update({
      status: listing.status === 'approved' ? 'cancelled' : listing.status,
      paymentStatus: 'cancelled',
      cancelledAt: new Date(),
      slotReserved: false,
      slotReleasedAt: new Date(),
      slotReleaseReason: 'subscription_deleted',
    })
    return
  }
  if (event.type === 'charge.refunded') {
    const piId = typeof obj.payment_intent === 'string' ? obj.payment_intent : obj.payment_intent?.id
    listing = await findListingByStripeField(db, 'stripePaymentIntentId', piId)
    if (!listing) {
      const customerId = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id
      listing = await findListingByStripeField(db, 'stripeCustomerId', customerId)
    }
    if (!listing) return
    if (listing.paymentStatus === 'refunded' || listing.paymentStatus === 'oversold_refund_pending') return
    await listing.ref.update({
      paymentStatus: 'refunded',
      slotReserved: false,
      slotReleasedAt: new Date(),
      slotReleaseReason: 'refunded',
    })
  }
}

// notify-line.js を叩いてLINE通知を送る
async function sendLineNotification(req, payload) {
  try {
    const baseUrl = `https://${req.headers['x-forwarded-host'] || req.headers.host}`
    await fetch(`${baseUrl}/api/notify-line`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...internalHeaders() },
      body: JSON.stringify(payload),
    })
  } catch (err) {
    console.error('LINE通知の呼び出しでエラーが発生しました', err)
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).send('Method Not Allowed')
  }

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)
  const rawBody = await readRawBody(req)
  const signature = req.headers['stripe-signature']

  let event
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, process.env.STRIPE_WEBHOOK_SECRET)
  } catch (err) {
    console.error('Stripe Webhook署名の検証に失敗しました', err.message)
    return res.status(400).send(`Webhook Error: ${err.message}`)
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object
    const listingId = session.metadata?.listingId

    if (!listingId) {
      console.error('Stripe Webhook: metadataにlistingIdがありません', session.id)
      return res.status(200).json({ received: true })
    }

    try {
      const db = getDb()

      // 処理済みイベントの再送はスキップする（記録は処理成功後に行う。
      // 途中で落ちた場合は再送で再処理され、finalize側のガードが二重処理を防ぐ）
      const eventRef = db.collection('stripeEvents').doc(event.id)
      const eventSnap = await eventRef.get()
      if (eventSnap.exists) {
        return res.status(200).json({ received: true, duplicate: true })
      }

      const isTrial = session.metadata?.trial === 'true'
      const { oversold, alreadyProcessed, listing } = await finalizePaidListing(db, listingId, {
        customerId: typeof session.customer === 'string' ? session.customer : session.customer?.id,
        subscriptionId: typeof session.subscription === 'string' ? session.subscription : session.subscription?.id,
        invoiceId: typeof session.invoice === 'string' ? session.invoice : session.invoice?.id,
        paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id,
      }, isTrial)

      if (alreadyProcessed) {
        await eventRef.set({ type: event.type, listingId, processedAt: new Date() })
        return res.status(200).json({ received: true, duplicate: true })
      }

      // 請求日（毎月25日）はCheckout作成時の trial_end で設定済みのため、
      // ここでの付け替えは行わない（旧方式の二重請求を避ける）。

      if (oversold) {
        console.warn('満枠のため返金処理を行います:', listingId)
        // このセッションで発生した課金を取り消す（サブスクリプション解約＋直近請求分の返金）
        try {
          if (session.subscription) {
            await stripe.subscriptions.cancel(session.subscription, {}, { idempotencyKey: `oversold-cancel-${listingId}` })
          }
          if (session.invoice) {
            const invoice = await stripe.invoices.retrieve(session.invoice)
            if (invoice.payment_intent) {
              await stripe.refunds.create({ payment_intent: invoice.payment_intent }, { idempotencyKey: `oversold-refund-${listingId}` })
            }
          }
        } catch (refundErr) {
          console.error('返金処理に失敗しました。手動対応が必要です', refundErr)
        }

        await sendLineNotification(req, {
          type: 'oversold_refund',
          listingId,
          companyName: listing.companyName,
          jobTitle: listing.jobTitle,
          areaLabel: listing.areaId || listing.prefId || listing.regionId,
        })
      }

      await eventRef.set({ type: event.type, listingId, processedAt: new Date() })
    } catch (err) {
      console.error('Firestoreの更新に失敗しました', err)
      // Stripeにリトライしてもらうため500を返す
      return res.status(500).json({ error: 'firestore update failed' })
    }
  }

  if (['invoice.payment_failed', 'customer.subscription.deleted', 'charge.refunded'].includes(event.type)) {
    try {
      const db = getDb()
      const eventRef = db.collection('stripeEvents').doc(event.id)
      const eventSnap = await eventRef.get()
      if (eventSnap.exists) {
        return res.status(200).json({ received: true, duplicate: true })
      }
      await syncStripeEvent(db, event, req)
      await eventRef.set({ type: event.type, processedAt: new Date() })
    } catch (err) {
      console.error('Stripeイベントの同期に失敗しました', event.type, err)
      return res.status(500).json({ error: 'sync failed' })
    }
  }

  return res.status(200).json({ received: true })
}
