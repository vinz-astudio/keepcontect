-- ADR-0046 (human 2026-12-16, "一律要确认平安") and its two additions (human 2026-12-25):
-- once an alert is open, only the subject's own confirmation on the 「是否平安」 page
-- fully resolves it.
--
--   * Own qualified activity no longer resolves an alert. It holds escalation instead
--     (addition 1: "停止升级，不解除") and reminds the subject once to confirm.
--   * A responder's 「暂报平安」 no longer resolves an alert. It stops escalation and waits
--     for the subject (addition 2: "停止升级，等本人确认").
--   * The legacy sleep-grace loop no longer resolves silence alerts; escalation of a legacy
--     silence alert waits while sleep is relaxed instead.
--
-- Why a hold is a moving deadline and not a permanent stop: neither engine raises a new
-- alert while one is open (process_escalations and maybe_open_passive_checkin_alert both
-- check "no open alert"). A permanent stop would blind monitoring for as long as the
-- subject does not confirm. So activity sets next_deadline = last qualified activity +
-- the account's silence allowance. While the subject stays active, escalation stays
-- stopped; renewed silence resumes escalation from the current stage. Activity older than
-- a responder's 暂报平安 does not re-arm it.
--
-- Unchanged: the subject's explicit confirmation (private.confirm_subject_safety, behind
-- acknowledge_safe / acknowledge_safe_with_pattern / resolve_my_alert /
-- acknowledge_notification_safe) still resolves and restarts the passive epoch; SOS still
-- needs that explicit confirmation; an active guardian's pattern requirement still means
-- activity is not taken as the ward's answer (so it does not hold escalation either); the
-- device-loss terminal cap (20261101213426) and its table trigger.
--
-- Functions replaced. Compare each with production (whitespace-insensitive md5 of
-- pg_get_functiondef) before applying; if production differs, stop and re-base:
--   private.resolve_activity_alerts(uuid)  from 20260923054905_activity_auto_resolution_guardian_pattern.sql
--   public.process_escalations()           from 20261101213426_cap_device_loss_below_terminal.sql
--   public.resolve_alert(uuid)             from 20260808160000_baseline_from_production.sql
-- Constraint replaced: public.alert_events.alert_events_kind_check (baseline), adds
-- 'activity_held' and 'provisional_safe'.
--
-- Notification kinds:
--   self (existing, alert push to the subject)  reminder after a hold or a 暂报平安;
--     params.reason = 'activity_held' | 'provisional_safe'. Existing clients render the
--     generic self copy; iOS alert pushes show the server body.
--   activity_held (new, to responders already notified on the alert)
--   provisional_safe (new, to watchers, guardians and responders)
--   Clients that do not know a kind show the server body.

ALTER TABLE public.alert_events DROP CONSTRAINT IF EXISTS alert_events_kind_check;
ALTER TABLE public.alert_events ADD CONSTRAINT alert_events_kind_check CHECK (kind = ANY (ARRAY[
  'raised','escalated','on_it','confirmed_safe','resolved','auto_resolved',
  'activity_held','provisional_safe']));

