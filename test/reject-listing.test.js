// test/reject-listing.test.js
// 却下処理（lib/reject-listing.js）の単体テスト。Stripe/Firestoreはモック。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decideRejectAction, rejectListing } from '../lib/reject-listing.js'

function fakeDb(listing) {
  const state = { data: listing ? { ...listing } : null, updates: [] }
  return {
    state,
    collection: () => ({
      doc: () => ({
        get: async () => ({ exists: !!state.data, data: () => state.data }),
        update: async (fields) => {
          state.updates.push(fields)
          Object.assign(state.data, fields)
        },
      }),
    }),
  }
}

function fakeStripe({ failCancel = false, failRefund = false, latestInvoice = 'in_1', paymentIntent = 'pi_1' } = {}) {
  const calls = []
  return {
    calls,
    subscriptions: {
      cancel: async (id, params, opts) => {
        calls.push(['cancel', id, opts?.idempotencyKey])
        if (failCancel) throw new Error('cancel failed')
        return { id, status: 'canceled' }
      },
      retrieve: async (id) => {
        calls.push(['sub_retrieve', id])
        return { id, status: failCancel ? 'active' : 'canceled', latest_invoice: latestInvoice }
      },
    },
    invoices: {
      retrieve: async (id) => {
        calls.push(['invoice_retrieve', id])
        return { id, payment_intent: paymentIntent }
      },
    },
    refunds: {
      create: async (params, opts) => {
        calls.push(['refund', params.payment_intent, opts?.idempotencyKey])
        if (failRefund) throw new Error('refund failed')
        return { id: 're_1' }
      },
    },
  }
}

const paidListing = {
  plan: 'area', status: 'pending_review', paymentStatus: 'paid',
  stripeSubscriptionId: 'sub_1', stripeInvoiceId: 'in_0',
  companyName: 'テスト運送', jobTitle: '宅配', prefId: 'tokyo',
}

test('decideRejectAction: 判定パターン', () => {
  assert.equal(decideRejectAction(null).action, 'not_found')
  assert.equal(decideRejectAction({ plan: 'free', status: 'pending_review', paymentStatus: 'not_required' }).action, 'status_only')
  assert.equal(decideRejectAction(paidListing).action, 'cancel_and_refund')
  assert.equal(decideRejectAction({ ...paidListing, stripeSubscriptionId: null }).action, 'manual_required')
  assert.equal(decideRejectAction({ ...paidListing, paymentStatus: 'oversold_refund_pending', status: 'rejected' }).action, 'already_done')
  assert.equal(decideRejectAction({ ...paidListing, paymentStatus: 'refunded', status: 'approved' }).action, 'status_only')
  assert.equal(decideRejectAction({ plan: 'area', status: 'pending_review', paymentStatus: 'unpaid' }).action, 'status_only')
  assert.equal(decideRejectAction({ plan: 'area', status: 'pending_review', paymentStatus: 'unpaid', stripeSubscriptionId: 'sub_1' }).action, 'cancel_only')
})

test('有料・支払い済み: 解約＋返金して却下、冪等キー付き', async () => {
  const db = fakeDb(paidListing)
  const stripe = fakeStripe()
  const result = await rejectListing({ db, stripe, listingId: 'L1' })
  assert.equal(result.ok, true)
  assert.equal(result.refunded, true)
  assert.deepEqual(stripe.calls.filter(c => c[0] === 'cancel'), [['cancel', 'sub_1', 'reject-cancel-L1']])
  assert.deepEqual(stripe.calls.filter(c => c[0] === 'refund'), [['refund', 'pi_1', 'reject-refund-L1']])
  assert.equal(db.state.data.status, 'rejected')
  assert.equal(db.state.data.paymentStatus, 'refunded')
})

test('二重実行: 却下・返金済みならStripeを呼ばない', async () => {
  const db = fakeDb({ ...paidListing, status: 'rejected', paymentStatus: 'refunded' })
  const stripe = fakeStripe()
  const result = await rejectListing({ db, stripe, listingId: 'L1' })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'already_done')
  assert.equal(stripe.calls.length, 0)
  assert.equal(db.state.updates.length, 0)
})

test('満枠自動返金済み: 二重返金しない', async () => {
  const db = fakeDb({ ...paidListing, status: 'approved', paymentStatus: 'oversold_refund_pending' })
  const stripe = fakeStripe()
  const result = await rejectListing({ db, stripe, listingId: 'L1' })
  assert.equal(result.ok, true)
  assert.equal(stripe.calls.length, 0)
  assert.equal(db.state.data.status, 'rejected')
  assert.equal(db.state.data.paymentStatus, 'oversold_refund_pending')
})

test('無料掲載: statusのみ更新', async () => {
  const db = fakeDb({ plan: 'free', status: 'approved', paymentStatus: 'not_required', companyName: 'x' })
  const stripe = fakeStripe()
  const result = await rejectListing({ db, stripe, listingId: 'L2' })
  assert.equal(result.ok, true)
  assert.equal(stripe.calls.length, 0)
  assert.equal(db.state.data.status, 'rejected')
  assert.equal(db.state.data.paymentStatus, 'not_required')
})

test('Stripe失敗時: statusを変えず、LINE通知する', async () => {
  const db = fakeDb(paidListing)
  const stripe = fakeStripe({ failRefund: true })
  const notices = []
  const result = await rejectListing({
    db, stripe, listingId: 'L1',
    notify: async (payload) => notices.push(payload),
  })
  assert.equal(result.ok, false)
  assert.equal(db.state.data.status, 'pending_review')
  assert.equal(db.state.updates.length, 0)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].type, 'reject_failed')
})

test('支払い済みだがStripe IDなし: 手動対応として失敗＋通知', async () => {
  const db = fakeDb({ ...paidListing, stripeSubscriptionId: null })
  const stripe = fakeStripe()
  const notices = []
  const result = await rejectListing({
    db, stripe, listingId: 'L1',
    notify: async (payload) => notices.push(payload),
  })
  assert.equal(result.ok, false)
  assert.equal(result.action, 'manual_required')
  assert.equal(db.state.data.status, 'pending_review')
  assert.equal(notices[0].type, 'reject_failed')
})

test('課金が無い（payment_intentなし）: 解約のみで却下、cancelledになる', async () => {
  const db = fakeDb(paidListing)
  const stripe = fakeStripe({ paymentIntent: null })
  const result = await rejectListing({ db, stripe, listingId: 'L1' })
  assert.equal(result.ok, true)
  assert.equal(result.refunded, false)
  assert.equal(db.state.data.status, 'rejected')
  assert.equal(db.state.data.paymentStatus, 'cancelled')
})
