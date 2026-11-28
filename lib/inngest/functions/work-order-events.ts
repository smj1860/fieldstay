import { inngest } from '@/lib/inngest/client'
import { createServiceClient } from '@/lib/supabase/server'
import { resend, FROM } from '@/lib/resend/client'
import { renderWorkOrderEmail } from '@/emails/work-order'
import { getPmEmails, createPmNotification, getOrgDispatcher } from '@/lib/inngest/helpers'
import { renderPmAlert } from '@/lib/resend/emails/pm-alert'
import { stripe } from '@/lib/stripe/client'
import { renderVendorConnectInviteEmail } from '@/lib/resend/emails/vendor-connect-invite'
import { logAuditEvent } from '@/lib/audit'
import { unwrapJoin } from '@/lib/utils/supabase-joins'
import { unwrap, throwIfAnyQueryFailed, isRealQueryError } from '@/lib/supabase/unwrap'
import { loadDispatchContext, sendVendorDispatchEmail, sendVendorDispatchSms } from './work-order-events-helpers'

// ── Work Order Created ────────────────────────────────────────────────────────

export const handleWorkOrderCreated = inngest.createFunction(
  {
    id:      'work-order-created',
    name:    'Handle Work Order Created',
    retries: 2,
    // Burst-exposed AND sends through an external provider. Resend's default
    // is 2 req/s, so throttle to 1/s: this handler receives a BATCH of events
    // (see the sender), and without a cap the whole batch lands at once.
    concurrency: { limit: 5 },
    throttle:    { limit: 60, period: '1m' },
  },
  { event: 'work-order/created' as const },
  async ({ event, step, logger }) => {
    const { work_order_id, property_id, org_id, portal_enabled } = event.data

    if (portal_enabled) {
      // ── Step 1: Load dispatch context (WO/vendor/property/dispatcher/org,
      // completion-token ensure) ──────────────────────────────────────────────
      const dispatchResult = await step.run('load-dispatch-context', async () => {
        const supabase = createServiceClient({ system: 'inngest:work-order-events' })
        return loadDispatchContext(supabase, work_order_id, org_id)
      })

      // ── Step 2: Send vendor email ───────────────────────────────────────────
      // Its own step so a retry of the SMS step below can never re-trigger a
      // duplicate email send, and vice versa.
      if (dispatchResult.dispatched) {
        await step.run('send-vendor-email', async () => {
          const supabase = createServiceClient({ system: 'inngest:work-order-events' })
          await sendVendorDispatchEmail(work_order_id, dispatchResult, supabase, org_id)
          logger.info(`Dispatched WO ${work_order_id} to vendor ${dispatchResult.vendorEmail}`)
        })

        // ── Step 3: Send vendor SMS (non-fatal) — send alongside email when
        // vendor has a mobile number ────────────────────────────────────────
        const smsOutcome = await step.run('send-vendor-sms', async () => {
          return sendVendorDispatchSms(org_id, dispatchResult)
        })

        // ── Step 3b: Tell the PM when the text did not go out ──────────────
        // Its own step: a failure creating the notification retries only this
        // step and can never resend the text. The vendor still has the email,
        // so this is amber, not red.
        if (smsOutcome === 'failed') {
          await step.run('notify-pm-sms-failed', async () => {
            const supabase = createServiceClient({ system: 'inngest:work-order-events' })
            await createPmNotification(supabase, {
              orgId:     org_id,
              type:      'work_order_vendor_sms_failed',
              title:     `Vendor text not sent: ${dispatchResult.woNumber} · ${dispatchResult.propertyName}`,
              subtitle:  `${dispatchResult.vendorName} was emailed, but the text message failed. Call them if this is urgent.`,
              href:      `/maintenance/${work_order_id}`,
              severity:  'amber',
              dedupeKey: `wo-vendor-sms-failed-${work_order_id}`,
            })
          })
        }
      }

      // ── Step 4: Notify PM of dispatch outcome ──────────────────────────────
      await step.run('notify-pm', async () => {
        if (!dispatchResult.dispatched) {
          // no_vendor_email — silent skip, no PM alert (see PART 2 notes).
          return { skipped: true, reason: dispatchResult.reason }
        }

        const supabase = createServiceClient({ system: 'inngest:work-order-events' })
        await createPmNotification(supabase, {
          orgId:     org_id,
          type:      'work_order_dispatched',
          title:     `Work order dispatched: ${dispatchResult.woNumber} · ${dispatchResult.propertyName}`,
          subtitle:  `${dispatchResult.vendorName} was notified and can sign off via their portal link`,
          href:      `/maintenance/${work_order_id}`,
          severity:  'green',
          dedupeKey: `wo-pm-notified-created-${work_order_id}`,
        })
        return { notified: true }
      })

      // ── Step 5: Immediate Stripe Connect invite if vendor isn't set up yet ───
      //
      // The nightly cron covers vendors created in the last 2 days, but misses
      // same-day dispatches and vendors added more than 2 days ago. This step
      // bridges that gap by triggering the invite immediately when a work order
      // is dispatched.
      //
      // Idempotency: stripe_connect_invite_sent_at is the dedup guard.
      // If the cron or a prior dispatch already sent the invite, this is a no-op.
      if (dispatchResult.dispatched && event.data.vendor_id) {
        await step.run('trigger-vendor-stripe-onboarding', async () => {
          const supabase = createServiceClient({ system: 'inngest:work-order-events' })

          const { data: vendor, error: vendorErr } = await supabase
            .from('vendors')
            .select('id, name, email, org_id, stripe_connect_token, stripe_connect_account_id, stripe_connect_invite_sent_at')
            .eq('id', event.data.vendor_id!)
            .eq('org_id', org_id)
            .single()

          if (vendorErr || !vendor) {
            logger.warn(
              `[WO created] Could not fetch vendor ${event.data.vendor_id} for Stripe onboarding check`
            )
            return { skipped: true, reason: 'vendor_not_found' }
          }

          // Dedup guard — cron or prior dispatch already handled this vendor
          if (vendor.stripe_connect_invite_sent_at || vendor.stripe_connect_account_id) {
            return { skipped: true, reason: 'already_invited_or_onboarded' }
          }

          // Vendor must have an email to receive the invite
          if (!vendor.email) {
            return { skipped: true, reason: 'vendor_has_no_email' }
          }

          // Vendor must have a stripe_connect_token to build the onboard URL
          if (!vendor.stripe_connect_token) {
            logger.warn(
              `[WO created] Vendor ${vendor.id} has no stripe_connect_token — cannot build onboard URL`
            )
            return { skipped: true, reason: 'vendor_missing_connect_token' }
          }

          // Get PM name and org name for contextual email copy. The PM is
          // resolved via getOrgDispatcher (owner → admin → manager, invite
          // -accepted only) so the vendor sees the same name here as on the
          // dispatch email/SMS for the same work order.
          let orgName: string = 'Your property manager'

          const [dispatcher, orgResult] = await Promise.all([
            getOrgDispatcher(supabase, org_id, ''),
            supabase
              .from('organizations')
              .select('name')
              .eq('id', org_id)
              .single(),
          ])

          if (orgResult.data?.name) orgName = orgResult.data.name

          // '' is the "no name available" sentinel passed as the fallback
          // above — this email's copy branches on null, not on empty string.
          const pmName: string | null = dispatcher.name || null

          // Create a Stripe Express account if the vendor doesn't have one yet.
          // Idempotency key prevents duplicate accounts on step retry.
          let accountId = vendor.stripe_connect_account_id
          if (!accountId) {
            const account = await stripe.accounts.create(
              {
                type:  'express',
                email: vendor.email,
                metadata: {
                  vendor_id: vendor.id,
                  org_id:    vendor.org_id,
                },
                capabilities: {
                  card_payments: { requested: true },
                  transfers:     { requested: true },
                },
              },
              { idempotencyKey: `vendor-connect-create-${vendor.id}` }
            )
            accountId = account.id
          }

          const appUrl        = process.env.NEXT_PUBLIC_APP_URL ?? 'https://app.fieldstay.app'
          const onboardingUrl = `${appUrl}/api/vendor-connect/${vendor.stripe_connect_token}/onboard`
          const woNumber      = dispatchResult.dispatched ? (dispatchResult.woNumber ?? null) : null

          // Send the invite email
          const { error: emailErr } = await resend.emails.send(
            {
              from:    FROM,
              to:      vendor.email,
              replyTo: 'support@fieldstay.app',
              subject: `${orgName} uses FieldStay. Set up your payment account`,
              html:    await renderVendorConnectInviteEmail({
                vendorName:    vendor.name,
                orgName,
                pmName,
                woNumber,
                onboardingUrl,
              }),
            },
            { idempotencyKey: `vendor-connect-invite-wo-${event.data.vendor_id}` }
          )

          if (emailErr) {
            // Log and return — don't throw. A Resend error here must not retry
            // the entire step and risk creating duplicate Stripe accounts.
            logger.error(
              `[WO created] Stripe Connect invite email failed for vendor ${vendor.id}: ` +
              JSON.stringify(emailErr)
            )
            return { skipped: true, reason: 'email_send_failed' }
          }

          // Persist the Stripe account ID and sent timestamp.
          // Two fields in one update — atomic. If this update fails and the step
          // retries, the idempotency key on stripe.accounts.create prevents a
          // duplicate account, and the email idempotency key prevents a duplicate send.
          const { error: updateErr } = await supabase
            .from('vendors')
            .update({
              stripe_connect_account_id:    accountId,
              stripe_connect_invite_sent_at: new Date().toISOString(),
            })
            .eq('id',     vendor.id)
            .eq('org_id', vendor.org_id)   // explicit tenant scope even with service role

          if (updateErr) {
            logger.error(
              `[WO created] Failed to update vendor ${vendor.id} with Stripe account ID: ` +
              updateErr.message
            )
            // Do not throw — email was sent successfully. The cron will see
            // stripe_connect_invite_sent_at is still null and may re-send, but
            // the Resend idempotency key will dedup that send.
          }

          logger.info(
            `[WO created] Stripe Connect invite sent to vendor ${vendor.id} — ` +
            `account: ${accountId}`
          )

          return { sent: true, vendorId: vendor.id, accountId }
        })
      }
    }

    // ── Overdue check (unchanged from original) ────────────────────────────
    if (event.data.vendor_id) {
      const scheduledDate = await step.run('fetch-scheduled-date', async () => {
        const supabase = createServiceClient({ system: 'inngest:work-order-events' })
        // Org-scoped and unwrapped: discarded, a failed read returned null,
        // the whole overdue branch was skipped, and the PM never learned the
        // work order had gone past its date — a missed alert reported as a
        // clean run.
        const woRes = await supabase
          .from('work_orders')
          .select('needed_by_date')
          .eq('id', work_order_id)
          .eq('org_id', org_id)
          .maybeSingle()

        const wo = unwrap(woRes, {
          site: 'inngest.work-order-created.fetch-scheduled-date', orgId: org_id,
        })
        return wo?.needed_by_date ?? null
      })

      if (scheduledDate) {
        // Don't check overdue status until 3 days past the scheduled date —
        // sending the event immediately produced a "3 days overdue" alert
        // within minutes of WO creation.
        const overdueCheckDate = new Date(scheduledDate)
        overdueCheckDate.setDate(overdueCheckDate.getDate() + 3)

        await step.sleepUntil('wait-until-overdue-threshold', overdueCheckDate)

        const stillOpen = await step.run('check-still-open-before-overdue-event', async () => {
          const supabase = createServiceClient({ system: 'inngest:work-order-events' })
          // Same treatment. Discarded, a failed read returned false, which
          // reads as "already closed" — so the overdue event was never sent
          // for a work order that was in fact still open.
          const woRes = await supabase
            .from('work_orders')
            .select('status')
            .eq('id', work_order_id)
            .eq('org_id', org_id)
            .maybeSingle()

          const wo = unwrap(woRes, {
            site: 'inngest.work-order-created.check-still-open', orgId: org_id,
          })
          return wo ? wo.status !== 'completed' && wo.status !== 'cancelled' : false
        })

        if (stillOpen) {
          await step.sendEvent('schedule-overdue-check', {
            name: 'work-order/overdue' as const,
            data: {
              work_order_id,
              property_id,
              org_id,
              needed_by_date: scheduledDate,
              days_overdue:   3,
            },
          })
        }
      }
    }

    return { work_order_id }
  }
)

