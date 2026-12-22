// api/line-webhook.js
// LINEからのメッセージ・ボタン操作（postback）を受け取るサーバーレス関数。
//
// 必要なVercel環境変数：
//   LINE_CHANNEL_SECRET       … LINE Developersコンソール「Messaging API設定」の Channel secret
//   LINE_CHANNEL_ACCESS_TOKEN … 同画面で発行した チャネルアクセストークン
//   FIREBASE_SERVICE_ACCOUNT_KEY … 既存のFirebase Admin用サービスアカウントキー（stripe-webhook.jsと共通）
//   STRIPE_SECRET_KEY            … 却下時の解約・返金用（stripe-webhook.jsと共通）
//   INTERNAL_API_SECRET          … 却下失敗時のLINE通知（notify-line）用
//
import crypto from 'crypto'
import { initializeApp, cert, getApps } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import Stripe from 'stripe'
import { timingSafeEqualStr, isLineOperator } from '../lib/security.js'
import { rejectListing } from '../lib/reject-listing.js'
import { approveListing } from '../lib/approve-listing.js'
import { createLineNotifier } from '../lib/notify-line-client.js'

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

function verifySignature(rawBody, signature) {
  const hash = crypto
    .createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(rawBody)
    .digest('base64')
  return timingSafeEqualStr(hash, signature)
}

function getDb() {
  if (getApps().length === 0) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY)
    initializeApp({ credential: cert(serviceAccount) })
  }
  return getFirestore()
}

async function replyMessage(replyToken, text) {
  await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: [{ type: 'text', text }],
    }),
  })
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).send('Method Not Allowed')
  }

  const rawBody = await readRawBody(req)
  const signature = req.headers['x-line-signature']

  if (!verifySignature(rawBody, signature)) {
    console.error('LINE Webhook署名の検証に失敗しました')
    return res.status(400).send('Invalid signature')
  }

  const body = JSON.parse(rawBody.toString('utf-8'))
  const events = body.events || []

  for (const event of events) {
    console.log('LINEイベント受信:', JSON.stringify({
      type: event.type,
      postbackData: event.postback?.data,
    }))

    // メッセージイベント：返信しない（userId返信の旧仕様は廃止）

    // ボタン（postback）イベント：承認/却下の処理
    // 運営者本人（LINE_TARGET_USER_ID）以外の操作は受け付けない
    if (event.type === 'postback' && !isLineOperator(event)) {
      console.warn('運営者以外からのpostbackを拒否しました')
      continue
    }
    if (event.type === 'postback') {
      const params = new URLSearchParams(event.postback.data)
      const action = params.get('action')
      const listingId = params.get('listingId')

      if (action && listingId) {
        try {
          const db = getDb()
          const newStatus = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : null
          if (newStatus) {
            const ref = db.collection('listingRequests').doc(listingId)
            let result = 'ok'
            if (newStatus === 'approved') {
              // 承認は共通処理で行う（掲載開始日・お試し判定・枠チェックを含む）
              const approveResult = await approveListing({ db, listingId })
              result = approveResult.ok ? 'ok' : approveResult.action
            } else {
              // 却下はStripeの解約・返金と合わせて共通処理で行う（D-028）。
              // 失敗時はstatusを変更せず、運営へLINE通知される。
              const rejectResult = await rejectListing({
                db,
                stripe: new Stripe(process.env.STRIPE_SECRET_KEY),
                listingId,
                notify: createLineNotifier(req),
              })
              result = rejectResult.ok ? 'ok' : 'reject_failed'
              if (!rejectResult.ok) {
                await replyMessage(event.replyToken, `却下できませんでした。解約・返金の処理に失敗したため、statusは変更していません。管理画面とStripeを確認してください（ID: ${listingId}）`)
                continue
              }
            }

            if (result === 'oversold') {
              await replyMessage(event.replyToken, `承認できません。満枠のため決済を返金済みの申込です（ID: ${listingId}）`)
            } else if (result === 'full') {
              await replyMessage(event.replyToken, `承認できません。この枠は既に満枠です（ID: ${listingId}）。管理画面で、承認済みの申込を確認してください`)
            } else if (result === 'not_found') {
              await replyMessage(event.replyToken, `申込が見つかりません（ID: ${listingId}）`)
            } else {
              const label = newStatus === 'approved' ? '承認' : '却下'
              await replyMessage(event.replyToken, `${label}しました（ID: ${listingId}）`)
            }
          }
        } catch (err) {
          console.error('LINEボタン操作の処理に失敗しました', err)
          await replyMessage(event.replyToken, '処理に失敗しました。管理画面から操作してください。')
        }
      }
    }
  }

  return res.status(200).json({ received: true })
}
