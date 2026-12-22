// lib/billing.js
// 新課金ルール（第3段階）の純粋ロジック。単体テスト対象。
//
// 確定ルール（2026-12-22 ユーザー確定 + DECISIONS D-012〜D-020）:
// - 承認完了が25日（JST）までなら翌月1日掲載開始、でなければ翌々月1日
// - 掲載開始月は無料お試し（1事業者1回、判定は電話番号かメールアドレスの一致）
// - 初回請求は掲載開始月の25日10:00 JST（翌月分の前払い）、以降毎月25日、日割りなし
// - お試し中の継続/解約の選択期限は開始月の24日23:59 JST、無選択は解約
// - お試しなし（2件目以降・再申込）は承認時に掲載開始月分を課金
// - 有料枠は申込時に確保し、却下時・お試し中解約/無選択時・
//   承認されないまま申込月の翌月25日を過ぎたときに手放す
import crypto from 'crypto'

export const SLOT_CAPACITY = { premium: 1, area: 5 }
export const PAID_PLANS = ['area', 'premium']

const JST_OFFSET_MS = 9 * 60 * 60 * 1000

// Date を日本時間の年月日に分解する
export function jstParts(date) {
  const d = new Date(date.getTime() + JST_OFFSET_MS)
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
}

// JSTの日時を Date に変換する（month は1-12）
export function jstDate(year, month, day, hour = 0, minute = 0, second = 0) {
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second) - JST_OFFSET_MS)
}

function addMonths(year, month, delta) {
  const total = year * 12 + (month - 1) + delta
  return { year: Math.floor(total / 12), month: (total % 12) + 1 }
}

function pad(n) { return String(n).padStart(2, '0') }

// 承認完了日時から掲載開始日を決める。戻り値 'YYYY-MM-01'
export function listingStartDateFor(approvedAt) {
  const { year, month, day } = jstParts(approvedAt)
  const target = addMonths(year, month, day <= 25 ? 1 : 2)
  return `${target.year}-${pad(target.month)}-01`
}

// 'YYYY-MM-01' 形式の開始日から年月を取り出す
export function parseStartDate(startDate) {
  const m = /^(\d{4})-(\d{2})-01$/.exec(startDate || '')
  if (!m) return null
  return { year: Number(m[1]), month: Number(m[2]) }
}

// 初回請求日時（開始月の25日10:00 JST）。お試しありは trial_end、お試しなしは
// 定期課金の開始（trial_end）として使う。Unix秒で返す。
export function firstBillingTimestamp(startDate) {
  const p = parseStartDate(startDate)
  if (!p) return null
  return Math.floor(jstDate(p.year, p.month, 25, 10).getTime() / 1000)
}

// お試し中の継続/解約の選択期限（開始月の24日23:59:59 JST）の Date
export function trialChoiceDeadlineFor(startDate) {
  const p = parseStartDate(startDate)
  if (!p) return null
  return jstDate(p.year, p.month, 24, 23, 59, 59)
}

// 次回請求日（毎月25日10:00 JST）の目安。now より後の直近の25日。
export function nextBillingDate(from = new Date()) {
  const { year, month } = jstParts(from)
  let candidate = jstDate(year, month, 25, 10)
  if (candidate.getTime() <= from.getTime()) {
    const next = addMonths(year, month, 1)
    candidate = jstDate(next.year, next.month, 25, 10)
  }
  return candidate
}

// --- 有料枠 ---

// 枠の単位キー。トップ広告は全国1枠、エリア枠はエリアごと（無ければ都道府県ごと）
export function slotKeyFor(listing) {
  if (!listing) return null
  if (listing.plan === 'premium') return 'premium'
  if (listing.plan === 'area') {
    return listing.areaId ? `area:${listing.areaId}` : `pref:${listing.prefId}`
  }
  return null
}

// Firestore Timestamp / Date / 文字列を Date にそろえる
export function toDate(value) {
  if (!value) return null
  if (value instanceof Date) return value
  if (typeof value.toDate === 'function') return value.toDate()
  if (typeof value.seconds === 'number') return new Date(value.seconds * 1000)
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

// 承認されないまま枠を手放す期限: 申込月の翌月25日23:59:59 JST
export function pendingSlotReleaseDeadline(createdAt) {
  const created = toDate(createdAt)
  if (!created) return null
  const { year, month } = jstParts(created)
  const target = addMonths(year, month, 1)
  return jstDate(target.year, target.month, 25, 23, 59, 59)
}

// この申込が今、有料枠を1つふさいでいるか。
// 新データは slotReserved フラグで管理する。旧データ（フラグ無し）は
// 承認済み＋支払い済みのものだけを占有として数える（既存互換）。
export function isSlotActive(listing, now = new Date()) {
  if (!listing || !PAID_PLANS.includes(listing.plan)) return false
  if (listing.status === 'rejected' || listing.status === 'cancelled' || listing.status === 'stopped') {
    return false
  }
  if (listing.paymentStatus === 'refunded' || listing.paymentStatus === 'oversold_refund_pending' || listing.paymentStatus === 'cancelled') {
    return false
  }
  if (listing.slotReserved === true) {
    // 承認されないまま期限を過ぎた申込は、解放処理前でも占有として数えない
    if (listing.status === 'pending_review') {
      const deadline = pendingSlotReleaseDeadline(listing.createdAt)
      if (deadline && now.getTime() > deadline.getTime()) return false
    }
    return true
  }
  if (listing.slotReserved === false) return false
  // 旧データ互換
  return listing.status === 'approved' && listing.paymentStatus === 'paid'
}

// 候補リストの中で、target と同じ枠をふさいでいる件数（自分自身は除く）
export function countActiveSlots(listings, target, now = new Date()) {
  const key = slotKeyFor(target)
  if (!key) return 0
  return listings.filter(l =>
    l.id !== target.id &&
    slotKeyFor(l) === key &&
    isSlotActive(l, now)
  ).length
}

export function isSlotFull(listings, target, now = new Date()) {
  const capacity = SLOT_CAPACITY[target?.plan]
  if (!capacity) return false
  return countActiveSlots(listings, target, now) >= capacity
}

// --- お試し判定 ---

export function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '')
}