// ── Work Order Completed (PM-side) ───────────────────────────────────────────

export const handleWorkOrderCompleted = inngest.createFunction(
  {
    id: 'work-order-completed', name: 'Work Order Completed — Post Expense', retries: 3,
    // finalizeWorkOrderCompletion sends these as an ARRAY (one per completed
    // row), so a bulk month-end completion of ten recurring WOs — or a
    // cron-driven sweep — lands the whole batch at once. Each invocation
    // upserts owner_transactions; without a cap they contend on the same
    // (source_reference_id, source) index in parallel against a
    // 90-connection Postgres.
    concurrency: { limit: 10 },
  },
  { event: 'work-order/completed' as const },
  async ({ event, step }) => {
    const { work_order_id, property_id, org_id } = event.data

    await step.run('post-wo-expense', async () => {
      const supabase = createServiceClient({ system: 'inngest:work-order-events' })

      // Unwrapped, and org-scoped, because both defects here cost money.
      //
      // Discarded, a failed read left `wo` undefined, `cost` null, and the step
      // returned `{ skipped: true }` — SUCCESS. Inngest only retries a step that
      // throws, so the maintenance expense was never posted to
      // owner_transactions and nothing re-drove it: `work-order/completed`
      // fires once. The owner's P&L silently omits the cost, and the run is
      // green. unwrap throws, so the step retries instead.
      //
      // The org scope matters because the row this step writes takes `org_id`
      // and `property_id` from the EVENT, not from the work order. Reading the
      // WO by id alone never confirmed the two agreed, so a mismatched payload
      // would post one org's maintenance cost onto another org's ledger with
      // service-role privileges and no RLS to stop it.
      const woRes = await supabase
        .from('work_orders')
        .select('title, actual_cost')
        .eq('id', work_order_id)
        .eq('org_id', org_id)
        .maybeSingle()

      const wo = unwrap(woRes, {
        site: 'inngest.work-order-completed.load-wo', orgId: org_id,
      })

      if (!wo) return { skipped: true, reason: 'work_order_not_in_org' }

      // Only post once the real cost is known — estimated_cost is a placeholder
      // and would be permanently locked in by the ignoreDuplicates upsert below.
      // logActualCost() posts/corrects the expense once actual_cost is logged.
      const cost = wo.actual_cost ?? null
      if (!cost || cost <= 0) return { skipped: true }

      const { data: txn, error: txnError } = await supabase.from('owner_transactions').upsert({
        property_id,
        org_id,
        work_order_id,
        source:               'wo_completion',
        source_reference_id:  work_order_id,
        transaction_type:     'expense',
        category:             'maintenance',
        amount:               cost,
        description:          wo?.title ?? 'Work order expense',
        transaction_date:     new Date().toISOString().split('T')[0],
        visible_to_owner:     false,
      }, { onConflict: 'source_reference_id,source', ignoreDuplicates: true }).select('id').maybeSingle()

      // Throw so Inngest retries. Discarded, this error was indistinguishable
      // from the dedup case below — `ignoreDuplicates` legitimately returns no
      // row when the expense already exists — so a genuinely FAILED insert took
      // the same path as a successful no-op and the step still returned
      // `{ posted: cost }`. A lost expense, reported as posted.
      if (txnError) {
        throw new Error(
          `Failed to post work order expense for ${work_order_id}: ${txnError.message}`
        )
      }

      // txn is null on a real dedup hit — expected, not an error.
      if (txn) {
        await logAuditEvent({
          orgId:      org_id,
          action:     'owner.transaction.created',
          targetType: 'owner_transaction',
          targetId:   txn.id,
          metadata:   { source: 'work_order_completion', work_order_id },
        })
      }

      return { posted: cost }
    })

    return { work_order_id }
  }
)

