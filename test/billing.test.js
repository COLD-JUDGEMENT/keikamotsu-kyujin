// test/billing.test.js
// 新課金ルール（第3段階）の単体テスト
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  listingStartDateFor, firstBillingTimestamp, trialChoiceDeadlineFor,
  jstDate, isSlotActive, isSlotFull, isTrialEligible, isSameBusiness,
  isPublicListing, shouldAutoCancelTrial, shouldReleasePendingSlot,
  validateConsent, generateMypageToken, hashMypageToken,
} from '../lib/billing.js'
import { buildCheckoutParams, validateCheckoutTarget } from '../lib/checkout.js'
import { handleMypageAction, mypageView } from '../lib/mypage.js'
import { runMaintenance } from '../lib/maintenance.js'

test('掲載開始日: 承認が25日までなら翌月1日、26日以降は翌々月1日（JST）', () => {
  assert.equal(listingStartDateFor(jstDate(2026, 12, 20, 12)), '2027-01-01')
  assert.equal(listingStartDateFor(jstDate(2026, 12, 25, 23, 59)), '2027-01-01')
  assert.equal(listingStartDateFor(jstDate(2026, 12, 26, 0, 0)), '2027-02-01')
  // UTCでは25日でもJSTで26日なら翌々月
  assert.equal(listingStartDateFor(new Date('2026-12-25T16:00:00Z')), '2027-02-01')
})

test('課金日計算: 初回請求は開始月25日10:00 JST、選択期限は開始月24日23:59', () => {
  const ts = firstBillingTimestamp('2027-01-01')
  assert.equal(new Date(ts * 1000).toISOString(), jstDate(2027, 1, 25, 10).toISOString())
  assert.equal(
    trialChoiceDeadlineFor('2027-01-01').toISOString(),
    jstDate(2027, 1, 24, 23, 59, 59).toISOString(),
  )
})

test('枠確保: 満枠判定と解放条件', () => {
  const now = jstDate(2026, 12, 22)
  const area = (id, extra = {}) => ({
    id, plan: 'area', areaId: 'tokyo_23', prefId: 'tokyo',
    status: 'pending_review', paymentStatus: 'unpaid', slotReserved: true,
    createdAt: jstDate(2026, 12, 10), ...extra,
  })
  const five = [1, 2, 3, 4, 5].map(i => area(`a${i}`))
  assert.equal(isSlotFull(five, area('new'), now), true)
  assert.equal(isSlotFull(five.slice(0, 4), area('new'), now), false)
  // 却下・解約済みは数えない
  assert.equal(isSlotActive(area('x', { status: 'rejected' }), now), false)
  assert.equal(isSlotActive(area('x', { status: 'cancelled', slotReserved: false }), now), false)
  // 承認されないまま申込月の翌月25日を過ぎたら占有として数えない
  const stale = area('stale', { createdAt: jstDate(2026, 10, 10) })
  assert.equal(isSlotActive(stale, jstDate(2026, 11, 25, 12)), true)
  assert.equal(isSlotActive(stale, jstDate(2026, 11, 26)), false)
  assert.equal(shouldReleasePendingSlot(stale, jstDate(2026, 11, 26)), true)
  // 旧データ互換: フラグ無しは承認済み支払い済みのみ占有
  const legacy = { id: 'old', plan: 'premium', status: 'approved', paymentStatus: 'paid' }
  assert.equal(isSlotActive(legacy, now), true)
  assert.equal(isSlotActive({ ...legacy, paymentStatus: 'unpaid' }, now), false)
  // トップ広告は全国1枠
  assert.equal(isSlotFull(
    [{ id: 'p1', plan: 'premium', status: 'approved', paymentStatus: 'trialing', slotReserved: true }],
    { id: 'p2', plan: 'premium' }, now,
  ), true)
})

test('お試し判定: 電話かメール一致で過去利用があれば対象外、却下のみは対象', () => {
  const target = { id: 'new', plan: 'area', phone: '090-1111-2222', email: 'a@example.com' }
  assert.equal(isSameBusiness(target, { phone: '09011112222', email: 'x@example.com' }), true)
  assert.equal(isSameBusiness(target, { phone: '080-9999-9999', email: 'A@example.com' }), true)
  assert.equal(isSameBusiness(target, { phone: '080-9999-9999', email: 'b@example.com' }), false)

  const used = { id: 'old', plan: 'area', phone: '09011112222', email: 'z@example.com', trialUsed: true, status: 'cancelled' }
  assert.equal(isTrialEligible(target, [used]), false)
  const rejectedOnly = { id: 'old2', plan: 'area', phone: '09011112222', email: 'z@example.com', status: 'rejected', paymentStatus: 'unpaid' }
  assert.equal(isTrialEligible(target, [rejectedOnly]), true)
  const other = { id: 'old3', plan: 'premium', phone: '070-0000-0000', email: 'c@example.com', trialUsed: true }
  assert.equal(isTrialEligible(target, [other]), true)
})

