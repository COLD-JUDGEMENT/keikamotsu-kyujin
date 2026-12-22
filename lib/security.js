// lib/security.js
// API関数の検証ロジック（純粋関数）。単体テスト対象。
import crypto from 'crypto'

// 文字列の定数時間比較。長さが違う・文字列でない場合は false。
export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

// 内部API（notify-line等）の認証。
// INTERNAL_API_SECRET が未設定の場合は安全側に倒して常に拒否する（fail closed）。
// 本番反映前に Vercel 環境変数 INTERNAL_API_SECRET の設定が必須。
export function isInternalAuthorized(headers, env = process.env) {
  const secret = env.INTERNAL_API_SECRET
  if (!secret) return false
  return timingSafeEqualStr(headers?.['x-internal-secret'], secret)
}

// 内部API呼び出し用のヘッダ。シークレット未設定時は空（呼び出し先で拒否される）。
export function internalHeaders(env = process.env) {
  return env.INTERNAL_API_SECRET
    ? { 'x-internal-secret': env.INTERNAL_API_SECRET }
    : {}
}

// LINE postback の操作者が運営者本人か。LINE_TARGET_USER_ID 未設定時は拒否。
export function isLineOperator(event, env = process.env) {
  const target = env.LINE_TARGET_USER_ID
  if (!target) return false
  return timingSafeEqualStr(event?.source?.userId, target)
}

// Stripe Checkout 発行前の申込検証。
// listing: Firestoreの申込データ（無ければ null）、plan: リクエストされたプラン
// 戻り値: 問題なければ null、あればエラーコード文字列
export function validateCheckoutListing(listing, plan) {
  if (!listing) return 'listing_not_found'
  if (listing.plan !== plan) return 'plan_mismatch'
  if (listing.paymentStatus !== 'unpaid') return 'payment_not_unpaid'
  return null
}

// --- 掲載申込フォームの検証 ---
export const VALID_PLANS = ['free', 'area', 'premium']

// 文字列フィールドの上限（文字数）。フォームの実態より十分大きく、
// 巨大データ保存だけを防ぐ値にしている。
const STRING_LIMITS = {
  companyName: 200,
  companyAddress: 300,
  contactName: 100,
  phone: 30,
  email: 254,
  businessDescription: 2000,
  regionId: 40,
  prefId: 40,
  areaId: 40,
  jobTitle: 200,
  jobTypeOther: 200,
  vehicleCondition: 100,
  vehicleConditionDetail: 1000,
  payRate: 200,
  monthlyIncomeExample: 500,
  dailyGuarantee: 500,
  paymentTermsOther: 500,
  hasRoyalty: 100,
  invoiceRequired: 100,
  workLocation: 500,
  jobDescription: 5000,
  benefits: 3000,
  qualifications: 3000,
  requirements: 3000,
  termsVersion: 50,
  rulesVersion: 50,
}

// 配列フィールド: 要素数上限と各要素の文字数上限
const ARRAY_LIMITS = {
  jobTypes: { maxItems: 20, maxLength: 50 },
  paymentTermsList: { maxItems: 20, maxLength: 50 },
  workDays: { maxItems: 20, maxLength: 50 },
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// 戻り値: 問題なければ null、あればエラーコード文字列
export function validateListingForm(form) {
  if (!form || typeof form !== 'object') return 'invalid_form'
  if (!VALID_PLANS.includes(form.plan)) return 'invalid_plan'

  for (const [field, limit] of Object.entries(STRING_LIMITS)) {
    const value = form[field]
    if (value === undefined || value === null || value === '') continue
    if (typeof value !== 'string') return `invalid_type:${field}`
    if (value.length > limit) return `too_long:${field}`
  }

  for (const [field, { maxItems, maxLength }] of Object.entries(ARRAY_LIMITS)) {
    const value = form[field]
    if (value === undefined || value === null) continue
    if (!Array.isArray(value)) return `invalid_type:${field}`
    if (value.length > maxItems) return `too_many:${field}`
    for (const item of value) {
      if (typeof item !== 'string' || item.length > maxLength) {
        return `invalid_item:${field}`
      }
    }
  }

  if (typeof form.companyName !== 'string' || !form.companyName.trim()) {
    return 'company_required'
  }
  if (typeof form.email !== 'string' || !EMAIL_PATTERN.test(form.email)) {
    return 'invalid_email'
  }
  return null
}