// ── Work Order Completed via Portal ──────────────────────────────────────────

export const handleWorkOrderCompletedViaPortal = inngest.createFunction(
  {
    id:      'work-order-completed-via-portal',
    name:    'Work Order Completed via Vendor Portal',
    retries: 2,
  },
  { event: 'work-order/completed-via-portal' as const },
  async ({ event, step }) => {
    const { work_order_id } = event.data

    await step.run('notify-pm-of-completion', async () => {
      const supabase = createServiceClient({ system: 'inngest:work-order-events' })

      const { data: wo, error: woError } = await supabase
        .from('work_orders')
        .select(`
          id, title, completion_notes, actual_cost, org_id,
          vendors ( name ),
          properties ( id, name ),
          work_order_photos ( storage_path )
        `)
        .eq('id', work_order_id)
        .single()
      throwIfAnyQueryFailed(
        { site: 'inngest.work-order-completed-via-portal.notify-pm-of-completion', extra: { work_order_id } },
        isRealQueryError(woError) ? woError : null,
      )

      if (!wo) return

      const vendor   = unwrapJoin(wo.vendors)
      const property = unwrapJoin(wo.properties)
      const photos   = Array.isArray(wo.work_order_photos) ? wo.work_order_photos : []

      // Expense posting is owned by handleWorkOrderCompleted / logActualCost —
      // posting here too would race on (source_reference_id, source) and could
      // lock in whichever amount lands first via ignoreDuplicates.

      const photoNote = photos.length > 0
        ? ` (${photos.length} photo${photos.length !== 1 ? 's' : ''} attached)`
        : ''

      await createPmNotification(supabase, {
        orgId:     wo.org_id,
        type:      'work_order_complete',
        title:     `✓ Work Complete: ${wo.title} at ${property?.name}`,
        subtitle:  `${vendor?.name ?? 'Your vendor'} completed this job${photoNote}`,
        href:      `/maintenance/${work_order_id}`,
        severity:  'green',
        dedupeKey: `wo-completed-via-portal-${work_order_id}`,
      })
    })

    return { work_order_id, notified: true }
  }
)