test('同意必須: 有料は枠解放条件へのチェックが無ければ申込不可', () => {
  assert.equal(validateConsent({ plan: 'free', agreedTerms: true }), null)
  assert.equal(
    validateConsent({ plan: 'area', agreedTerms: true, agreedRules: true }),
    'slot_release_consent_required',
  )
  assert.equal(
    validateConsent({ plan: 'area', agreedTerms: true, agreedRules: true, agreedSlotRelease: true }),
    null,
  )
  assert.equal(validateConsent({ plan: 'area', agreedTerms: false, agreedRules: true, agreedSlotRelease: true }), 'consent_required')
})

test('公開表示: 未払い有料と開始日前は非表示、お試し中は開始日以降表示', () => {
  const base = { status: 'approved', plan: 'area', listingStartDate: '2027-01-01' }
  assert.equal(isPublicListing({ ...base, paymentStatus: 'unpaid' }, jstDate(2027, 1, 5)), false)
  assert.equal(isPublicListing({ ...base, paymentStatus: 'trialing' }, jstDate(2026, 12, 31)), false)
  assert.equal(isPublicListing({ ...base, paymentStatus: 'trialing' }, jstDate(2027, 1, 1)), true)
  assert.equal(isPublicListing({ ...base, paymentStatus: 'paid' }, jstDate(2027, 2, 1)), true)
  assert.equal(isPublicListing({ status: 'approved', plan: 'free', paymentStatus: 'not_required' }, jstDate(2026, 12, 22)), true)
})

test('Checkout組み立て: お試しありは定期のみtrial_end開始月25日、お試しなしは開始月分を一回払い', () => {
  const now = jstDate(2026, 12, 22)
  const trialListing = {
    plan: 'area', email: 'a@example.com', companyName: 'テスト社',
    status: 'approved', paymentStatus: 'unpaid',
    listingStartDate: '2027-01-01', trialEligible: true,
  }
  const trialParams = buildCheckoutParams(trialListing, 'id1', 'https://example.com', now)
  assert.equal(trialParams.line_items.length, 2)
  assert.equal(trialParams.subscription_data.trial_end, firstBillingTimestamp('2027-01-01'))
  assert.equal(trialParams.metadata.trial, 'true')

  const paidParams = buildCheckoutParams({ ...trialListing, trialEligible: false }, 'id1', 'https://example.com', now)
  assert.equal(paidParams.line_items.length, 4)
  // 一回払い（開始月分）には recurring が無い
  assert.equal(paidParams.line_items[0].price_data.recurring, undefined)
  assert.equal(paidParams.line_items[0].price_data.unit_amount, 10000)
  assert.ok(paidParams.line_items[2].price_data.recurring)

  // 承認前・支払い済みには発行しない
  assert.equal(validateCheckoutTarget({ ...trialListing, status: 'pending_review' }), 'not_approved')
  assert.equal(validateCheckoutTarget({ ...trialListing, paymentStatus: 'paid' }), 'payment_not_unpaid')
  assert.equal(validateCheckoutTarget(trialListing), null)
})

test('お試し無選択の自動解約判定', () => {
  const listing = {
    plan: 'area', status: 'approved', trialEligible: true, trialChoice: null,
    paymentStatus: 'trialing', listingStartDate: '2027-01-01',
    trialChoiceDeadline: trialChoiceDeadlineFor('2027-01-01'),
  }
  assert.equal(shouldAutoCancelTrial(listing, jstDate(2027, 1, 24, 12)), false)
  assert.equal(shouldAutoCancelTrial(listing, jstDate(2027, 1, 25, 0, 1)), true)
  assert.equal(shouldAutoCancelTrial({ ...listing, trialChoice: 'continue' }, jstDate(2027, 1, 25)), false)
  assert.equal(shouldAutoCancelTrial({ ...listing, paymentStatus: 'paid' }, jstDate(2027, 1, 25)), false)
})

// --- マイページ・定期処理のモック ---
function mockDb(listings) {
  const store = new Map(listings.map(l => [l.id, { ...l }]))
  return {
    store,
    collection() {
      return {
        doc(id) {
          return {
            async get() {
              const data = store.get(id)
              return { exists: !!data, data: () => data }
            },
            async update(update) { Object.assign(store.get(id), update) },
          }
        },
        async get() {
          return {
            docs: [...store.entries()].map(([id, data]) => ({
              id,
              data: () => data,
              ref: { async update(update) { Object.assign(store.get(id), update) } },
            })),
          }
        },
      }
    },
  }
}