-- ---------------------------------------------------------------------------
-- 1. Own activity holds escalation; it never resolves.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.resolve_activity_alerts(_user uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE r record; _count integer:=0; _name text; _resume interval; _due timestamptz;
  _notified boolean:=false;
BEGIN
  IF _user IS NULL OR (auth.uid() IS NOT NULL AND auth.uid()<>_user) THEN RETURN 0; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kc:alert-policy:'||_user::text,0));
  -- The passive evaluator takes the account before touching alerts.
  PERFORM 1 FROM public.passive_checkin_accounts WHERE user_id=_user FOR UPDATE;
  -- An active guardian requires an explicit pattern: activity is not the ward's answer.
  IF private.guardian_requires_pattern(_user) THEN RETURN 0; END IF;

  -- How long renewed silence must last before escalation resumes: the same allowance
  -- that opened the alert. Passive accounts: every miss of the chain; legacy: threshold.
  SELECT pg_catalog.make_interval(mins => c.interval_minutes*greatest(coalesce(c.consecutive_misses,1),1))
    INTO _resume
  FROM public.passive_checkin_accounts a
  JOIN public.passive_checkin_contract_versions c ON c.id=a.active_contract_version_id
  WHERE a.user_id=_user AND a.engine_mode='passive_checkin' AND coalesce(c.interval_minutes,0)>0;
  _resume:=coalesce(_resume,private.silence_threshold(_user));
  IF _resume IS NULL THEN RETURN 0; END IF;

  FOR r IN SELECT a.id,a.next_deadline,
      (SELECT max(b.at) FROM public.behavior_pings b
        WHERE b.user_id=a.user_id AND b.ingest_version=2
          AND b.kind IN('app','interaction','steps','unlock','manual_checkin')
          AND b.source IN('installed_pwa','tauri','capacitor','shortcut','manual','app')
          -- Activity before the alert, or before a responder's 暂报平安, is not new.
          AND b.at>=greatest(a.opened_at,coalesce((SELECT max(e.at) FROM public.alert_events e
                WHERE e.alert_id=a.id AND e.kind='provisional_safe'),a.opened_at))
          AND b.received_at>=a.opened_at
          AND b.at<=b.received_at AND b.received_at<=clock_timestamp()
          AND b.received_at-b.at<=interval '5 minutes') AS last_at,
      EXISTS(SELECT 1 FROM public.alert_events e WHERE e.alert_id=a.id AND e.kind='activity_held') AS held_before
    FROM public.alerts a
    WHERE a.user_id=_user AND a.status='open' AND a.cause IN('silence','dark_device','concern')
    FOR UPDATE OF a
  LOOP
    IF r.last_at IS NULL THEN CONTINUE; END IF;
    _due:=r.last_at+_resume;
    -- Defer only into the future and only later than the current clock; never pull a
    -- deadline earlier.
    IF _due<=clock_timestamp() OR (r.next_deadline IS NOT NULL AND r.next_deadline>=_due) THEN
      CONTINUE;
    END IF;
    UPDATE public.alerts SET next_deadline=_due,updated_at=clock_timestamp()
    WHERE id=r.id AND status='open';
    IF NOT FOUND THEN CONTINUE; END IF;
    _count:=_count+1;
    IF r.held_before THEN CONTINUE; END IF;

    -- First hold of this alert: say it once.
    INSERT INTO public.alert_events(alert_id,kind,note) VALUES(r.id,'activity_held','qualified_subject_activity');
    -- Withdraw queued notices that have not gone out; keep what responders already have.
    UPDATE public.notifications SET read_at=coalesce(read_at,clock_timestamp()),
      delivery_outcome='no_target',pushed_at=clock_timestamp(),delivery_lease_expiry=NULL
    WHERE alert_id=r.id AND pushed_at IS NULL AND kind IN('self','concern','group','community','terminal');
    SELECT coalesce(display_name,'') INTO _name FROM public.profiles WHERE id=_user;
    INSERT INTO public.notifications(recipient_id,alert_id,kind,body,params)
    VALUES(_user,r.id,'self','检测到你在使用手机。请打开「是否平安」页面长按确认，告警才会解除。',
      jsonb_build_object('name',coalesce(_name,''),'reason','activity_held'));
    INSERT INTO public.notifications(recipient_id,alert_id,kind,body,params)
    SELECT DISTINCT n.recipient_id,r.id,'activity_held',
      '检测到 '||coalesce(nullif(_name,''),'成员')||' 有新活动，告警暂停升级，等本人确认平安。',
      jsonb_build_object('target',coalesce(_name,''),'reason','qualified_subject_activity')
    FROM public.notifications n
    WHERE n.alert_id=r.id AND n.kind IN('group','community','terminal','concern') AND n.recipient_id<>_user;
    _notified:=true;
  END LOOP;
  IF _notified THEN PERFORM private.trigger_push_dispatch(); END IF;
  RETURN _count;
END;
$$;
REVOKE ALL ON FUNCTION private.resolve_activity_alerts(uuid) FROM PUBLIC,anon,authenticated;
COMMENT ON FUNCTION private.resolve_activity_alerts(uuid) IS
  'ADR-0046: does NOT resolve. Qualified own activity on an open silence/dark_device/concern '
  'alert holds escalation (next_deadline = last activity + silence allowance) and reminds the '
  'subject once. Only the subject''s explicit confirmation resolves. Name kept so callers '
  '(apply_liveness_side_effects, process_escalations) need no change.';

-- ---------------------------------------------------------------------------
-- 2. Escalation: no automatic resolution; respect holds; legacy silence waits for wake.
--    Body copied from 20261101213426 (the newest), changes marked ADR-0046.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.process_escalations()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  _self_grace CONSTANT interval:=interval '30 minutes';
  _group_dur CONSTANT interval:=interval '1 hour';
  _comm_dur CONSTANT interval:=interval '2 hours';
  r record; _aid uuid; _new text; _kind text; _triggered boolean:=false;
BEGIN
  FOR r IN SELECT DISTINCT user_id FROM public.alerts WHERE status='open' LOOP BEGIN
    PERFORM private.resolve_activity_alerts(r.user_id);
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO private.job_failures(job_name,subject_id,sqlstate,message)
    VALUES('process_escalations',r.user_id,SQLSTATE,SQLERRM);
  END; END LOOP;
  IF to_regclass('private.passive_checkin_runtime_control') IS NOT NULL
     AND (SELECT NOT globally_disabled FROM private.passive_checkin_runtime_control WHERE singleton) THEN
    BEGIN
      PERFORM public.process_passive_checkins();
    EXCEPTION WHEN OTHERS THEN
      INSERT INTO private.job_failures(job_name,subject_id,sqlstate,message)
      VALUES('process_passive_checkins',NULL,SQLSTATE,SQLERRM);
    END;
  END IF;
  -- ADR-0046: the sleep_grace loop that resolved legacy silence alerts is removed.
  -- Such an alert now waits (see the escalation loop below) and stays open.

  FOR r IN
    SELECT ds.user_id,(now()-ds.last_heartbeat_at)>interval '18 hours' AS is_dark
    FROM public.device_state ds
    WHERE (now()-ds.last_heartbeat_at>interval '18 hours' OR (
      NOT private.sleep_relaxed(ds.user_id,now()) AND now()-(
        SELECT coalesce(max(received_at),to_timestamp(0)) FROM public.behavior_pings
        WHERE user_id=ds.user_id AND ingest_version=2
          AND abs(extract(epoch FROM(received_at-at)))<=300
      )>private.silence_threshold(ds.user_id)))
      AND EXISTS(SELECT 1 FROM public.group_members gm WHERE gm.user_id=ds.user_id AND gm.monitored AND gm.status='active')
      AND NOT EXISTS(SELECT 1 FROM public.alerts a WHERE a.user_id=ds.user_id AND a.status='open')
      AND NOT EXISTS(SELECT 1 FROM public.passive_checkin_accounts p
        WHERE p.user_id=ds.user_id AND p.engine_mode='passive_checkin')
      AND NOT EXISTS(SELECT 1 FROM public.alerts recent WHERE recent.user_id=ds.user_id
        AND recent.status='resolved' AND recent.cause IN('silence','dark_device')
        AND recent.resolved_by IS NOT NULL AND recent.resolved_by<>recent.user_id
        AND recent.resolved_at>now()-_self_grace)
      AND NOT EXISTS(SELECT 1 FROM public.gm_mutes mute WHERE mute.user_id=ds.user_id
        AND(mute.muted_until IS NULL OR mute.muted_until>now()))
  LOOP BEGIN
    INSERT INTO public.alerts(user_id,cause,stage,stage_entered_at,next_deadline)
    VALUES(r.user_id,CASE WHEN r.is_dark THEN 'dark_device' ELSE 'silence' END,'self',now(),now()+_self_grace)
    RETURNING id INTO _aid;
    INSERT INTO public.alert_events(alert_id,kind) VALUES(_aid,'raised');
    PERFORM private.notify_stage(_aid,r.user_id,'self'); _triggered:=true;
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO private.job_failures(job_name,subject_id,sqlstate,message)
    VALUES('process_escalations',r.user_id,SQLSTATE,SQLERRM);
  END; END LOOP;

  FOR r IN SELECT * FROM public.alerts a WHERE status='open' AND next_deadline IS NOT NULL
    AND next_deadline<=now() AND coalesce(paused_until,to_timestamp(0))<=now()
    AND (NOT EXISTS(SELECT 1 FROM private.passive_alert_causal_windows c WHERE c.alert_id=a.id)
      OR NOT EXISTS(
        SELECT 1 FROM public.passive_checkin_accounts p
        WHERE p.user_id=a.user_id AND private.passive_sleep_relaxed(a.user_id,p.active_contract_version_id,now())
      ))
    -- ADR-0046: a legacy silence alert waits while sleep is relaxed instead of being
    -- resolved by sleep grace (same scope the removed loop had).
    AND NOT (a.cause='silence'
      AND NOT EXISTS(SELECT 1 FROM private.passive_alert_causal_windows c WHERE c.alert_id=a.id)
      AND NOT private.guardian_requires_pattern(a.user_id)
      AND private.sleep_relaxed(a.user_id,now()))
  LOOP BEGIN
    PERFORM private.resolve_activity_alerts(r.user_id);
    _new:=CASE r.stage WHEN 'self' THEN 'group' WHEN 'group' THEN 'community'
      WHEN 'community' THEN 'terminal' ELSE 'terminal' END;
    -- Same lookup as private.notify_stage: the kind of the last causal window.
    _kind:=NULL;
    SELECT causal_window.miss_kind INTO _kind
    FROM private.passive_alert_causal_windows AS causal
    JOIN public.passive_checkin_windows AS causal_window ON causal_window.id=causal.window_id
    WHERE causal.alert_id=r.id
    ORDER BY causal_window.ordinal DESC LIMIT 1;
    IF _new='terminal' AND (r.cause='dark_device'
        OR _kind IN('device_unreachable','collection_restricted')) THEN
      -- Losing the device, or not being allowed to look, is not evidence about the person:
      -- hold at the current stage, stop the clock, send nothing, and never unlock the
      -- address or emergency contacts.
      UPDATE public.alerts SET next_deadline=NULL,updated_at=now()
      WHERE id=r.id AND status='open' AND stage=r.stage
        AND next_deadline IS NOT NULL AND next_deadline<=now();
      CONTINUE;
    END IF;
    -- ADR-0046: re-check the deadline. resolve_activity_alerts above may just have held
    -- this alert (deadline moved into the future); r is the stale loop record.
    UPDATE public.alerts SET stage=_new,stage_entered_at=now(),paused_until=NULL,paused_by=NULL,
      updated_at=now(),next_deadline=CASE _new WHEN 'group' THEN now()+_group_dur
        WHEN 'community' THEN now()+_comm_dur ELSE NULL END
    WHERE id=r.id AND status='open' AND stage=r.stage
      AND next_deadline IS NOT NULL AND next_deadline<=now();
    IF NOT FOUND THEN CONTINUE; END IF;
    INSERT INTO public.alert_events(alert_id,kind,note) VALUES(r.id,'escalated',_new);
    PERFORM private.notify_stage(r.id,r.user_id,_new); _triggered:=true;
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO private.job_failures(job_name,subject_id,sqlstate,message)
    VALUES('process_escalations',r.user_id,SQLSTATE,SQLERRM);
  END; END LOOP;
  IF _triggered THEN PERFORM private.trigger_push_dispatch(); END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Responder 「暂报平安」: stops escalation, never resolves.
--    Authorization unchanged from the baseline body: can see the alert, and is the
--    responder who reached out (paused_by).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_alert(_alert_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE _uid uuid:=auth.uid(); _target uuid; _tname text; _aname text; _alert public.alerts%ROWTYPE;
BEGIN
  IF _uid IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF NOT private.can_see_alert(_alert_id,_uid) THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.alerts WHERE id=_alert_id AND paused_by=_uid) THEN
    RAISE EXCEPTION 'only the responder who reached out can confirm safe';
  END IF;
  SELECT user_id INTO _target FROM public.alerts WHERE id=_alert_id;
  -- Same lock order as the subject's own paths: policy lock, then the alert row.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kc:alert-policy:'||_target::text,0));
  SELECT * INTO _alert FROM public.alerts WHERE id=_alert_id AND status='open' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'alert not open'; END IF;
  -- Idempotent: a repeated tap does not notify everyone again.
  IF _alert.next_deadline IS NULL AND EXISTS(SELECT 1 FROM public.alert_events
      WHERE alert_id=_alert_id AND kind='provisional_safe' AND actor_id=_uid) THEN
    RETURN;
  END IF;

  UPDATE public.alerts SET next_deadline=NULL,paused_until=NULL,updated_at=clock_timestamp()
  WHERE id=_alert_id;
  INSERT INTO public.alert_events(alert_id,actor_id,kind) VALUES(_alert_id,_uid,'provisional_safe');
  -- Escalation notices still queued are stale now.
  UPDATE public.notifications SET read_at=coalesce(read_at,clock_timestamp()),
    delivery_outcome='no_target',pushed_at=clock_timestamp(),delivery_lease_expiry=NULL
  WHERE alert_id=_alert_id AND pushed_at IS NULL AND kind IN('group','community','terminal');

  SELECT coalesce(display_name,'') INTO _aname FROM public.profiles WHERE id=_uid;
  SELECT coalesce(display_name,'') INTO _tname FROM public.profiles WHERE id=_target;
  INSERT INTO public.notifications(recipient_id,alert_id,kind,body,params)
  VALUES(_target,_alert_id,'self',
    coalesce(nullif(_aname,''),'成员')||' 已暂报你平安。请打开「是否平安」页面长按确认，告警才会解除。',
    jsonb_build_object('name',coalesce(_tname,''),'actor',coalesce(_aname,''),'reason','provisional_safe'));
  INSERT INTO public.notifications(recipient_id,alert_id,kind,body,params)
  SELECT DISTINCT s.r,_alert_id,'provisional_safe',
    coalesce(nullif(_aname,''),'成员')||' 已暂报 '||coalesce(nullif(_tname,''),'成员')||' 平安，等本人确认。',
    jsonb_build_object('actor',coalesce(_aname,''),'target',coalesce(_tname,''))
  FROM (
    SELECT w.user_id AS r FROM public.group_members t
      JOIN public.group_members w ON w.group_id=t.group_id
      WHERE t.user_id=_target AND t.monitored AND t.status='active'
        AND w.watching AND w.status='active'
    UNION
    SELECT guardian_id FROM public.guardianships WHERE ward_id=_target AND status='active'
    UNION
    SELECT recipient_id FROM public.notifications
      WHERE alert_id=_alert_id AND kind IN('group','community','terminal','concern')
  ) s
  WHERE s.r<>_target AND s.r<>_uid;

  PERFORM private.trigger_push_dispatch();
END;
$$;
COMMENT ON FUNCTION public.resolve_alert(uuid) IS
  'ADR-0046 「暂报平安」: the responder who reached out reports the subject safe. The alert stays '
  'open, escalation stops, the subject is asked to confirm. Only the subject''s confirmation resolves.';