// ── Work Order Overdue ────────────────────────────────────────────────────────

export const handleWorkOrderOverdue = inngest.createFunction(
  {
    id:      'work-order-overdue',
    name:    'Work Order Overdue Alert',
    retries: 1,
    // Burst-exposed AND sends through an external provider. Resend's default
    // is 2 req/s, so throttle to 1/s: this handler receives a BATCH of events
    // (see the sender), and without a cap the whole batch lands at once.
    concurrency: { limit: 5 },
    throttle:    { limit: 60, period: '1m' },
  },
  { event: 'work-order/overdue' as const },
  async ({ event, step, logger }) => {
    const { work_order_id, org_id, days_overdue } = event.data

    await step.run('check-and-alert', async () => {
      const supabase = createServiceClient({ system: 'inngest:work-order-events' })

      const { data: wo, error: woError } = await supabase
        .from('work_orders')
        .select('id, title, status, needed_by_date, vendors(name), properties(name)')
        .eq('id', work_order_id)
        .eq('org_id', org_id)
        .single()
      throwIfAnyQueryFailed(
        { site: 'inngest.work-order-overdue.check-and-alert', orgId: org_id },
        isRealQueryError(woError) ? woError : null,
      )

      if (!wo || wo.status === 'completed' || wo.status === 'cancelled') return

      const [pmEmail] = await getPmEmails(supabase, org_id)
      if (!pmEmail) {
        logger.warn(`No PM email for org_id=${org_id} work_order_id=${work_order_id} event=work-order/overdue — skipping alert`)
        return
      }

      const vendor   = unwrapJoin(wo.vendors)
      const property = unwrapJoin(wo.properties)

      await resend.emails.send(
        {
          from:    FROM,
          to:      pmEmail,
          subject: `⚠️ Work order overdue: ${wo.title} at ${property?.name}`,
          html: await renderPmAlert({
            heading:  `Work order ${days_overdue} day${days_overdue !== 1 ? 's' : ''} overdue`,
            // "needed by", not "scheduled for": this reads the PM's
            // deadline, and calling it a schedule asserts an appointment
            // that may never have been booked.
            body:     `${wo.title} was needed by ${new Date(wo.needed_by_date!).toLocaleDateString()} and hasn't been completed.`,
            details: [
              { label: 'Assigned To', value: vendor?.name ?? null },
            ],
            ctaLabel: 'Review Work Orders →',
            ctaUrl:   `${process.env.NEXT_PUBLIC_APP_URL}/maintenance`,
          }),
        },
        { idempotencyKey: `wo-overdue-${work_order_id}` }
      )
    })

    return { work_order_id, alerted: true }
  }
)

