// test/stats.test.js
// 計測（第5段階）の単体テスト
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  validateTrackEvent, parseTrackBody, isBotUserAgent,
  createRateLimiter, rateLimitKey,
  jstDateKey, jstHour, statsDocId, hourlyField,
  parseMonthKey, previousMonth, statsDocIdsForMonth, summarizeMonth,
} from '../lib/stats.js'
import { jstDate } from '../lib/billing.js'

test('validateTrackEvent: 正常系と不正種別・不正ID', () => {
  assert.equal(validateTrackEvent({ listingId: 'abc123', type: 'detail_view' }), null)
  assert.equal(validateTrackEvent({ listingId: 'abc123', type: 'phone_click' }), null)
  assert.equal(validateTrackEvent({ listingId: 'abc123', type: 'click' }), 'invalid_event_type')
  assert.equal(validateTrackEvent({ listingId: '../etc', type: 'detail_view' }), 'invalid_listing_id')
  assert.equal(validateTrackEvent({ listingId: '', type: 'detail_view' }), 'invalid_listing_id')
  assert.equal(validateTrackEvent({ type: 'detail_view' }), 'invalid_listing_id')
  assert.equal(validateTrackEvent(null), 'invalid_event')
})

test('parseTrackBody: 単体・バッチ・重複除去・上限', () => {
  assert.deepEqual(
    parseTrackBody({ listingId: 'a1', type: 'mail_click' }),
    { events: [{ listingId: 'a1', type: 'mail_click' }] },
  )
  const batch = parseTrackBody({ events: [
    { listingId: 'a1', type: 'list_view' },
    { listingId: 'a1', type: 'list_view' },
    { listingId: 'b2', type: 'list_view' },
  ] })
  assert.equal(batch.events.length, 2)
  assert.equal(parseTrackBody({ events: [] }).error, 'empty_events')
  assert.equal(parseTrackBody(null).error, 'invalid_body')
  assert.equal(
    parseTrackBody({ events: Array.from({ length: 21 }, (_, i) => ({ listingId: `id${i}`, type: 'list_view' })) }).error,
    'too_many_events',
  )
  assert.equal(
    parseTrackBody({ events: [{ listingId: 'a1', type: 'bad' }] }).error,
    'invalid_event_type',
  )
})

test('isBotUserAgent: ボット・スクリプト・UA無しを弾く', () => {
  assert.equal(isBotUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15'), false)
  assert.equal(isBotUserAgent('Mozilla/5.0 (compatible; Googlebot/2.1)'), true)
  assert.equal(isBotUserAgent('curl/8.0.1'), true)
  assert.equal(isBotUserAgent('python-requests/2.31'), true)
  assert.equal(isBotUserAgent(''), true)
  assert.equal(isBotUserAgent(undefined), true)
})

test('レート制限: 同一キーは30秒に1回、別キー・時間経過は許可', () => {
  const limiter = createRateLimiter({ windowMs: 30 * 1000, max: 1 })
  const t0 = 1_000_000
  assert.equal(limiter.allow('k1', t0), true)
  assert.equal(limiter.allow('k1', t0 + 1000), false)
  assert.equal(limiter.allow('k2', t0 + 1000), true)
  assert.equal(limiter.allow('k1', t0 + 31 * 1000), true)
})

test('rateLimitKey: IP生値を含まず、日付・求人・種別で変わる', () => {
  const date = jstDate(2026, 12, 22, 12)
  const key = rateLimitKey({ ip: '203.0.113.1', listingId: 'a1', type: 'phone_click', date })
  assert.equal(key.includes('203.0.113.1'), false)
  assert.notEqual(key, rateLimitKey({ ip: '203.0.113.1', listingId: 'a1', type: 'mail_click', date }))
  assert.notEqual(key, rateLimitKey({ ip: '203.0.113.1', listingId: 'a1', type: 'phone_click', date: jstDate(2026, 12, 23, 12) }))
})

test('JST日付・時刻とドキュメントID', () => {
  // UTC 2026-12-22T16:30Z は JST 2026-12-23 01:30
  const d = new Date('2026-12-22T16:30:00Z')
  assert.equal(jstDateKey(d), '2026-12-23')
  assert.equal(jstHour(d), 1)
  assert.equal(statsDocId('abc123', '2026-12-23'), 'abc123_20261223')
  assert.equal(hourlyField(9, 'detailViews'), 'hour_09_detailViews')
})

test('月キー: 解析・前月・ドキュメントID一覧', () => {
  assert.deepEqual(parseMonthKey('2026-12'), { year: 2026, month: 12 })
  assert.equal(parseMonthKey('2026-13'), null)
  assert.equal(parseMonthKey('2026/12'), null)
  assert.deepEqual(previousMonth(2027, 1), { year: 2026, month: 12 })
  assert.deepEqual(previousMonth(2026, 12), { year: 2026, month: 11 })
  const feb = statsDocIdsForMonth('a1', 2027, 2)
  assert.equal(feb.length, 28)
  assert.equal(feb[0], 'a1_20270201')
  assert.equal(feb[27], 'a1_20270228')
})

test('summarizeMonth: 日別・合計・電話メール内訳・時間帯別', () => {
  const docs = [
    {
      listingId: 'a1', date: '2026-11-01',
      listViews: 100, detailViews: 40, phoneClicks: 3, mailClicks: 1,
      hour_09_detailViews: 25, hour_20_detailViews: 15,
      hour_09_phoneClicks: 2, hour_20_phoneClicks: 1, hour_20_mailClicks: 1,
    },
    null, // 欠損日
    {
      listingId: 'a1', date: '2026-11-03',
      listViews: 50, detailViews: 10, phoneClicks: 1, mailClicks: 1,
      hour_09_detailViews: 10, hour_09_mailClicks: 1, hour_12_phoneClicks: 1,
    },
  ]
  const s = summarizeMonth(docs, 2026, 11)
  assert.equal(s.month, '2026-11')
  assert.equal(s.daily.length, 30)
  assert.deepEqual(s.daily[1], {
    date: '2026-11-02', listViews: 0, detailViews: 0,
    phoneClicks: 0, mailClicks: 0, contactClicks: 0,
  })
  assert.deepEqual(s.totals, {
    listViews: 150, detailViews: 50, phoneClicks: 4, mailClicks: 2, contactClicks: 6,
  })
  assert.equal(s.contact.phone, 4)
  assert.equal(s.contact.mail, 2)
  assert.equal(s.contact.total, 6)
  assert.ok(Math.abs(s.contact.phoneRate - 4 / 6) < 1e-9)
  assert.equal(s.hourly.length, 24)
  assert.equal(s.hourly[9].detailViews, 35)
  assert.equal(s.hourly[20].contactClicks, 2)
  assert.equal(s.hourly[0].detailViews, 0)
})

test('summarizeMonth: データ無し月は全て0、phoneRateはnull', () => {
  const s = summarizeMonth([], 2026, 12)
  assert.equal(s.daily.length, 31)
  assert.equal(s.totals.contactClicks, 0)
  assert.equal(s.contact.phoneRate, null)
})
