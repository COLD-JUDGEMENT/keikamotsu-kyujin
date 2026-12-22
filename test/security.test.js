import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  timingSafeEqualStr,
  isInternalAuthorized,
  internalHeaders,
  isLineOperator,
  validateCheckoutListing,
  validateListingForm,
} from '../lib/security.js'
import notifyLineHandler from '../api/notify-line.js'

test('timingSafeEqualStr', () => {
  assert.equal(timingSafeEqualStr('abc', 'abc'), true)
  assert.equal(timingSafeEqualStr('abc', 'abd'), false)
  assert.equal(timingSafeEqualStr('abc', 'abcd'), false)
  assert.equal(timingSafeEqualStr(undefined, 'abc'), false)
  assert.equal(timingSafeEqualStr('abc', undefined), false)
})

test('isInternalAuthorized: 未設定は拒否、正しいシークレットのみ許可', () => {
  assert.equal(isInternalAuthorized({ 'x-internal-secret': 's' }, {}), false)
  assert.equal(isInternalAuthorized({}, { INTERNAL_API_SECRET: 's' }), false)
  assert.equal(isInternalAuthorized({ 'x-internal-secret': 'wrong' }, { INTERNAL_API_SECRET: 's' }), false)
  assert.equal(isInternalAuthorized({ 'x-internal-secret': 's' }, { INTERNAL_API_SECRET: 's' }), true)
  assert.deepEqual(internalHeaders({}), {})
  assert.deepEqual(internalHeaders({ INTERNAL_API_SECRET: 's' }), { 'x-internal-secret': 's' })
})

test('isLineOperator: 運営者本人のみ、未設定は拒否', () => {
  const env = { LINE_TARGET_USER_ID: 'U-operator' }
  assert.equal(isLineOperator({ source: { userId: 'U-operator' } }, env), true)
  assert.equal(isLineOperator({ source: { userId: 'U-other' } }, env), false)
  assert.equal(isLineOperator({ source: { userId: 'U-operator' } }, {}), false)
  assert.equal(isLineOperator({}, env), false)
})

test('validateCheckoutListing', () => {
  assert.equal(validateCheckoutListing(null, 'area'), 'listing_not_found')
  assert.equal(validateCheckoutListing({ plan: 'premium', paymentStatus: 'unpaid' }, 'area'), 'plan_mismatch')
  assert.equal(validateCheckoutListing({ plan: 'area', paymentStatus: 'paid' }, 'area'), 'payment_not_unpaid')
  assert.equal(validateCheckoutListing({ plan: 'area', paymentStatus: 'not_required' }, 'area'), 'payment_not_unpaid')
  assert.equal(validateCheckoutListing({ plan: 'area', paymentStatus: 'unpaid' }, 'area'), null)
})

const validForm = {
  plan: 'area',
  companyName: 'テスト運送',
  email: 'test@example.com',
  jobTitle: '宅配ドライバー',
  jobTypes: ['contract'],
  workDays: ['week3'],
}

test('validateListingForm: 正常系', () => {
  assert.equal(validateListingForm(validForm), null)
  assert.equal(validateListingForm({ ...validForm, plan: 'free' }), null)
  assert.equal(validateListingForm({ ...validForm, plan: 'premium' }), null)
})

test('validateListingForm: plan値・型・文字数・メール', () => {
  assert.equal(validateListingForm({ ...validForm, plan: 'gold' }), 'invalid_plan')
  assert.equal(validateListingForm({ ...validForm, plan: undefined }), 'invalid_plan')
  assert.equal(validateListingForm({ ...validForm, companyName: 123 }), 'invalid_type:companyName')
  assert.equal(validateListingForm({ ...validForm, jobDescription: 'あ'.repeat(5001) }), 'too_long:jobDescription')
  assert.equal(validateListingForm({ ...validForm, jobTypes: 'contract' }), 'invalid_type:jobTypes')
  assert.equal(validateListingForm({ ...validForm, jobTypes: [123] }), 'invalid_item:jobTypes')
  assert.equal(validateListingForm({ ...validForm, email: 'not-an-email' }), 'invalid_email')
  assert.equal(validateListingForm({ ...validForm, companyName: '  ' }), 'company_required')
})

// notify-line ハンドラの認証（LINE APIは呼ばれない範囲で確認）
function mockRes() {
  return {
    statusCode: null,
    body: null,
    setHeader() {},
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
  }
}

test('notify-line: シークレット未設定・不一致は401', async () => {
  const saved = process.env.INTERNAL_API_SECRET
  try {
    delete process.env.INTERNAL_API_SECRET
    let res = mockRes()
    await notifyLineHandler({ method: 'POST', headers: {}, body: {} }, res)
    assert.equal(res.statusCode, 401)

    process.env.INTERNAL_API_SECRET = 'test-secret'
    res = mockRes()
    await notifyLineHandler({ method: 'POST', headers: { 'x-internal-secret': 'wrong' }, body: {} }, res)
    assert.equal(res.statusCode, 401)

    // 認証を通れば次は入力検証（listingId不足で400）。LINE APIには到達しない
    res = mockRes()
    await notifyLineHandler({ method: 'POST', headers: { 'x-internal-secret': 'test-secret' }, body: {} }, res)
    assert.equal(res.statusCode, 400)
  } finally {
    if (saved === undefined) delete process.env.INTERNAL_API_SECRET
    else process.env.INTERNAL_API_SECRET = saved
  }
})
