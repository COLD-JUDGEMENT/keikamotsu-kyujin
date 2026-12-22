// lib/checkout.js
// Stripe Checkout セッションの組み立て（純粋関数・単体テスト対象）。
//
// 新課金ルール:
// - 申込時には課金しない。審査承認後に決済リンクを発行する。
// - お試しあり: 定期課金のみ、trial_end = 掲載開始月25日10:00 JST。
//   Checkout時点の請求は0円でカード登録のみ。初回請求は開始月25日（翌月分前払い）。
// - お試しなし: 掲載開始月分を一回払い明細で承認時に課金し、
//   定期課金は trial_end = 開始月25日から開始する（日割りなし）。
import { PAID_PLANS, firstBillingTimestamp, nextBillingDate } from './billing.js'

export const PLAN_PRICES = {
  area: { amount: 10000, label: '軽貨物求人.com エリア有料枠（月額）' },
  premium: { amount: 50000, label: '軽貨物求人.com トップ特別広告（月額・全国1社限定）' },
}
export const TAX_RATE = 0.1

// 決済リンクを発行してよい申込か。問題なければ null、あればエラーコード。
export function validateCheckoutTarget(listing) {
  if (!listing) return 'listing_not_found'
  if (!PAID_PLANS.includes(listing.plan)) return 'invalid_plan'
  if (listing.status !== 'approved') return 'not_approved'
  if (!['unpaid', 'payment_failed'].includes(listing.paymentStatus)) {
    return 'payment_not_unpaid'
  }
  if (!listing.listingStartDate) return 'start_date_not_set'
  return null
}

function recurringItem(planInfo) {
  return {
    price_data: {
      currency: 'jpy',
      product_data: { name: planInfo.label },
      unit_amount: planInfo.amount,
      recurring: { interval: 'month' },
    },
    quantity: 1,
  }
}

function recurringTaxItem(planInfo) {
  return {
    price_data: {
      currency: 'jpy',
      product_data: { name: '消費税（10%）' },
      unit_amount: Math.round(planInfo.amount * TAX_RATE),
      recurring: { interval: 'month' },
    },
    quantity: 1,
  }
}

function oneTimeItem(planInfo, suffix) {
  return {
    price_data: {
      currency: 'jpy',
      product_data: { name: `${planInfo.label}${suffix}` },
      unit_amount: planInfo.amount,
    },
    quantity: 1,
  }
}

function oneTimeTaxItem(planInfo) {
  return {
    price_data: {
      currency: 'jpy',
      product_data: { name: '消費税（10%）' },
      unit_amount: Math.round(planInfo.amount * TAX_RATE),
    },
    quantity: 1,
  }
}

// listing: 承認済み申込、origin: 戻り先origin
export function buildCheckoutParams(listing, listingId, origin, now = new Date()) {
  const planInfo = PLAN_PRICES[listing.plan]
  const trial = listing.trialEligible === true
  let trialEnd = firstBillingTimestamp(listing.listingStartDate)
  // 決済手続きが開始月25日を過ぎた場合は、次に来る25日を定期課金の開始にする
  // （trial_end が過去だとStripeが受け付けないため。請求日のずれは要運営確認）
  if (!trialEnd || trialEnd * 1000 <= now.getTime()) {
    trialEnd = Math.floor(nextBillingDate(now).getTime() / 1000)
  }

  const lineItems = trial
    ? [recurringItem(planInfo), recurringTaxItem(planInfo)]
    : [
        oneTimeItem(planInfo, '（掲載開始月分）'),
        oneTimeTaxItem(planInfo),
        recurringItem(planInfo),
        recurringTaxItem(planInfo),
      ]

  return {
    mode: 'subscription',
    payment_method_types: ['card'],
    customer_email: listing.email || undefined,
    line_items: lineItems,
    subscription_data: {
      trial_end: trialEnd,
      metadata: { listingId, plan: listing.plan, trial: trial ? 'true' : 'false' },
    },
    metadata: {
      listingId,
      plan: listing.plan,
      companyName: listing.companyName || '',
      trial: trial ? 'true' : 'false',
      listingStartDate: listing.listingStartDate || '',
    },
    success_url: `${origin}/?payment=success&listingId=${encodeURIComponent(listingId)}`,
    cancel_url: `${origin}/?payment=cancelled&listingId=${encodeURIComponent(listingId)}`,
  }
}
