import { describe, it, expect } from 'vitest'
import {
  AUTO_APPROVAL_PAUSE_AT, MANAGER_APPROVED_TASK_TYPES, autoApprovalPaused, budgetVerdict, centralDateKey, centralDayStart,
  childDepth, draftAllowance, draftCapVerdict, estimateCostCents, finishStatus, isTeamRunnable, managerMayApprove,
  type TeamSetting,
} from '@/lib/gtm/policy'
import { MAX_TASK_DEPTH, type SettingsTeam } from '@/lib/gtm/constants'

const row = (team: SettingsTeam, enabled: boolean): TeamSetting => ({
  team, enabled, autonomy: 'propose_only', daily_task_cap: 50, daily_cost_cap_cents: 500,
})

describe('isTeamRunnable', () => {
  it('needs BOTH the master switch and the team on', () => {
    expect(isTeamRunnable([row('global', true), row('lead_gen', true)], 'lead_gen')).toBe(true)
    expect(isTeamRunnable([row('global', false), row('lead_gen', true)], 'lead_gen')).toBe(false)
    expect(isTeamRunnable([row('global', true), row('lead_gen', false)], 'lead_gen')).toBe(false)
  })

  // The inverse default would let an empty or unreadable settings table switch every agent on.
  it('reads a missing row as OFF, never on', () => {
    expect(isTeamRunnable([], 'lead_gen')).toBe(false)
    expect(isTeamRunnable([row('global', true)], 'lead_gen')).toBe(false)
    expect(isTeamRunnable([row('lead_gen', true)], 'lead_gen')).toBe(false)
  })
})

describe('childDepth', () => {
  it('starts a manager or human origin at 0 and counts each handoff', () => {
    expect(childDepth(null)).toBe(0)
    expect(childDepth(0)).toBe(1)
    expect(childDepth(MAX_TASK_DEPTH - 1)).toBe(MAX_TASK_DEPTH)
  })

  it('refuses to go past the ceiling, and refuses nonsense', () => {
    expect(childDepth(MAX_TASK_DEPTH)).toBeNull()
    expect(childDepth(-1)).toBeNull()
    expect(childDepth(1.5)).toBeNull()
  })

  it('matches the CHECK in the schema', () => {
    expect(MAX_TASK_DEPTH).toBe(4)
  })
})

describe('budgetVerdict', () => {
  const base = { tasksToday: 0, taskCap: 10, spentCents: 0, costCapCents: 100 }

  it('is ok under both ceilings', () => {
    expect(budgetVerdict(base)).toBe('ok')
  })

  it('stops at a ceiling rather than one past it', () => {
    expect(budgetVerdict({ ...base, tasksToday: 10 })).toBe('task_cap')
    expect(budgetVerdict({ ...base, spentCents: 100 })).toBe('cost_cap')
  })

  it('reports the spend ceiling first, since it is the one that bills', () => {
    expect(budgetVerdict({ ...base, tasksToday: 10, spentCents: 100 })).toBe('cost_cap')
  })

  // A cap of 0 must mean "do nothing today", not "unlimited".
  it('treats a cap of zero as no work allowed', () => {
    expect(budgetVerdict({ ...base, taskCap: 0 })).toBe('task_cap')
    expect(budgetVerdict({ ...base, costCapCents: 0 })).toBe('cost_cap')
  })
})

describe('finishStatus', () => {
  it('lets a propose-only team finish nothing itself, whatever the task says', () => {
    expect(finishStatus({ requiresApproval: false, autonomy: 'propose_only' })).toBe('needs_approval')
    expect(finishStatus({ requiresApproval: true,  autonomy: 'propose_only' })).toBe('needs_approval')
  })

  it('lets the per-task flag ask for MORE review, never less', () => {
    expect(finishStatus({ requiresApproval: true,  autonomy: 'auto_low_risk' })).toBe('needs_approval')
    expect(finishStatus({ requiresApproval: false, autonomy: 'auto_low_risk' })).toBe('done')
  })
})

