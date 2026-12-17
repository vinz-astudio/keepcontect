-- Remove the AlarmKit device-test server path (human 2026-12-17: "把那些为了testing而
-- 特别弄的feature拿掉").
--
-- 20261215174805 added a one-time capability so the test alarm's "我平安" could
-- record 一切平安. The human then decided closing the alarm is not 一切平安
-- (2026-12-16), and 20261216101708 retired both functions to stubs. No client
-- calls them any more: the test card left with TestFlight build 63 / APK 0.7.13.
-- The countdown alarm uses its own read-only capability (strong_alarm_*).

DROP FUNCTION IF EXISTS public.confirm_alarm_checkin(text);
DROP FUNCTION IF EXISTS public.arm_alarm_checkin(timestamptz, text);
DROP TABLE IF EXISTS private.alarm_checkin_capabilities;
