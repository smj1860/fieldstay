import { describe, it, expect } from 'vitest'
import { collectSourceFiles, readCode, rel } from './scan'

// ============================================================================
// The GTM agents' boundaries, as structure rather than as a promise.
//
// The design says three things in prose: an agent never sends anything to a
// person outside the company, never closes or deletes an account (a person does
// that), and never spends model tokens the ledger does not see. Prose is read
// once and forgotten; each of these is a few lines of source that a later
// "just this once" change could add without anyone noticing, so each is scanned
// for here. A new team that genuinely needs one of these capabilities adds its
// file to the matching allowlist below, with a reason, in the same change.
//
// "Agent code" is lib/gtm/** and lib/inngest/functions/gtm-*.ts. The Server
// Actions a PERSON clicks (app/admin/prospects/agents-actions.ts) are
// deliberately out of scope: they are the human side of every one of these rules.
// ============================================================================

const AGENT_FILES = [
  ...collectSourceFiles(['lib/gtm']),
  ...collectSourceFiles(['lib/inngest/functions']).filter((f) => /\/gtm-[^/]+\.tsx?$/.test(f)),
]

/** Modules and strings whose presence means "this code can contact a person". */
const OUTBOUND_SEND = [
  /from\s+['"]@\/lib\/sms\b/,
  /from\s+['"]@\/lib\/resend\b/,
  /from\s+['"]resend['"]/,
  /api\.telnyx\.com/,
  /\bsendSMS\s*\(/,
]

/**
 * Files allowed to write prospect rows. Exactly one: applying a proposal a person
 * approved. Lead Gen PROPOSES contact details and this file saves them, into
 * empty fields only, after the approval. A team that needs to write the funnel
 * adds its file here with the reason, in the same change.
 */
const PROSPECT_WRITERS = new Set<string>([
  'lib/gtm/teams/lead-gen-apply.ts',   // fills EMPTY email/phone from an approved enrichment proposal
  'lib/gtm/teams/queue-apply.ts',      // moves accounts to 'queued' (only) from an approved queue proposal
])

/** The only agent files that may call a model. Each must bill it (see the pairing test). */
const LLM_CALLERS = new Set<string>([
  'lib/gtm/manager/narrate.ts',
  'lib/gtm/manager/interpret.ts',       // reads a person's reply to a brief; billed by gtm-manager-instruction.ts
  'lib/gtm/teams/sales-ops-draft.ts',
])

const PROSPECT_TABLE = /\.from\(\s*['"](prospect_accounts|prospect_contacts|prospect_touches)['"]\s*\)\s*\.(insert|update|upsert|delete)\b/
const PROSPECT_DELETE = /\.from\(\s*['"](prospect_accounts|prospect_contacts)['"]\s*\)\s*\.delete\b/
const CLOSED_STAGE_WRITE = /\bstatus\s*:\s*['"](won|lost|disqualified)['"]/
/** A raw fetch() on a URL that came from a database row is an SSRF hole; agents use safeFetch(). */
const BARE_FETCH = /(?<![\w$.])fetch\s*\(/
const LLM_IMPORT = /from\s+['"](@anthropic-ai\/sdk|@\/lib\/support\/anthropic-client)['"]/

interface Source { path: string; code: string }

function outboundSendViolations(files: readonly Source[]): string[] {
  return files.filter((f) => OUTBOUND_SEND.some((re) => re.test(f.code))).map((f) => f.path)
}

function prospectWriteViolations(files: readonly Source[]): string[] {
  return files.filter((f) => !PROSPECT_WRITERS.has(f.path) && PROSPECT_TABLE.test(f.code)).map((f) => f.path)
}

function closedAccountViolations(files: readonly Source[]): string[] {
  return files.filter((f) => PROSPECT_DELETE.test(f.code) || CLOSED_STAGE_WRITE.test(f.code)).map((f) => f.path)
}

function bareFetchViolations(files: readonly Source[]): string[] {
  return files.filter((f) => BARE_FETCH.test(f.code)).map((f) => f.path)
}

/** What the one prospect writer must contain, and must not. Each is a rule from its own header comment. */
function applyWriterViolations(code: string): string[] {
  const problems: string[] = []
  if (!/\.decided_at\b/.test(code)) problems.push('does not check that a person decided')
  if (!/\.is\(\s*column\s*,\s*null\s*\)/.test(code)) problems.push('does not fill only empty fields')
  if (/\bstatus\s*:/.test(code)) problems.push('names a status')
  if (/\.delete\s*\(/.test(code)) problems.push('deletes')
  return problems
}

/**
 * The queue applier's rules. It is the one agent file that may change a stage, and
 * the stage it may set is 'queued' and nothing else: emailed, replied, won, lost
 * and the rest belong to a person. It also checks that a person decided, guards
 * its own UPDATE with a stage precondition (so a person who moved the account
 * meanwhile wins), and deletes nothing.
 */
function queueWriterViolations(code: string): string[] {
  const problems: string[] = []
  if (!/\.decided_at\b/.test(code)) problems.push('does not check that a person decided')
  const named = [...code.matchAll(/\bstatus\s*:\s*['"](\w+)['"]/g)].map((m) => m[1])
  if (named.some((status) => status !== 'queued')) problems.push('names a stage other than queued')
  if (!/\.in\(\s*['"]status['"]/.test(code)) problems.push('does not guard its own update with a stage precondition')
  if (/\.delete\s*\(/.test(code)) problems.push('deletes')
  return problems
}

/**
 * Sales Ops' promises about its own drafts, as code: whatever the model returns
 * passes checkDraft() before anyone is asked to read it, it is billed, and the
 * draft handler has no `execute` step, so a worker can never "finish" an approved
 * draft by doing something with it. Approval means "good to send"; sending is a
 * person's, from their own mailbox.
 */
function draftHandlerViolations(code: string): string[] {
  const problems: string[] = []
  if (!/\bgenerateDraft\(/.test(code)) problems.push('does not call the drafting model')
  if (!/\bcheckDraft\(/.test(code)) problems.push('never checks the draft against the voice')
  if (!/\brecordUsage\(/.test(code)) problems.push('does not bill the model call')
  if (/\bexecute\s*:/.test(code)) problems.push('has an execute step, so a worker would act on an approved draft')
  return problems
}

/**
 * Sales Ops' promises about its call briefs, as code: a brief is built from facts
 * by the pure builder, no model writes it (so nothing is invented about a
 * stranger's business), and the handler has no `execute` step, so a worker can
 * never act on an approved brief. The call itself is a person on their own phone.
 */
function callBriefViolations(code: string): string[] {
  const problems: string[] = []
  if (!/\bbuildCallBrief\(/.test(code)) problems.push('does not build the brief with the pure builder')
  if (LLM_IMPORT.test(code) || /\bgenerateDraft\(/.test(code)) problems.push('calls a model: a brief is built from facts, not generated')
  if (/\bexecute\s*:/.test(code)) problems.push('has an execute step, so a worker would act on an approved brief')
  return problems
}

/** The builder stays pure: no database, no network, no queue, nothing that could reach a person. */
function briefBuilderViolations(code: string): string[] {
  const problems: string[] = []
  if (/\bsupabase\b|\binngest\b|@\/lib\/sms|@\/lib\/resend/i.test(code)) problems.push('reaches a database, a queue or a sender')
  if (BARE_FETCH.test(code)) problems.push('makes a network call')
  if (LLM_IMPORT.test(code)) problems.push('imports a model client')
  return problems
}

/**
 * The manager's instruction rules, as code. A reply to a brief becomes work only
 * through apply.ts, so that file is held to the three things that keep a manager
 * acting alone (under a standing permission) from being more than a queue writer:
 * every task it creates waits for a person, it never names a requiresApproval of
 * false, it writes no prospect table (it may READ them, to choose which accounts
 * to queue work for), and it imports no sender. And nothing in agent code may switch a
 * standing permission on: that is a person's click, in a Server Action.
 */
function instructionApplierViolations(code: string): string[] {
  const problems: string[] = []
  if (!/requiresApproval:\s*true/.test(code)) problems.push('does not create its tasks as needing approval')
  if (/requiresApproval:(?!\s*true\b)/.test(code)) problems.push('lets a task skip approval')
  if (PROSPECT_TABLE.test(code)) problems.push('writes a prospect table')
  return problems
}

/**
 * The manager's morning plan proposes and nothing else. It writes a row a person
 * approves, so it must never carry anything out itself (no applyAction, no
 * enqueueTask) and never write a row in any state but 'proposed'. Approving the
 * row is what queues work, and that is a person's click.
 */
function planWriterViolations(code: string): string[] {
  const problems: string[] = []
  if (!/status\s*:\s*['"]proposed['"]/.test(code)) problems.push('does not write its plan as a proposal')
  if (/status\s*:\s*['"](applying|applied|approved)['"]/.test(code)) problems.push('writes a plan in a decided state')
  if (/\b(applyAction|enqueueTask)\s*\(/.test(code)) problems.push('carries work out itself instead of proposing it')
  if (!/source\s*:\s*['"]manager['"]/.test(code)) problems.push('does not mark its rows as the manager\'s')
  return problems
}

/**
 * The manager approves routine worker output on a person's behalf (founder's
 * decision, 2026-12-02), and that is a delegation with a line in it: an email
 * draft is the one output a person keeps approving. Three things hold the line.
 * Only lib/gtm/tasks.ts may write an approved status on a task (so every approval
 * goes through one function, with one guard and one note); the list of types it
 * may approve is a single constant; and that constant never names the draft type.
 */
const TASK_APPROVAL_WRITER = 'lib/gtm/tasks.ts'
const APPROVED_STATUS = /status\s*:\s*['"]approved['"]/

function taskApprovalViolations(files: readonly Source[]): string[] {
  return files.filter((f) => APPROVED_STATUS.test(f.code) && f.path !== TASK_APPROVAL_WRITER).map((f) => f.path)
}

function managerApprovalWriterViolations(code: string): string[] {
  const problems: string[] = []
  // Both the single approval and the backlog sweep must take their types from the constant, not a literal list.
  if ((code.match(/MANAGER_APPROVED_TASK_TYPES/g) ?? []).length < 2) problems.push('does not restrict what it approves to the allowed types')
  if (!/\.eq\(\s*['"]status['"]\s*,\s*['"]needs_approval['"]\s*\)/.test(code)) problems.push('does not guard its write with the status it expects')
  return problems
}

function managerApprovedTypesViolations(policyCode: string): string[] {
  const list = /MANAGER_APPROVED_TASK_TYPES[^=]*=\s*\[([^\]]*)\]/.exec(policyCode)?.[1]
  if (list === undefined) return ['the allowed-type list could not be found']
  return /draft_outreach|DRAFT_TASK_TYPE/.test(list) ? ['allows the manager to approve an email draft'] : []
}

const STANDING_GRANT = /\bstanding\s*:\s*true\b/

function standingGrantViolations(files: readonly Source[]): string[] {
  return files.filter((f) => STANDING_GRANT.test(f.code)).map((f) => f.path)
}

function unbilledModelCallers(files: readonly Source[]): string[] {
  return files.filter((f) => LLM_IMPORT.test(f.code) && !LLM_CALLERS.has(f.path)).map((f) => f.path)
}

const sources: Source[] = AGENT_FILES.map((f) => ({ path: rel(f), code: readCode(f) }))

describe('guardrail: GTM agent boundaries', () => {
  it('scans a real set of agent files (a scan of nothing proves nothing)', () => {
    const paths = sources.map((s) => s.path)
    expect(paths).toContain('lib/gtm/tasks.ts')
    expect(paths).toContain('lib/inngest/functions/gtm-manager.ts')
    expect(paths).toContain('lib/inngest/functions/gtm-stall-sweep.ts')
  })

  it('no agent code can contact a person: no email, SMS or Telnyx path is imported', () => {
    expect(
      outboundSendViolations(sources),
      'Agents propose; a person approves; only then does anything go out, through the existing send paths and their gates. ' +
      'Importing a sender here lets an agent skip the approval inbox.',
    ).toEqual([])
  })

  it('no agent code writes the prospect tables, until a team is given that job on purpose', () => {
    expect(
      prospectWriteViolations(sources),
      'A team that needs to write the funnel adds its file to PROSPECT_WRITERS with the reason, in the same change.',
    ).toEqual([])
  })

  it('only the approved-proposal applier writes prospects, and it is held to its own rules', () => {
    const writers = sources.filter((x) => PROSPECT_TABLE.test(x.code)).map((x) => x.path).sort()
    expect(writers).toEqual(['lib/gtm/teams/lead-gen-apply.ts', 'lib/gtm/teams/queue-apply.ts'])
    const apply = sources.find((x) => x.path === 'lib/gtm/teams/lead-gen-apply.ts')!
    expect(applyWriterViolations(apply.code)).toEqual([])
    const queue = sources.find((x) => x.path === 'lib/gtm/teams/queue-apply.ts')!
    expect(queueWriterViolations(queue.code)).toEqual([])
  })

  it('no agent code calls a bare fetch(): URLs from the database go through safeFetch()', () => {
    expect(bareFetchViolations(sources)).toEqual([])
  })

  it('no agent code deletes an account or sets a closed stage: won, lost and disqualified are a person\'s call', () => {
    expect(closedAccountViolations(sources)).toEqual([])
  })

  it('every model call is made from a file that is on the billed list', () => {
    expect(
      unbilledModelCallers(sources),
      'A model call outside LLM_CALLERS has no path to agent_usage, so a daily spend cap cannot see it.',
    ).toEqual([])
  })

  it('the Sales Ops draft handler checks the voice, bills the call, and has no execute step', () => {
    const handler = sources.find((x) => x.path === 'lib/gtm/teams/sales-ops.ts')
    expect(handler, 'lib/gtm/teams/sales-ops.ts should be scanned').toBeDefined()
    expect(draftHandlerViolations(handler!.code)).toEqual([])
  })

  it('the Sales Ops call brief is built from facts, never generated, and a worker never acts on one', () => {
    const handler = sources.find((x) => x.path === 'lib/gtm/teams/sales-ops-calls.ts')
    expect(handler, 'lib/gtm/teams/sales-ops-calls.ts should be scanned').toBeDefined()
    expect(callBriefViolations(handler!.code)).toEqual([])
    const builder = sources.find((x) => x.path === 'lib/gtm/teams/sales-ops-call-brief.ts')
    expect(builder, 'lib/gtm/teams/sales-ops-call-brief.ts should be scanned').toBeDefined()
    expect(briefBuilderViolations(builder!.code)).toEqual([])
  })

  it('the manager applies an instruction only by queueing work that still waits for a person', () => {
    const applier = sources.find((x) => x.path === 'lib/gtm/manager/apply.ts')
    expect(applier, 'lib/gtm/manager/apply.ts should be scanned').toBeDefined()
    expect(instructionApplierViolations(applier!.code)).toEqual([])
  })

  it('the morning plan only proposes: a person\'s approval is what queues anything', () => {
    const planner = sources.find((x) => x.path === 'lib/inngest/functions/gtm-manager-plan.ts')
    expect(planner, 'lib/inngest/functions/gtm-manager-plan.ts should be scanned').toBeDefined()
    expect(planWriterViolations(planner!.code)).toEqual([])
  })

  it('only tasks.ts approves a task on a person\'s behalf, and never an email draft', () => {
    expect(taskApprovalViolations(sources), 'Route every manager approval through approveAsManager() or approveRoutineBacklog().').toEqual([])
    const tasks = sources.find((x) => x.path === TASK_APPROVAL_WRITER)
    expect(tasks, 'lib/gtm/tasks.ts should be scanned').toBeDefined()
    expect(managerApprovalWriterViolations(tasks!.code)).toEqual([])
    const policy = sources.find((x) => x.path === 'lib/gtm/policy.ts')
    expect(policy, 'lib/gtm/policy.ts should be scanned').toBeDefined()
    expect(managerApprovedTypesViolations(policy!.code), 'An email a person may send under their own name stays a person\'s approval.').toEqual([])
  })

  it('no agent code grants a standing permission: only a person\'s click does', () => {
    expect(
      standingGrantViolations(sources),
      'A standing permission is the person saying "do this on your own". It is written by setStandingPermission() ' +
      '(a Server Action behind requirePlatformAdmin), never by the manager, or it would be granting itself authority.',
    ).toEqual([])
  })

  it('every function that triggers a model call also records its usage', () => {
    const manager = sources.find((s) => s.path === 'lib/inngest/functions/gtm-manager.ts')!
    expect(manager.code).toContain('narrateBrief(')
    expect(manager.code).toContain('recordUsage(')
    const reply = sources.find((s) => s.path === 'lib/inngest/functions/gtm-manager-instruction.ts')!
    expect(reply.code).toContain('interpretInstruction(')
    expect(reply.code).toContain('recordUsage(')
  })

  // A scan that passes because it is broken looks exactly like one that passes
  // because the tree is clean, so each rule is shown to FIRE on a violation and
  // to stay quiet on a control.
  describe('fire-checks: each rule catches a violation and ignores a clean control', () => {
    const src = (code: string): Source[] => [{ path: 'lib/gtm/fixture.ts', code }]

    it('outbound send', () => {
      expect(outboundSendViolations(src(`import { sendSMS } from '@/lib/sms/telnyx'`))).toHaveLength(1)
      expect(outboundSendViolations(src(`import { Resend } from 'resend'`))).toHaveLength(1)
      expect(outboundSendViolations(src(`fetch('https://api.telnyx.com/v2/messages')`))).toHaveLength(1)
      expect(outboundSendViolations(src(`import { reportError } from '@/lib/observability/report-error'`))).toEqual([])
    })

    it('prospect writes, whatever the whitespace', () => {
      expect(prospectWriteViolations(src(`await supabase.from('prospect_accounts').update({ notes: 'x' })`))).toHaveLength(1)
      expect(prospectWriteViolations(src(`await supabase\n  .from("prospect_contacts")\n  .insert({})`))).toHaveLength(1)
      expect(prospectWriteViolations(src(`await supabase.from('prospect_accounts').select('id')`))).toEqual([])
      expect(prospectWriteViolations(src(`await supabase.from('agent_tasks').update({})`))).toEqual([])
    })

    it('closing or deleting an account', () => {
      expect(closedAccountViolations(src(`supabase.from('prospect_accounts').delete().eq('id', id)`))).toHaveLength(1)
      expect(closedAccountViolations(src(`update({ status: 'won' })`))).toHaveLength(1)
      expect(closedAccountViolations(src(`update({ status: "disqualified" })`))).toHaveLength(1)
      // Reading the closed stages to count them is fine: no `status:` assignment.
      expect(closedAccountViolations(src(`const CLOSED = ['won', 'lost', 'disqualified']`))).toEqual([])
      expect(closedAccountViolations(src(`update({ status: 'emailed' })`))).toEqual([])
    })

    it('a bare fetch, but not safeFetch or a method named fetch', () => {
      expect(bareFetchViolations(src(`const r = await fetch(url)`))).toHaveLength(1)
      expect(bareFetchViolations(src(`const r = await safeFetch(url)`))).toEqual([])
      expect(bareFetchViolations(src(`await client.fetch(url)`))).toEqual([])
    })

    it('the applier rules: no decision check, no empty-only fill, a status, a delete', () => {
      const good = `if (!task.decided_at) throw 1; await q.update(p).is(column, null)`
      expect(applyWriterViolations(good)).toEqual([])
      expect(applyWriterViolations(`await q.update(p).is(column, null)`)).toContain('does not check that a person decided')
      expect(applyWriterViolations(`task.decided_at; await q.update(p)`)).toContain('does not fill only empty fields')
      expect(applyWriterViolations(`${good}; update({ status: 'emailed' })`)).toContain('names a status')
      expect(applyWriterViolations(`${good}; q.delete()`)).toContain('deletes')
    })

    it('the queue applier rules', () => {
      const good = `if (!task.decided_at) throw new Error('x'); await q.update({ status: 'queued' }).in('id', ids).in('status', PRE)`
      expect(queueWriterViolations(good)).toEqual([])
      expect(queueWriterViolations(good.replace('task.decided_at', 'task.id'))).toContain('does not check that a person decided')
      expect(queueWriterViolations(good.replace("'queued'", "'emailed'"))).toContain('names a stage other than queued')
      expect(queueWriterViolations(`${good}; update({ status: "won" })`)).toContain('names a stage other than queued')
      expect(queueWriterViolations(good.replace(".in('status', PRE)", ''))).toContain('does not guard its own update with a stage precondition')
      expect(queueWriterViolations(`${good}; q.delete()`)).toContain('deletes')
    })

    it('the draft handler rules', () => {
      const good = `const c = await generateDraft(b); await recordUsage(s, u); const i = checkDraft(c.draft); export const h = { run }`
      expect(draftHandlerViolations(good)).toEqual([])
      expect(draftHandlerViolations(good.replace('checkDraft(', 'skip('))).toContain('never checks the draft against the voice')
      expect(draftHandlerViolations(good.replace('recordUsage(', 'skip('))).toContain('does not bill the model call')
      expect(draftHandlerViolations(good.replace('generateDraft(', 'skip('))).toContain('does not call the drafting model')
      expect(draftHandlerViolations(`${good.replace('{ run }', '{ run, execute: send }')}`)).toContain('has an execute step, so a worker would act on an approved draft')
    })

    it('the call brief rules', () => {
      const good = `const b = buildCallBrief(facts); export const h = { run }`
      expect(callBriefViolations(good)).toEqual([])
      expect(callBriefViolations(`const b = 1`)).toContain('does not build the brief with the pure builder')
      expect(callBriefViolations(`${good}; await generateDraft(x)`)).toContain('calls a model: a brief is built from facts, not generated')
      expect(callBriefViolations(`${good}; import Anthropic from '@anthropic-ai/sdk'`)).toContain('calls a model: a brief is built from facts, not generated')
      expect(callBriefViolations(good.replace('{ run }', '{ run, execute: dial }'))).toContain('has an execute step, so a worker would act on an approved brief')
    })

    it('the brief builder stays pure', () => {
      expect(briefBuilderViolations(`export const buildCallBrief = () => 1`)).toEqual([])
      expect(briefBuilderViolations(`await supabase.from('x')`)).toContain('reaches a database, a queue or a sender')
      expect(briefBuilderViolations(`import { sendSMS } from '@/lib/sms/telnyx'`)).toContain('reaches a database, a queue or a sender')
      expect(briefBuilderViolations(`await fetch(u)`)).toContain('makes a network call')
      expect(briefBuilderViolations(`import { getAnthropicClient } from '@/lib/support/anthropic-client'`)).toContain('imports a model client')
    })

    it('the instruction applier rules', () => {
      const good = `enqueueTask(s, { requiresApproval: true })`
      expect(instructionApplierViolations(good)).toEqual([])
      expect(instructionApplierViolations(`enqueueTask(s, {})`)).toContain('does not create its tasks as needing approval')
      expect(instructionApplierViolations(`${good}; enqueueTask(s, { requiresApproval: false })`)).toContain('lets a task skip approval')
      expect(instructionApplierViolations(`${good}; enqueueTask(s, { requiresApproval: skip })`)).toContain('lets a task skip approval')
      expect(instructionApplierViolations(`${good}; supabase.from('prospect_accounts').update({})`)).toContain('writes a prospect table')
      // Reading accounts to choose which to queue work for is the point of the batch actions: only writing is refused.
      expect(instructionApplierViolations(`${good}; supabase.from('prospect_accounts').select('id')`)).toEqual([])
    })

    it('the morning plan rules', () => {
      const good = `insert({ source: 'manager', status: 'proposed', proposal })`
      expect(planWriterViolations(good)).toEqual([])
      expect(planWriterViolations(`insert({ source: 'manager' })`)).toContain('does not write its plan as a proposal')
      expect(planWriterViolations(`${good}; update({ status: 'applied' })`)).toContain('writes a plan in a decided state')
      expect(planWriterViolations(`${good}; await applyAction(s, a, c)`)).toContain('carries work out itself instead of proposing it')
      expect(planWriterViolations(`${good}; await enqueueTask(s, {})`)).toContain('carries work out itself instead of proposing it')
      expect(planWriterViolations(`insert({ status: 'proposed' })`)).toContain('does not mark its rows as the manager\'s')
    })

    it('the manager approval rules', () => {
      expect(taskApprovalViolations([{ path: 'lib/gtm/tasks.ts', code: `update({ status: 'approved' })` }])).toEqual([])
      expect(taskApprovalViolations([{ path: 'lib/gtm/worker.ts', code: `update({ status: 'approved' })` }])).toEqual(['lib/gtm/worker.ts'])
      expect(taskApprovalViolations([{ path: 'lib/gtm/worker.ts', code: `update({ status: "approved" })` }])).toEqual(['lib/gtm/worker.ts'])

      const good = `.in('task_type', [...MANAGER_APPROVED_TASK_TYPES]); includes(MANAGER_APPROVED_TASK_TYPES); .eq('status', 'needs_approval')`
      expect(managerApprovalWriterViolations(good)).toEqual([])
      expect(managerApprovalWriterViolations(good.replace('includes(MANAGER_APPROVED_TASK_TYPES)', ''))).toContain('does not restrict what it approves to the allowed types')
      expect(managerApprovalWriterViolations(good.replace(".eq('status', 'needs_approval')", ''))).toContain('does not guard its write with the status it expects')

      expect(managerApprovedTypesViolations(`export const MANAGER_APPROVED_TASK_TYPES: readonly string[] = ['enrich_account', 'call_brief']`)).toEqual([])
      expect(managerApprovedTypesViolations(`export const MANAGER_APPROVED_TASK_TYPES: readonly string[] = ['enrich_account', 'draft_outreach']`)).toContain('allows the manager to approve an email draft')
      expect(managerApprovedTypesViolations(`export const MANAGER_APPROVED_TASK_TYPES: readonly string[] = [DRAFT_TASK_TYPE]`)).toContain('allows the manager to approve an email draft')
      expect(managerApprovedTypesViolations(`const nothing = 1`)).toEqual(['the allowed-type list could not be found'])
    })

    it('a standing permission written by agent code', () => {
      expect(standingGrantViolations(src(`upsert({ action_kind: k, standing: true })`))).toHaveLength(1)
      expect(standingGrantViolations(src(`.eq('standing', true)`))).toEqual([])
      expect(standingGrantViolations(src(`upsert({ standing: false })`))).toEqual([])
    })

    it('an unbilled model caller', () => {
      expect(unbilledModelCallers(src(`import Anthropic from '@anthropic-ai/sdk'`))).toHaveLength(1)
      expect(unbilledModelCallers(src(`import { getAnthropicClient } from '@/lib/support/anthropic-client'`))).toHaveLength(1)
      expect(unbilledModelCallers([{ path: 'lib/gtm/manager/narrate.ts', code: `import { getAnthropicClient } from '@/lib/support/anthropic-client'` }])).toEqual([])
    })
  })
})
