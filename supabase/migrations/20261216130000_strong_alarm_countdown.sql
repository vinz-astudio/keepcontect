-- Strong "是否平安" alarm as a countdown (human decisions 2026-12-16).
--
-- The phone alarm (iOS AlarmKit, Android alarm clock) is Plan B for the strong
-- "是否平安" buffer. It must work in the failure case: the person missed the weak
-- notification and the device cannot be detected. So it is a dead-man switch:
-- every time KC sees activity it moves the alarm to the server's next buffer time;
-- if the device goes quiet, the alarm that is already scheduled still rings.
--
-- 1. private.next_buffer_at(user): when the server would open the "是否平安"
--    (self-stage) alert if no new activity arrives. It projects the two engines
--    that run in production (2026-12-16: 3 passive_checkin accounts, the rest legacy):
--      passive_checkin  the arrival deadline of the window that completes the
--                       consecutive-miss chain (process_passive_checkin_subject),
--                       pushed past sleep (passive_sleep_relaxed).
--      legacy           last qualifying behavior ping + silence_threshold, pushed
--                       past sleep (sleep_relaxed), or the 18 h dark-device limit,
--                       whichever is first (process_escalations).
--    It is a projection, not a promise: evidence from another device moves it.
-- 2. private.strong_alarm_ring_at(user): the time the alarm must ring. With an
--    alert already open that needs the person, the alert's open time + 1 minute
--    (so a device that was unreachable rings when it next refreshes); otherwise
--    the projected buffer + 1 minute, so the server alert and its push exist when
--    the person opens KC.
-- 3. The alarm is rescheduled by native code while KC is not open, without the
--    user's session. The signed-in app arms a read-only capability
--    (public.arm_strong_alarm); native code presents it to
--    public.strong_alarm_ring_at, which returns only the ring time. It can not
--    record activity, confirm safety or read anything else.
-- 4. Closing the alarm is NOT 一切平安 (human 2026-12-16: "关闭闹钟（X）不算一切平安").
--    public.confirm_alarm_checkin (20261215174805) is retired: it answers
--    'retired' and records nothing, also for TestFlight build 61 that still
--    calls it. Only the long press on the 「是否平安」 page records 一切平安.
-- 5. The self push text stops promising a one-tap "一切安好"; it names the long
--    press (private.notify_stage, private.notify_stage_before_passive_checkin).

-- ---------------------------------------------------------------------------
-- 1. Projection of the next buffer
-- ---------------------------------------------------------------------------

CREATE FUNCTION private.next_buffer_at(_user uuid)
RETURNS timestamptz LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  _account public.passive_checkin_accounts%ROWTYPE;
  _contract public.passive_checkin_contract_versions%ROWTYPE;
  _window public.passive_checkin_windows%ROWTYPE;
  _anchor timestamptz; _start timestamptz; _end timestamptz; _at timestamptz;
  _need bigint; _step integer := 0;
  _last timestamptz; _heartbeat timestamptz; _dark timestamptz; _mute timestamptz;
  _other_close timestamptz;
