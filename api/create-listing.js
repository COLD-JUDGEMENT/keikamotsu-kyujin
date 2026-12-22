// api/create-listing.js
// 掲載申込フォームの送信を受け取り、reCAPTCHA v3で人間による送信かを検証した上で
// Firestoreに掲載申込ドキュメントを作成するサーバーレス関数。
//
// これまではブラウザから直接Firestoreへ書き込んでいたが、不正送信対策（reCAPTCHA検証）を
// サーバー側で行う必要があるため、書き込み処理自体をこのAPI経由に変更した。
// これに伴い、Firestoreセキュリティルールの `listingRequests` への `create` 権限は
// クライアントから直接は不可（false）にし、このAPI（firebase-adminでルールを回避して書き込む）
// からのみ新規作成できるようにしている（DECISIONS.md D-008参照）。
//
// 必要なVercel環境変数：
//   RECAPTCHA_SECRET_KEY         … https://www.google.com/recaptcha/admin で発行したシークレットキー
//   FIREBASE_SERVICE_ACCOUNT_KEY … 既存のFirebase Admin用サービスアカウントキー（他のapi関数と共通）
//
import { initializeApp, cert, getApps } from 'firebase-admin/app'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'
import { validateListingForm } from '../lib/security.js'
import {
  PAID_PLANS, slotKeyFor, isSlotFull, validateConsent,
  generateMypageToken, hashMypageToken,
} from '../lib/billing.js'

const RECAPTCHA_SCORE_THRESHOLD = 0.5

// 掲載エリアのID（都道府県・エリア）の形式チェック。複数エリアはトップ特別広告のみ
const ID_PATTERN = /^[a-z0-9_]{1,40}$/
function cleanIdList(value, max) {
  if (!Array.isArray(value)) return []
  const ids = value.filter(v => typeof v === 'string' && ID_PATTERN.test(v))
  return [...new Set(ids)].slice(0, max)
}

function getDb() {
  if (getApps().length === 0) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY)
    initializeApp({ credential: cert(serviceAccount) })
  }
  return getFirestore()
}