// ── Quote Requested ───────────────────────────────────────────────────────────

export const handleWorkOrderQuoteRequested = inngest.createFunction(
  {
    id:      'work-order-quote-requested',
    name:    'Work Order Quote Requested',
    retries: 2,
  },
  { event: 'work-order/quote-requested' as const },
  async ({ event, step, logger }) => {
    const { work_order_id, quote_request_id, org_id } = event.data

    await step.run('send-vendor-quote-request', async () => {
      const supabase = createServiceClient({ system: 'inngest:work-order-events' })

      // Org-scoped. This is the read in this file with the worst failure
      // mode if the id is ever wrong: it hands the joined property's name,
      // address, city, state and zip to an EXTERNAL vendor by email. Reading
      // by quote_request_id alone under the service role, with no RLS, meant
      // nothing but the id's correctness stood between one tenant's property
      // address and another tenant's vendor. org_id was in the event payload
      // the whole time and simply was not destructured.
      const qrRes = await supabase
        .from('quote_requests')
        .select(`
          id, quote_token, status,
          work_orders (
            id, title, description, wo_number, category, priority,
            needed_by_date, vendor_scheduled_at, estimated_cost, nte_amount,
            properties (name, address, city, state, zip)
          ),
          vendors (name, email)
        `)
        .eq('id', quote_request_id)
        .eq('org_id', org_id)
        .maybeSingle()

      const qr = unwrap(qrRes, {
        site: 'inngest.work-order-quote-requested.load-quote-request', orgId: org_id,
      })

      if (!qr?.quote_token) return

      const wo       = unwrapJoin(qr.work_orders)
      const vendor   = unwrapJoin(qr.vendors)
      const property = wo && unwrapJoin(wo.properties)

      if (!vendor?.email) {
        logger.warn(`Quote request ${quote_request_id}: vendor has no email`)
        return
      }

      const quoteUrl = `${process.env.NEXT_PUBLIC_APP_URL}/work-orders/${qr.quote_token}/quote`

      const html = await renderWorkOrderEmail({
        vendorName:    vendor.name,
        jobTitle:      wo?.title ?? '',
        description:   wo?.description ?? undefined,
        scheduledDate: wo?.needed_by_date
          ? new Date(wo.needed_by_date).toLocaleDateString('en-US', {
              month: 'long', day: 'numeric', year: 'numeric',
            })
          : undefined,
        propertyName:  property?.name ?? '',
        propertyCity:  property?.city ?? undefined,
        propertyState: property?.state ?? undefined,
        portalUrl:     quoteUrl,
      })

      await resend.emails.send(
        {
          from:    FROM,
          to:      vendor.email,
          subject: `Quote request: ${wo?.title}: ${property?.name}`,
          html,
        },
        { idempotencyKey: `wo-quote-requested-${quote_request_id}` }
      )

      logger.info(`Sent quote request to ${vendor.email} for WO ${work_order_id}`)
    })

    return { work_order_id }
  }
)

