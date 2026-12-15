-- Alarm check-in capability (human 2026-12-16: "要弄").
--
-- The iOS AlarmKit alarm is the strong form of the "是否平安" buffer. Its
-- "我平安" button is the person's own answer, so it must be recorded as
-- 一切平安. The alarm's stop action can run while KC is not open, without the
-- user's session, and `functions/v1/ping` deliberately refuses to let a
-- background credential claim "I'm OK". So the signed-in app arms a
-- one-time capability for exactly one alarm; only that alarm's stop action
-- holds the secret, and it can be used once, near the alarm time.
--
-- Same shape as public.revoke_push_binding: the client makes a 64-hex secret,
-- the server stores only its SHA-256.

CREATE TABLE private.alarm_checkin_capabilities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  secret_sha256 text NOT NULL UNIQUE,
  fire_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  used_at timestamptz,
  used_result jsonb
);
CREATE INDEX alarm_checkin_capabilities_user_idx ON private.alarm_checkin_capabilities(user_id, created_at DESC);
ALTER TABLE private.alarm_checkin_capabilities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.alarm_checkin_capabilities FROM PUBLIC, anon, authenticated;

-- Signed-in owner arms one alarm. A newer arm revokes the owner's older unused ones.
CREATE FUNCTION public.arm_alarm_checkin(_fire_at timestamptz, _secret text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE _uid uuid := auth.uid(); _id uuid;
BEGIN
  IF _uid IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE='28000'; END IF;
  IF _secret IS NULL OR _secret !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'invalid secret' USING ERRCODE='22023'; END IF;
  IF _fire_at IS NULL OR _fire_at < clock_timestamp() - interval '1 minute'
     OR _fire_at > clock_timestamp() + interval '48 hours' THEN
    RAISE EXCEPTION 'invalid fire time' USING ERRCODE='22023';
  END IF;
  UPDATE private.alarm_checkin_capabilities SET revoked_at = clock_timestamp()
    WHERE user_id = _uid AND used_at IS NULL AND revoked_at IS NULL;
  INSERT INTO private.alarm_checkin_capabilities(user_id, secret_sha256, fire_at)
    VALUES (_uid, encode(sha256(convert_to(_secret,'UTF8')),'hex'), _fire_at)
    RETURNING id INTO _id;
  RETURN _id;
END;
$$;

-- The alarm's stop action answers "是否平安": 一切平安.
-- Valid once, from 1 minute before the alarm time until 12 hours after it.
-- Records a manual check-in (the person's deliberate answer) and, when the
-- owner has an open alert that needs no guardian pattern, confirms it as the
-- owner's own safety confirmation.
CREATE FUNCTION public.confirm_alarm_checkin(_secret text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE _cap private.alarm_checkin_capabilities%ROWTYPE; _alert_id uuid; _ping text; _confirm jsonb;
BEGIN
  IF _secret IS NULL OR _secret !~ '^[a-f0-9]{64}$' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_secret');
  END IF;
  SELECT * INTO _cap FROM private.alarm_checkin_capabilities
    WHERE secret_sha256 = encode(sha256(convert_to(_secret,'UTF8')),'hex') FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'unknown'); END IF;
  IF _cap.used_at IS NOT NULL THEN RETURN jsonb_build_object('ok', true, 'reason', 'already_used', 'result', _cap.used_result); END IF;
  IF _cap.revoked_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'revoked'); END IF;
  IF clock_timestamp() < _cap.fire_at - interval '1 minute' OR clock_timestamp() > _cap.fire_at + interval '12 hours' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'outside_window');
  END IF;

  -- Act as the owner for the existing owner-only routines, for this transaction only.
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', _cap.user_id, 'role', 'authenticated')::text, true);

  SELECT id INTO _alert_id FROM public.alerts
    WHERE user_id = _cap.user_id AND status = 'open' AND cause IN ('silence','dark_device','concern')
    ORDER BY opened_at DESC LIMIT 1;
  IF _alert_id IS NOT NULL AND NOT private.guardian_requires_pattern(_cap.user_id) THEN
    -- Resolves the alert as the owner and records the manual check-in itself.
    _confirm := private.confirm_subject_safety(_alert_id, NULL);
  ELSE
    _ping := private.insert_behavior_ping(_cap.user_id, gen_random_uuid(), clock_timestamp(), 'manual', 'manual_checkin');
    _confirm := jsonb_build_object('ok', _ping IN ('inserted','duplicate','coalesced'), 'checkin', _ping,
      'alert_left_open', _alert_id IS NOT NULL);
  END IF;

  UPDATE private.alarm_checkin_capabilities
    SET used_at = clock_timestamp(), used_result = _confirm WHERE id = _cap.id;
  RETURN jsonb_build_object('ok', coalesce((_confirm->>'ok')::boolean, false), 'reason', 'confirmed', 'result', _confirm);
END;
$$;

REVOKE ALL ON FUNCTION public.arm_alarm_checkin(timestamptz, text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.confirm_alarm_checkin(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.arm_alarm_checkin(timestamptz, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_alarm_checkin(text) TO anon, authenticated;