BEGIN
  IF _user IS NULL THEN RETURN NULL; END IF;

  SELECT * INTO _account FROM public.passive_checkin_accounts WHERE user_id = _user;
  IF FOUND AND _account.engine_mode = 'passive_checkin' THEN
    IF _account.kill_switch_active OR _account.active_epoch_id IS NULL THEN RETURN NULL; END IF;
    SELECT * INTO _contract FROM public.passive_checkin_contract_versions
      WHERE id = _account.active_contract_version_id;
    IF NOT FOUND OR coalesce(_contract.interval_minutes, 0) <= 0 THEN RETURN NULL; END IF;
    SELECT * INTO _window FROM public.passive_checkin_windows
      WHERE epoch_id = _account.active_epoch_id AND outcome = 'pending' ORDER BY ordinal LIMIT 1;
    IF NOT FOUND THEN RETURN NULL; END IF;

    -- Same arithmetic as process_passive_checkin_subject for the live window.
    _anchor := greatest(_window.window_start, (
      SELECT max(event.observed_at) FROM private.passive_evidence_events AS event
      WHERE event.user_id = _user AND event.epoch_id = _account.active_epoch_id
        AND event.observed_at > _window.window_start));
    _start := _window.window_start;
    _end := private.passive_awake_deadline(_user, _anchor, _contract.interval_minutes);
    _at := _end + private.passive_window_arrival_allowance(_user, _start, _end);

    -- Each further miss is a fresh window from the previous end, with no evidence.
    _need := coalesce(_contract.consecutive_misses, 1)
      - coalesce(private.passive_miss_chain(_account.active_epoch_id), 0);
    WHILE _need > 1 AND _step < 50 LOOP
      _step := _step + 1;
      _need := _need - 1;
      _start := _end;
      _end := private.passive_awake_deadline(_user, _start, _contract.interval_minutes);
      _at := _end + private.passive_window_arrival_allowance(_user, _start, _end);
    END LOOP;
    IF _at IS NULL THEN RETURN NULL; END IF;
    -- Chain already complete (the alert waits for sleep to end): it opens now.
    IF _need < 1 THEN _at := clock_timestamp(); END IF;
    _at := greatest(_at, clock_timestamp());

    -- maybe_open_passive_checkin_alert waits while sleep is relaxed.
    _step := 0;
    WHILE private.passive_sleep_relaxed(_user, _contract.id, _at) AND _step < 144 LOOP
      _step := _step + 1;
      _at := _at + interval '10 minutes';
    END LOOP;
    RETURN _at;
  END IF;

  -- Legacy engine: the conditions process_escalations() checks before it raises.
  IF NOT EXISTS (SELECT 1 FROM public.group_members AS gm
      WHERE gm.user_id = _user AND gm.monitored AND gm.status = 'active') THEN
    RETURN NULL;
  END IF;
  SELECT ds.last_heartbeat_at INTO _heartbeat FROM public.device_state AS ds WHERE ds.user_id = _user;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT max(ping.received_at) INTO _last FROM public.behavior_pings AS ping
    WHERE ping.user_id = _user AND ping.ingest_version = 2
      AND abs(extract(epoch FROM (ping.received_at - ping.at))) <= 300;
  _at := coalesce(_last, to_timestamp(0)) + private.silence_threshold(_user);
  _at := greatest(_at, clock_timestamp());
  WHILE private.sleep_relaxed(_user, _at) AND _step < 144 LOOP
    _step := _step + 1;
    _at := _at + interval '10 minutes';
  END LOOP;
  _dark := _heartbeat + interval '18 hours';
  _at := least(_at, greatest(_dark, clock_timestamp()));

  -- Raising waits 30 minutes after someone else closed an alert, and while muted.
  SELECT max(recent.resolved_at) INTO _other_close FROM public.alerts AS recent
    WHERE recent.user_id = _user AND recent.status = 'resolved'
      AND recent.cause IN ('silence','dark_device')
      AND recent.resolved_by IS NOT NULL AND recent.resolved_by <> recent.user_id
      AND recent.resolved_at > clock_timestamp() - interval '30 minutes';
  IF _other_close IS NOT NULL THEN _at := greatest(_at, _other_close + interval '30 minutes'); END IF;
  IF EXISTS (SELECT 1 FROM public.gm_mutes AS mute WHERE mute.user_id = _user AND mute.muted_until IS NULL) THEN
    RETURN NULL;
  END IF;
  SELECT max(mute.muted_until) INTO _mute FROM public.gm_mutes AS mute
    WHERE mute.user_id = _user AND mute.muted_until > clock_timestamp();
  IF _mute IS NOT NULL THEN _at := greatest(_at, _mute); END IF;
  RETURN _at;
END;
$$;