async function verifyRecaptcha(token) {
  if (!token) return { success: false, score: 0 }
  try {
    const params = new URLSearchParams({
      secret: process.env.RECAPTCHA_SECRET_KEY,
      response: token,
    })
    const res = await fetch('https://www.google.com/recaptcha/api/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })
    const data = await res.json()
    return { success: !!data.success, score: typeof data.score === 'number' ? data.score : 0 }
  } catch (err) {
    console.error('reCAPTCHA検証の呼び出しに失敗しました', err)
    return { success: false, score: 0 }
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  try {
    const body = req.body || {}
    const { recaptchaToken, ...form } = body

    // plan値・型・文字数のサーバー側検証
    const formError = validateListingForm(form)
    if (formError) {
      return res.status(400).json({ error: formError })
    }

    // 掲載エリア：prefIds（関係する都道府県）／wholePrefIds（都道府県全体で掲載）／areaIds（エリア指定）
    // 古い画面（prefIdsを送らない）からの申込は、prefId・areaIdから組み立てる
    let prefIds = cleanIdList(form.prefIds, 47)
    let wholePrefIds = cleanIdList(form.wholePrefIds, 47)
    let areaIds = cleanIdList(form.areaIds, 20)
    if (prefIds.length === 0 && form.prefId) {
      prefIds = [form.prefId]
      areaIds = form.areaId ? [form.areaId] : []
      wholePrefIds = form.areaId ? [] : [form.prefId]
    }
    if (prefIds.length === 0) {
      return res.status(400).json({ error: 'area_required' })
    }
    // 複数のエリアを選べるのはトップ特別広告だけ（無料掲載・エリア有料枠は1つのみ）
    if (form.plan !== 'premium' && (prefIds.length > 1 || areaIds.length > 1)) {
      return res.status(400).json({ error: 'multi_area_not_allowed' })
    }

    // 同意の確認（D-006・D-014）。利用規約への同意は全プラン必須。
    // 有料プランは重要事項（料金・解約ルール）に加え、枠の確保・解放条件への
    // チェックも必須。チェックが無ければ申込を受け付けない（2026-12-22確定）。
    const consentError = validateConsent(form)
    if (consentError) {
      return res.status(400).json({ error: consentError })
    }

    const { success, score } = await verifyRecaptcha(recaptchaToken)
    if (!success || score < RECAPTCHA_SCORE_THRESHOLD) {
      console.warn('reCAPTCHA検証で不正送信の疑いと判定されました', { success, score })
      return res.status(400).json({ error: 'suspicious_submission' })
    }

    const db = getDb()
    const isPaid = PAID_PLANS.includes(form.plan)
    // 企業マイページ用トークン。平文は申込完了時に1回だけ返し、保存はハッシュのみ。
    const mypageToken = generateMypageToken()
    const listingData = {
      companyName: form.companyName,
      companyAddress: form.companyAddress || '',
      contactName: form.contactName || '',
      phone: form.phone || '',
      email: form.email,
      businessDescription: form.businessDescription || '',
      regionId: form.regionId || '',
      prefId: form.prefId || '',
      areaId: form.areaId || null,
      // 複数エリア対応（トップ特別広告）。regionId・prefId・areaIdは、選んだ先頭のエリア（これまでの画面との互換用）
      prefIds,
      wholePrefIds,
      areaIds,
      jobTitle: form.jobTitle || '',
      jobTypes: form.jobTypes || [],
      jobTypeOther: form.jobTypeOther || '',
      vehicleCondition: form.vehicleCondition || '',
      vehicleConditionDetail: form.vehicleConditionDetail || '',
      payRate: form.payRate || '',
      monthlyIncomeExample: form.monthlyIncomeExample || '',
      dailyGuarantee: form.dailyGuarantee || '',
      paymentTermsList: form.paymentTermsList || [],
      paymentTermsOther: form.paymentTermsOther || '',
      workDays: form.workDays || [],
      hasRoyalty: form.hasRoyalty || '',
      invoiceRequired: form.invoiceRequired || '',
      workLocation: form.workLocation || '',
      jobDescription: form.jobDescription || '',
      benefits: form.benefits || '',
      qualifications: form.qualifications || '',
      requirements: form.requirements || '',
      plan: form.plan,
      status: 'pending_review',
      paymentStatus: form.plan === 'free' ? 'not_required' : 'unpaid',
      // 有料枠は申込時に確保する（満枠なら申込不可）。解放条件は重要事項で同意済み。
      slotKey: isPaid ? slotKeyFor({ plan: form.plan, areaId: form.areaId || null, prefId: form.prefId || '' }) : null,
      slotReserved: isPaid,
      slotReservedAt: isPaid ? FieldValue.serverTimestamp() : null,
      slotReleasedAt: null,
      slotReleaseReason: null,
      mypageTokenHash: hashMypageToken(mypageToken),
      // 同意の記録（D-014）：同意した文言のバージョンと、同意の日時（サーバー時刻）
      termsVersion: form.termsVersion || '',
      agreedTermsAt: FieldValue.serverTimestamp(),
      rulesVersion: isPaid ? (form.rulesVersion || '') : '',
      agreedRulesAt: isPaid ? FieldValue.serverTimestamp() : null,
      // 枠の確保・解放条件への同意記録
      slotReleaseVersion: isPaid ? (form.slotReleaseVersion || form.rulesVersion || '') : '',
      agreedSlotReleaseAt: isPaid ? FieldValue.serverTimestamp() : null,
      createdAt: FieldValue.serverTimestamp(),
    }

    const docRef = db.collection('listingRequests').doc()
    if (isPaid) {
      // 枠の空き確認と申込作成をトランザクションで行い、同時申込でも上限を超えない
      const result = await db.runTransaction(async (tx) => {
        const samePlanSnap = await tx.get(
          db.collection('listingRequests').where('plan', '==', form.plan)
        )
        const samePlan = samePlanSnap.docs.map(d => ({ id: d.id, ...d.data() }))
        const target = { id: docRef.id, plan: form.plan, areaId: form.areaId || null, prefId: form.prefId || '' }
        if (isSlotFull(samePlan, target)) return 'slot_full'
        tx.set(docRef, listingData)
        return 'created'
      })
      if (result === 'slot_full') {
        return res.status(409).json({ error: 'slot_full' })
      }
    } else {
      await docRef.set(listingData)
    }

    const origin = (process.env.SITE_ORIGIN || req.headers.origin || `https://${req.headers.host}`).replace(/\/$/, '')
    return res.status(200).json({
      listingId: docRef.id,
      // マイページリンクはこの応答で1回だけ返す（再発行は管理画面から）
      mypageUrl: `${origin}/?mypage=${mypageToken}`,
    })
  } catch (err) {
    console.error('掲載申込の作成処理でエラーが発生しました', err)
    return res.status(500).json({ error: 'internal error' })
  }
}