// ── Quote Submitted ───────────────────────────────────────────────────────────

export const handleWorkOrderQuoteSubmitted = inngest.createFunction(
  {
    id:      'work-order-quote-submitted',
    name:    'Work Order Quote Submitted',
    retries: 2,
  },
  { event: 'work-order/quote-submitted' as const },
  async ({ event, step }) => {
    const { work_order_id, quote_request_id, org_id, quoted_amount, quote_notes } = event.data

    await step.run('notify-pm-of-quote', async () => {
      const supabase = createServiceClient({ system: 'inngest:work-order-events' })

      const { data: wo, error: woError } = await supabase
        .from('work_orders')
        .select('id, title, vendors ( name ), properties ( name )')
        .eq('id', work_order_id)
        .eq('org_id', org_id)
        .single()
      throwIfAnyQueryFailed(
        { site: 'inngest.work-order-quote-submitted.notify-pm-of-quote', orgId: org_id },
        isRealQueryError(woError) ? woError : null,
      )

      if (!wo) return

      const vendor   = unwrapJoin(wo.vendors)
      const property = unwrapJoin(wo.properties)

      const quoteNotesSuffix = quote_notes ? `: ${quote_notes}` : ''

      await createPmNotification(supabase, {
        orgId:     org_id,
        type:      'work_order_quote_received',
        title:     `💬 Quote received: ${wo.title} at ${property?.name}`,
        subtitle:  `${vendor?.name ?? 'Your vendor'} quoted $${quoted_amount.toFixed(2)}${quoteNotesSuffix}`,
        href:      `/maintenance/${work_order_id}`,
        severity:  'amber',
        dedupeKey: `wo-quote-submitted-${quote_request_id}`,
      })
    })

    return { work_order_id, notified: true }
  }
)