COMMENT ON FUNCTION private.next_buffer_at(uuid) IS
  'Projected time the server opens the self-stage "是否平安" alert if no new activity '
  'arrives. Mirrors process_passive_checkin_subject and process_escalations; a projection, '
  'not a promise.';

-- ---------------------------------------------------------------------------
-- 2. Ring time
-- ---------------------------------------------------------------------------

CREATE FUNCTION private.strong_alarm_ring_at(_user uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $$
DECLARE _alert public.alerts%ROWTYPE; _buffer timestamptz; _ring timestamptz;
BEGIN
  SELECT * INTO _alert FROM public.alerts
    WHERE user_id = _user AND status = 'open' AND cause IN ('silence','dark_device','concern')
    ORDER BY opened_at DESC LIMIT 1;
  IF FOUND THEN
    _ring := _alert.opened_at + interval '1 minute';
    IF _ring < clock_timestamp() - interval '12 hours' THEN _ring := NULL; END IF;
  ELSE
    _buffer := private.next_buffer_at(_user);
    _ring := _buffer + interval '1 minute';
  END IF;
  RETURN jsonb_build_object(
    'ring_at', _ring,
    -- Epoch milliseconds for native code: no timestamp parsing on the device.
    'ring_at_ms', CASE WHEN _ring IS NULL THEN NULL ELSE floor(extract(epoch FROM _ring) * 1000)::bigint END,
    'next_buffer_at', _buffer,
    'open_alert_id', _alert.id,
    'open_alert_stage', _alert.stage,
    'computed_at', clock_timestamp());
END;
$$;

-- Signed-in app: its own ring time.
CREATE FUNCTION public.my_strong_alarm()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $$
DECLARE _uid uuid := auth.uid();
BEGIN
  IF _uid IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '28000'; END IF;
  RETURN private.strong_alarm_ring_at(_uid);
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Read-only capability for native rescheduling
-- ---------------------------------------------------------------------------

CREATE TABLE private.strong_alarm_capabilities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  secret_sha256 text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX strong_alarm_capabilities_user_idx ON private.strong_alarm_capabilities(user_id, created_at DESC);
ALTER TABLE private.strong_alarm_capabilities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.strong_alarm_capabilities FROM PUBLIC, anon, authenticated;

-- One live capability per device install; the client makes a 64-hex secret and
-- the server keeps only its SHA-256. `_previous` (optional) revokes the install's
-- older secret; other devices of the same account keep theirs.
CREATE FUNCTION public.arm_strong_alarm(_secret text, _previous text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE _uid uuid := auth.uid(); _id uuid;
BEGIN
  IF _uid IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '28000'; END IF;
  IF _secret IS NULL OR _secret !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'invalid secret' USING ERRCODE = '22023'; END IF;
  IF _previous IS NOT NULL AND _previous ~ '^[a-f0-9]{64}$' THEN
    UPDATE private.strong_alarm_capabilities SET revoked_at = clock_timestamp()
      WHERE user_id = _uid AND revoked_at IS NULL
        AND secret_sha256 = encode(sha256(convert_to(_previous, 'UTF8')), 'hex');
  END IF;
  INSERT INTO private.strong_alarm_capabilities(user_id, secret_sha256)
    VALUES (_uid, encode(sha256(convert_to(_secret, 'UTF8')), 'hex'))
    ON CONFLICT (secret_sha256) DO UPDATE SET revoked_at = NULL
      WHERE private.strong_alarm_capabilities.user_id = _uid
    RETURNING id INTO _id;
  IF _id IS NULL THEN RAISE EXCEPTION 'invalid secret' USING ERRCODE = '22023'; END IF;
  RETURN _id;
END;
$$;

-- Sign-out on that device.
CREATE FUNCTION public.disarm_strong_alarm(_secret text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF _secret IS NULL OR _secret !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
  UPDATE private.strong_alarm_capabilities SET revoked_at = clock_timestamp()
    WHERE secret_sha256 = encode(sha256(convert_to(_secret, 'UTF8')), 'hex') AND revoked_at IS NULL;
  RETURN FOUND;
END;
$$;

-- Native code, without a session: the ring time for the capability's owner.
CREATE FUNCTION public.strong_alarm_ring_at(_secret text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE _cap private.strong_alarm_capabilities%ROWTYPE;
BEGIN
  IF _secret IS NULL OR _secret !~ '^[a-f0-9]{64}$' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_secret');
  END IF;
  SELECT * INTO _cap FROM private.strong_alarm_capabilities
    WHERE secret_sha256 = encode(sha256(convert_to(_secret, 'UTF8')), 'hex');
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'unknown'); END IF;
  IF _cap.revoked_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'revoked'); END IF;
  -- Coarse stamp only: one write per hour at most.
  IF _cap.last_used_at IS NULL OR _cap.last_used_at < clock_timestamp() - interval '1 hour' THEN
    UPDATE private.strong_alarm_capabilities SET last_used_at = clock_timestamp() WHERE id = _cap.id;
  END IF;
  RETURN jsonb_build_object('ok', true) || private.strong_alarm_ring_at(_cap.user_id);
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Closing the alarm is not 一切平安
-- ---------------------------------------------------------------------------

UPDATE private.alarm_checkin_capabilities SET revoked_at = clock_timestamp()
  WHERE used_at IS NULL AND revoked_at IS NULL;

CREATE OR REPLACE FUNCTION public.arm_alarm_checkin(_fire_at timestamptz, _secret text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  RAISE EXCEPTION 'retired: closing the alarm is not a safety confirmation' USING ERRCODE = '0A000';
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_alarm_checkin(_secret text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  RETURN jsonb_build_object('ok', false, 'reason', 'retired');
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. The "是否平安" push names the long press, not a one-tap button
-- ---------------------------------------------------------------------------

-- Human 2026-12-16: a strong notification only brings the person to the
-- 「是否平安」 page; only the long press there is 一切平安. The one-tap
-- "一切安好" action is gone from every client (commit bf29809), so the self push
-- must stop telling people to tap it. iOS shows this server text as is; the web
-- and Android clients already render the same new copy themselves.
--
-- Memory M6: notify_stage is the dispatcher and is not copied from an older file.
-- The live definitions are rewritten in place, the way 20260923054905 changed the
-- previous wording. Production 2026-12-16 (read-only): the old sentence appears
-- exactly once in private.notify_stage and once in
-- private.notify_stage_before_passive_checkin. Any other count stops the migration.
DO $$
DECLARE
  _old CONSTANT text := 'KC 正在确认您的安全。请点“一切安好”，或打开应用按提示确认。';
  _new CONSTANT text := 'KC 想确认您平安。请打开 KC，按住“一切安好”3 秒。';
  _fn record; _definition text; _hits integer;
BEGIN
  FOR _fn IN SELECT p.oid, p.proname FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = 'private' AND p.proname IN ('notify_stage', 'notify_stage_before_passive_checkin')
  LOOP
    _definition := pg_get_functiondef(_fn.oid);
    _hits := (length(_definition) - length(replace(_definition, _old, ''))) / length(_old);
    IF _hits <> 1 THEN
      RAISE EXCEPTION 'private.% has % copies of the self push text, expected 1', _fn.proname, _hits;
    END IF;
    EXECUTE replace(_definition, _old, _new);
    IF strpos(pg_get_functiondef(_fn.oid), _new) = 0 THEN
      RAISE EXCEPTION 'private.% was not rewritten', _fn.proname;
    END IF;
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION private.next_buffer_at(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.strong_alarm_ring_at(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.my_strong_alarm() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.arm_strong_alarm(text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.disarm_strong_alarm(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.strong_alarm_ring_at(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.my_strong_alarm() TO authenticated;
GRANT EXECUTE ON FUNCTION public.arm_strong_alarm(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.disarm_strong_alarm(text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.strong_alarm_ring_at(text) TO anon, authenticated;