export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase()
}

// 同じ事業者か（電話番号かメールアドレスの一致。2026-12-22確定）
export function isSameBusiness(a, b) {
  if (!a || !b) return false
  const phoneA = normalizePhone(a.phone)
  const phoneB = normalizePhone(b.phone)
  if (phoneA && phoneB && phoneA === phoneB) return true
  const emailA = normalizeEmail(a.email)
  const emailB = normalizeEmail(b.email)
  return !!(emailA && emailB && emailA === emailB)
}

// 過去の申込が「お試しを使った／有料掲載した」ものか。
// 却下されただけの申込はお試しを消費しない。
export function hasUsedTrialOrPaid(listing) {
  if (!listing || !PAID_PLANS.includes(listing.plan)) return false
  if (listing.trialUsed === true) return true
  if (['paid', 'trialing', 'payment_failed'].includes(listing.paymentStatus)) return true
  // 旧データ: 承認済みの有料掲載は利用済みとして扱う
  if (listing.status === 'approved' && listing.paymentStatus === 'paid') return true
  // 解約済みでも一度有料掲載していたものは再申込でお試しなし
  if (listing.status === 'cancelled' && listing.stripeSubscriptionId) return true
  return false
}

// target がお試し対象か。existingListings は全申込（自分自身を含んでよい）
export function isTrialEligible(target, existingListings) {
  if (!target || !PAID_PLANS.includes(target.plan)) return false
  return !existingListings.some(l =>
    l.id !== target.id &&
    isSameBusiness(l, target) &&
    hasUsedTrialOrPaid(l)
  )
}

// --- 公開表示 ---

// 求職者向けに表示してよいか。
// 有料は支払い済み（paid）かお試し中（trialing）のみ。未払いは表示しない（監査#8）。
// 掲載開始日が未来のものは表示しない。開始日が無い旧データ・無料掲載は表示する。
export function isPublicListing(listing, now = new Date()) {
  if (!listing || listing.status !== 'approved') return false
  if (PAID_PLANS.includes(listing.plan)) {
    if (!['paid', 'trialing'].includes(listing.paymentStatus)) return false
  } else if (['refunded', 'oversold_refund_pending', 'cancelled'].includes(listing.paymentStatus)) {
    return false
  }
  if (listing.listingStartDate) {
    const p = parseStartDate(listing.listingStartDate)
    if (p && now.getTime() < jstDate(p.year, p.month, 1).getTime()) return false
  }
  return true
}

// --- 定期処理（cron）の判定 ---

// お試し中に継続を選ばず期限を過ぎたか（自動解約対象）
export function shouldAutoCancelTrial(listing, now = new Date()) {
  if (!listing || !PAID_PLANS.includes(listing.plan)) return false
  if (listing.status !== 'approved') return false
  if (listing.trialEligible !== true) return false
  if (listing.trialChoice === 'continue') return false
  if (!['trialing', 'unpaid'].includes(listing.paymentStatus)) return false
  const deadline = toDate(listing.trialChoiceDeadline) || trialChoiceDeadlineFor(listing.listingStartDate)
  if (!deadline) return false
  return now.getTime() > deadline.getTime()
}

// 承認されないまま期限を過ぎ、枠だけ解放すべきか
export function shouldReleasePendingSlot(listing, now = new Date()) {
  if (!listing || listing.slotReserved !== true) return false
  if (listing.status !== 'pending_review') return false
  const deadline = pendingSlotReleaseDeadline(listing.createdAt)
  return !!(deadline && now.getTime() > deadline.getTime())
}

// --- 同意（枠の解放条件を含む重要事項） ---

// 有料プランは利用規約同意に加え、重要事項（枠の確保・解放条件を含む）への
// チェックが必須。チェックが無ければ申込を受け付けない。
export function validateConsent(form) {
  if (!form || form.agreedTerms !== true) return 'consent_required'
  if (PAID_PLANS.includes(form.plan)) {
    if (form.agreedRules !== true) return 'consent_required'
    if (form.agreedSlotRelease !== true) return 'slot_release_consent_required'
  }
  return null
}

// --- マイページトークン ---

export function generateMypageToken() {
  return crypto.randomBytes(32).toString('base64url')
}

// トークンは平文保存せず SHA-256 ハッシュで保存・照合する
export function hashMypageToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex')
}
