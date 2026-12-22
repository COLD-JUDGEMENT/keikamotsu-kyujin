// lib/stats.js
// 計測（第5段階）の純粋ロジック。単体テスト対象。
//
// 有料顧客向け月次報告書（月末・グラフ付き）の土台として、
// 求人ごとの「一覧表示 / 詳細閲覧 / 電話クリック / メールクリック」を
// 日別に集計する。個人情報は保存しない（IP・UA等の生保存禁止）。
// 重複抑制はクライアント側（同一セッション短時間）と、サーバー側の
// メモリ内レート制限（ハッシュ化キーのみ・保存なし）で行う。
//
// 保存先: Firestore listingStats/{listingId}_{yyyymmdd}（JSTの日付）
//   { listingId, date: 'YYYY-MM-DD',
//     listViews, detailViews, phoneClicks, mailClicks,
//     hour_00_listViews, hour_09_detailViews, ... （時間帯別・フラット）,
//     updatedAt }
// クライアントからの直接読み書きは想定しない（サーバー経由のみ）。
// Firestoreルール未確認のため、ルール側で listingStats を
// クライアント不可にする必要がある（報告参照）。
import crypto from 'crypto'
import { jstParts } from './billing.js'

export const EVENT_TYPES = ['list_view', 'detail_view', 'phone_click', 'mail_click']

// イベント種別 → 集計フィールド名
export const EVENT_FIELDS = {
  list_view: 'listViews',
  detail_view: 'detailViews',
  phone_click: 'phoneClicks',
  mail_click: 'mailClicks',
}
export const STAT_FIELDS = Object.values(EVENT_FIELDS)

// 1リクエストで受け付けるイベント数の上限（一覧表示のバッチ送信想定）
export const MAX_EVENTS_PER_REQUEST = 20

// Firestoreの自動ID等を想定した listingId の形式（パス区切り等を弾く）
const LISTING_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

function pad(n) { return String(n).padStart(2, '0') }

// --- 日付・時刻（JST） ---

// JSTの日付キー 'YYYY-MM-DD'
export function jstDateKey(date = new Date()) {
  const { year, month, day } = jstParts(date)
  return `${year}-${pad(month)}-${pad(day)}`
}

// JSTの時（0-23）
export function jstHour(date = new Date()) {
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).getUTCHours()
}

// 日別集計ドキュメントID: {listingId}_{yyyymmdd}
export function statsDocId(listingId, dateKey) {
  return `${listingId}_${String(dateKey).replace(/-/g, '')}`
}

// 時間帯別カウンタのフィールド名（例: hour_09_detailViews）
export function hourlyField(hour, field) {
  return `hour_${pad(hour)}_${field}`
}

// --- イベント検証 ---

// 1イベントの検証。戻り値: 問題なければ null、あればエラーコード
export function validateTrackEvent(event) {
  if (!event || typeof event !== 'object') return 'invalid_event'
  if (typeof event.listingId !== 'string' || !LISTING_ID_PATTERN.test(event.listingId)) {
    return 'invalid_listing_id'
  }
  if (!EVENT_TYPES.includes(event.type)) return 'invalid_event_type'
  return null
}

// リクエストボディからイベント配列を取り出す。
// 単体 { listingId, type } とバッチ { events: [...] } の両方を受ける。
// 戻り値: { events } または { error }
export function parseTrackBody(body) {
  if (!body || typeof body !== 'object') return { error: 'invalid_body' }
  const raw = Array.isArray(body.events) ? body.events : [body]
  if (raw.length === 0) return { error: 'empty_events' }
  if (raw.length > MAX_EVENTS_PER_REQUEST) return { error: 'too_many_events' }
  const events = []
  const seen = new Set()
  for (const item of raw) {
    const err = validateTrackEvent(item)
    if (err) return { error: err }
    // 同一バッチ内の同一求人・同一種別は1回だけ数える
    const key = `${item.listingId}:${item.type}`
    if (seen.has(key)) continue
    seen.add(key)
    events.push({ listingId: item.listingId, type: item.type })
  }
  return { events }
}

// 明らかな自動アクセス（ボット・スクリプト）の軽い判定。
// UAが無い／既知のボット名を含む場合は数えない。
// 検索エンジンの巡回も求職者の閲覧ではないため除外してよい。
const BOT_UA_PATTERN = /bot|crawler|spider|headless|curl|wget|python-requests|python-urllib|go-http-client|okhttp|scrapy|phantom|puppeteer|playwright|lighthouse|pingdom|uptimerobot/i
export function isBotUserAgent(ua) {
  if (typeof ua !== 'string' || !ua.trim()) return true
  return BOT_UA_PATTERN.test(ua)
}

