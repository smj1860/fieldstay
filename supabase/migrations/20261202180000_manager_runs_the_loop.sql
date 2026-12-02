-- The manager runs the agents on its own (founder's decision, 2026-12-02): the only
-- thing a person approves is an email draft.
--
-- Two things in this file.
--
-- 1. A seventh instruction type, draft_first_touch (the manager asks Sales Ops for
--    first emails to queued accounts, as many as the daily draft limit allows).
--    The playbook CHECK must admit it. Same shape as 20261124180000.
--
-- 2. The founder's standing permission for every type. A standing permission is a
--    person's grant, and nothing in agent code may write one (that is held by
--    unit/guardrails/gtm-agent-boundaries). The founder gave it, in words, for all
--    seven types at once, so it is recorded here as data: granted_by is the first
--    platform staff admin (platform_staff, role = 'admin', the table behind
--    is_platform_staff_admin()). Each is still revocable one at a time from the
--    dashboard, and the master switch still stops everything. On a database with no
--    staff admin (a fresh E2E project) granted_by stays NULL and the grants are
--    still written, which is harmless: the manager is off there.
--
-- Idempotent throughout, per the migration rules in CLAUDE.md.

ALTER TABLE public.manager_playbook DROP CONSTRAINT IF EXISTS manager_playbook_kind_check;
ALTER TABLE public.manager_playbook
  ADD CONSTRAINT manager_playbook_kind_check CHECK (action_kind IN (
    'requeue_failed', 'run_funnel_report', 'propose_queue_candidates',
    'redraft_rejected', 'enrich_ownerrez', 'draft_meeting_requests',
    'draft_first_touch'
  ));

INSERT INTO public.manager_playbook (action_kind, standing, granted_by, granted_at, updated_at)
SELECT kind, true,
       (SELECT user_id FROM public.platform_staff WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1),
       now(), now()
FROM unnest(ARRAY[
  'requeue_failed', 'run_funnel_report', 'propose_queue_candidates',
  'redraft_rejected', 'enrich_ownerrez', 'draft_meeting_requests',
  'draft_first_touch'
]) AS kind
ON CONFLICT (action_kind) DO UPDATE
  SET standing   = true,
      granted_by = COALESCE(public.manager_playbook.granted_by, EXCLUDED.granted_by),
      granted_at = COALESCE(public.manager_playbook.granted_at, EXCLUDED.granted_at),
      updated_at = now();