test('マイページ解約: 2段階確認必須、Stripe解約後に枠解放', async () => {
  const listing = {
    id: 'l1', plan: 'area', status: 'approved', paymentStatus: 'paid',
    companyName: 'テスト社', stripeSubscriptionId: 'sub_1', slotReserved: true,
  }
  const db = mockDb([listing])
  let cancelled = null
  const stripe = { subscriptions: { cancel: async (id) => { cancelled = id } } }

  const noConfirm = await handleMypageAction({
    db, stripe, listingId: 'l1', listing, action: 'cancel', body: { confirmStop: true },
  })
  assert.equal(noConfirm.ok, false)
  assert.equal(db.store.get('l1').status, 'approved')

  const ok = await handleMypageAction({
    db, stripe, listingId: 'l1', listing, action: 'cancel',
    body: { confirmStop: true, confirmNoRefund: true, consentVersion: '2026-12-22-1' },
  })
  assert.equal(ok.ok, true)
  assert.equal(cancelled, 'sub_1')
  assert.equal(db.store.get('l1').status, 'cancelled')
  assert.equal(db.store.get('l1').slotReserved, false)
  assert.equal(db.store.get('l1').cancelConsentVersion, '2026-12-22-1')
})

test('マイページ: 継続選択と無料停止、表示データ', async () => {
  const trial = {
    id: 'l2', plan: 'area', status: 'approved', paymentStatus: 'trialing',
    trialEligible: true, listingStartDate: '2027-01-01',
    trialChoiceDeadline: trialChoiceDeadlineFor('2027-01-01'),
  }
  const db = mockDb([trial, { id: 'l3', plan: 'free', status: 'approved', paymentStatus: 'not_required' }])
  const cont = await handleMypageAction({
    db, stripe: null, listingId: 'l2', listing: trial,
    action: 'choose_continue', now: jstDate(2027, 1, 10),
  })
  assert.equal(cont.ok, true)
  assert.equal(db.store.get('l2').trialChoice, 'continue')

  const late = await handleMypageAction({
    db, stripe: null, listingId: 'l2', listing: trial,
    action: 'choose_continue', now: jstDate(2027, 1, 25),
  })
  assert.equal(late.ok, false)

  const stop = await handleMypageAction({
    db, stripe: null, listingId: 'l3',
    listing: db.store.get('l3'), action: 'stop_free',
  })
  assert.equal(stop.ok, true)
  assert.equal(db.store.get('l3').status, 'stopped')

  const view = mypageView(trial, jstDate(2027, 1, 10))
  assert.equal(view.nextBillingDate, jstDate(2027, 1, 25, 10).toISOString())
})

test('定期処理: 無選択お試しの自動解約と期限切れ枠解放', async () => {
  const db = mockDb([
    {
      id: 't1', plan: 'area', status: 'approved', paymentStatus: 'trialing',
      trialEligible: true, trialChoice: null, listingStartDate: '2027-01-01',
      trialChoiceDeadline: trialChoiceDeadlineFor('2027-01-01'),
      stripeSubscriptionId: 'sub_t1', slotReserved: true, companyName: 'A社',
    },
    {
      id: 'p1', plan: 'area', status: 'pending_review', paymentStatus: 'unpaid',
      slotReserved: true, createdAt: jstDate(2026, 11, 10), companyName: 'B社',
    },
    {
      id: 'k1', plan: 'area', status: 'approved', paymentStatus: 'paid',
      trialEligible: true, trialChoice: 'continue', slotReserved: true, companyName: 'C社',
    },
  ])
  const cancelled = []
  const stripe = { subscriptions: { cancel: async (id) => { cancelled.push(id) } } }
  const result = await runMaintenance({ db, stripe, now: jstDate(2027, 1, 25, 0, 30) })
  assert.equal(result.trialCancelled, 1)
  assert.deepEqual(cancelled, ['sub_t1'])
  assert.equal(db.store.get('t1').status, 'cancelled')
  assert.equal(db.store.get('t1').slotReserved, false)
  assert.equal(db.store.get('p1').slotReserved, false)
  assert.equal(db.store.get('p1').slotReleaseReason, 'pending_expired')
  assert.equal(db.store.get('k1').status, 'approved')
  assert.equal(result.errors.length, 0)
})

test('マイページトークン: 推測困難な長さで、ハッシュは平文と異なる', () => {
  const token = generateMypageToken()
  assert.ok(token.length >= 40)
  assert.notEqual(hashMypageToken(token), token)
  assert.equal(hashMypageToken(token), hashMypageToken(token))
})
