import { describe, it, expect, vi } from 'vitest'
import { NonRetriableError } from 'inngest'
import { loadDispatchContext, sendVendorDispatchSms } from '@/lib/inngest/functions/work-order-events-helpers'

const sendSMS = vi.fn()
vi.mock('@/lib/sms/telnyx', () => ({
  normalizePhoneToE164: (p: string) => (p.replace(/\D/g, '').length >= 10 ? `+1${p.replace(/\D/g, '').slice(-10)}` : null),
  sendSMS: (...args: unknown[]) => sendSMS(...args),
}))
vi.mock('@/lib/sms/templates', () => ({ renderSmsBody: vi.fn(async () => 'body') }))
vi.mock('@/lib/observability/report-error', () => ({ reportError: vi.fn() }))

// FINDING-2: confirmed live 2026-07-25 — dozens of distinct work order ids,
// all "Work order {id} query failed: Cannot coerce the result to a single
// JSON object (code: PGRST116)" from this exact query (.single() on
// work_orders filtered only by id, a primary key — so PGRST116 here can
// only ever be the zero-row case, never the multi-row case: verified
// empirically that none of the sampled ids exist in work_orders,
// work_order_updates, or audit_events at all). Root cause: the work order
// was deleted (most likely by the org-level cascade in FINDING-1) between
// the work-order/created event firing and this step running. These tests
// prove the zero-row case now throws a clear NonRetriableError instead of
// PostgREST's generic PGRST116 message, while a genuine query error still
// throws (and still retries).

function makeSupabase(result: { data: unknown; error: unknown }) {
  const chain = {
    select: vi.fn(() => chain),
    eq:     vi.fn(() => chain),
    maybeSingle: vi.fn(async () => result),
  }
  return { from: vi.fn(() => chain) }
}

describe('loadDispatchContext', () => {
  it('throws a clear NonRetriableError when the work order no longer exists (zero rows)', async () => {
    const supabase = makeSupabase({ data: null, error: null })

    await expect(
      loadDispatchContext(supabase as never, 'wo_deleted', 'org_1'),
    ).rejects.toThrow(NonRetriableError)
    await expect(
      loadDispatchContext(supabase as never, 'wo_deleted', 'org_1'),
    ).rejects.toThrow('Work order wo_deleted no longer exists — skipping vendor dispatch')
  })

  it('still throws a retriable Error (not NonRetriableError) on a genuine query failure', async () => {
    const supabase = makeSupabase({ data: null, error: { message: 'connection reset', code: '08006' } })

    const rejection = expect(
      loadDispatchContext(supabase as never, 'wo_1', 'org_1'),
    ).rejects

    await rejection.toThrow('Work order wo_1 query failed: connection reset (code: 08006)')
    await rejection.not.toBeInstanceOf(NonRetriableError)
  })
})


// CUSHION-1X (2026-11-28): Telnyx rejected the key mid-dispatch, the helper
// swallowed it as "non-fatal", and neither the vendor nor the PM learned the
// text never went out. The helper now says what happened so the handler can.
describe('sendVendorDispatchSms outcome', () => {
  const ctx = {
    dispatched: true as const, vendorEmail: 'v@example.com', vendorPhone: '555-123-4567',
    vendorName: 'Ace', propertyName: 'Lakehouse', propertyAddress: '1 Main', publicUrl: 'https://x',
    woNumber: 'WO-1', title: 't', description: 'd', assetId: null, dispatcherName: 'PM',
    dispatcherPhone: null, orgName: 'Org', nteAmount: 0, vendorWindow: null,
  }

  it("is 'failed' when Telnyx throws, and does not throw itself", async () => {
    sendSMS.mockRejectedValueOnce(new Error('Telnyx send failed: 401'))
    await expect(sendVendorDispatchSms('org_1', ctx)).resolves.toBe('failed')
  })

  it("is 'sent' when the text went out", async () => {
    sendSMS.mockResolvedValueOnce({ sent: true })
    await expect(sendVendorDispatchSms('org_1', ctx)).resolves.toBe('sent')
  })

  it("is 'skipped', not 'failed', when SMS is switched off or there is no usable phone", async () => {
    sendSMS.mockResolvedValueOnce({ sent: false, reason: 'SMS_ENABLED is not true' })
    await expect(sendVendorDispatchSms('org_1', ctx)).resolves.toBe('skipped')
    await expect(sendVendorDispatchSms('org_1', { ...ctx, vendorPhone: null })).resolves.toBe('skipped')
    await expect(sendVendorDispatchSms('org_1', { ...ctx, vendorPhone: '12' })).resolves.toBe('skipped')
  })
})