describe('estimateCostCents', () => {
  it('prices a Haiku call from the reported tokens', () => {
    // 1,000 in at $1/M + 500 out at $5/M = $0.0035 = 0.35 cents
    expect(estimateCostCents('claude-haiku-4-5-20251001', 1_000, 500)).toBe(0.35)
  })

  it('prices an unknown model at the dearest rate so a cap errs toward stopping', () => {
    const unknown = estimateCostCents('some-new-model', 1_000_000, 0)
    expect(unknown).toBe(estimateCostCents('claude-opus-9', 1_000_000, 0))
    expect(unknown).toBeGreaterThan(estimateCostCents('claude-haiku-4-5', 1_000_000, 0))
  })

  it('never returns a negative amount', () => {
    expect(estimateCostCents('claude-haiku', -5, -5)).toBe(0)
  })
})

describe('the Central Time day the caps reset on', () => {
  it('starts the day at local midnight, in standard time', () => {
    // 20:00Z in November is 14:00 CST (UTC-6), so the day began at 06:00Z.
    expect(centralDayStart(new Date('2026-11-18T20:00:00Z')).toISOString()).toBe('2026-11-18T06:00:00.000Z')
  })

  it('starts the day at local midnight, in daylight time', () => {
    // 20:00Z in July is 15:00 CDT (UTC-5), so the day began at 05:00Z.
    expect(centralDayStart(new Date('2026-07-15T20:00:00Z')).toISOString()).toBe('2026-07-15T05:00:00.000Z')
  })

  it('keeps an early-UTC instant on the previous Central day', () => {
    // 03:00Z on the 19th is still 21:00 CST on the 18th.
    expect(centralDateKey(new Date('2026-11-19T03:00:00Z'))).toBe('2026-11-18')
    expect(centralDayStart(new Date('2026-11-19T03:00:00Z')).toISOString()).toBe('2026-11-18T06:00:00.000Z')
  })

  it('gives the same key for every instant of one Central day', () => {
    expect(centralDateKey(new Date('2026-11-18T06:00:00Z'))).toBe(centralDateKey(new Date('2026-11-19T05:59:59Z')))
  })
})


describe('what the manager may approve', () => {
  it('covers the routine outputs and exactly those', () => {
    expect([...MANAGER_APPROVED_TASK_TYPES].sort()).toEqual(['call_brief', 'enrich_account', 'queue_candidates', 'weekly_funnel_report'])
    for (const type of MANAGER_APPROVED_TASK_TYPES) expect(managerMayApprove(type)).toBe(true)
  })

  // The founder's line: an email a person may send under their own name is the one thing a person still approves.
  it('never includes an email draft', () => {
    expect(managerMayApprove('draft_outreach')).toBe(false)
    expect(managerMayApprove('anything_new')).toBe(false)
  })
})

describe('autoApprovalPaused', () => {
  it('pauses when enough of the manager\'s recent approvals then failed', () => {
    expect(autoApprovalPaused(['failed', 'failed', 'failed'])).toBe(AUTO_APPROVAL_PAUSE_AT === 3)
    expect(autoApprovalPaused(['failed', 'done', 'failed', 'done', 'failed'])).toBe(true)
  })

  it('does not pause on a couple of failures, or on work still in flight', () => {
    expect(autoApprovalPaused(['failed', 'failed', 'done', 'done'])).toBe(false)
    expect(autoApprovalPaused(['approved', 'approved', 'in_progress', 'failed', 'failed'])).toBe(false)
    expect(autoApprovalPaused([])).toBe(false)
  })

  it('judges only the latest window, so old failures stop counting', () => {
    const recentGood = Array.from({ length: 10 }, () => 'done')
    expect(autoApprovalPaused([...recentGood, 'failed', 'failed', 'failed'])).toBe(false)
  })
})

describe('the daily draft allowance', () => {
  it('is ok under both ceilings', () => {
    expect(draftCapVerdict({ createdToday: 5, waiting: 5 })).toBe('ok')
  })

  it('stops at the daily number the agents started', () => {
    expect(draftCapVerdict({ createdToday: 6, waiting: 0 })).toBe('daily_cap')
  })

  it('stops while a full pile waits on a person, so a missed day does not become a backlog', () => {
    expect(draftCapVerdict({ createdToday: 0, waiting: 6 })).toBe('pile_cap')
  })

  it('counts how many more are allowed, never below zero', () => {
    expect(draftAllowance({ createdToday: 0, waiting: 0 })).toBe(6)
    expect(draftAllowance({ createdToday: 4, waiting: 1 })).toBe(2)
    expect(draftAllowance({ createdToday: 2, waiting: 5 })).toBe(1)
    expect(draftAllowance({ createdToday: 9, waiting: 9 })).toBe(0)
  })
})