// --- レート制限（メモリ内のみ・保存なし） ---

// 同一キー（ハッシュ化したIP＋求人＋種別）からの短時間の連続を抑える。
// サーバーレスのインスタンス単位でしか効かないが、明らかな連打・
// 水増しスクリプトへの軽い歯止めとして使う。キーはハッシュのみ保持し、
// ウィンドウを過ぎたら破棄する（永続化しない）。
export function createRateLimiter({ windowMs = 30 * 1000, max = 1 } = {}) {
  const hits = new Map() // key -> [timestamp, ...]
  return {
    // 許可されれば true（記録する）、上限超過なら false
    allow(key, nowMs = Date.now()) {
      const cutoff = nowMs - windowMs
      const recent = (hits.get(key) || []).filter(t => t > cutoff)
      if (recent.length >= max) {
        hits.set(key, recent)
        return false
      }
      recent.push(nowMs)
      hits.set(key, recent)
      // メモリが膨らまないよう、古いキーをたまに掃除する
      if (hits.size > 5000) {
        for (const [k, v] of hits) {
          if (!v.some(t => t > cutoff)) hits.delete(k)
        }
      }
      return true
    },
    size() { return hits.size },
  }
}

// レート制限用キー。IP等の生値は保持せず、日替わりソルトでハッシュ化する。
export function rateLimitKey({ ip, listingId, type, date = new Date() }) {
  const salt = jstDateKey(date)
  return crypto.createHash('sha256')
    .update(`${salt}|${ip || 'unknown'}|${listingId}|${type}`)
    .digest('hex')
}

// --- 集計の読み出し（月次報告書用） ---

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

// 'YYYY-MM' の検証と分解。問題なければ { year, month }、あれば null
export function parseMonthKey(monthKey) {
  const m = /^(\d{4})-(\d{2})$/.exec(monthKey || '')
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  if (month < 1 || month > 12) return null
  return { year, month }
}

export function monthKeyOf(year, month) {
  return `${year}-${pad(month)}`
}

// 前月の { year, month }
export function previousMonth(year, month) {
  return month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 }
}

// 指定月の日別ドキュメントID一覧（1日〜月末）
export function statsDocIdsForMonth(listingId, year, month) {
  const ids = []
  for (let day = 1; day <= daysInMonth(year, month); day++) {
    ids.push(statsDocId(listingId, `${year}-${pad(month)}-${pad(day)}`))
  }
  return ids
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

// 日別ドキュメント配列（存在しない日は null/undefined 可）から
// 月次報告書にそのまま使える形へ集計する。
// 戻り値: { month, totals, contact, daily, hourly }
//   totals: { listViews, detailViews, phoneClicks, mailClicks, contactClicks }
//   contact: { phone, mail, total, phoneRate }（電話/メール内訳）
//   daily:   [{ date, listViews, detailViews, phoneClicks, mailClicks, contactClicks }]（全日分・欠損日は0）
//   hourly:  [{ hour, listViews, detailViews, phoneClicks, mailClicks, contactClicks }]（0-23時）
export function summarizeMonth(docs, year, month) {
  const byDate = new Map()
  for (const doc of docs || []) {
    if (doc && typeof doc.date === 'string') byDate.set(doc.date, doc)
  }

  const totals = { listViews: 0, detailViews: 0, phoneClicks: 0, mailClicks: 0 }
  const hourly = Array.from({ length: 24 }, (_, hour) => ({
    hour, listViews: 0, detailViews: 0, phoneClicks: 0, mailClicks: 0,
  }))
  const daily = []

  for (let day = 1; day <= daysInMonth(year, month); day++) {
    const date = `${year}-${pad(month)}-${pad(day)}`
    const doc = byDate.get(date) || {}
    const row = { date }
    for (const field of STAT_FIELDS) {
      row[field] = num(doc[field])
      totals[field] += row[field]
      for (let hour = 0; hour < 24; hour++) {
        hourly[hour][field] += num(doc[hourlyField(hour, field)])
      }
    }
    row.contactClicks = row.phoneClicks + row.mailClicks
    daily.push(row)
  }

  const contactTotal = totals.phoneClicks + totals.mailClicks
  return {
    month: monthKeyOf(year, month),
    totals: { ...totals, contactClicks: contactTotal },
    contact: {
      phone: totals.phoneClicks,
      mail: totals.mailClicks,
      total: contactTotal,
      phoneRate: contactTotal > 0 ? totals.phoneClicks / contactTotal : null,
    },
    daily,
    hourly: hourly.map(h => ({ ...h, contactClicks: h.phoneClicks + h.mailClicks })),
  }
}
