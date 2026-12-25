-- Realtime Presence on the existing private channels.
--
--   admin:sos       admins track themselves while the app is open ("On duty").
--                   Only admins may track or see who is there.
--   sos:<alert id>  admins following the SOS track themselves, so the person who
--                   raised it sees "2 responders are watching your SOS".
--                   Only admins may track; the owner and admins may see.
--
-- These policies only cover extension = 'presence'. The broadcast policies on
-- these topics are unchanged, so tracking presence on sos:<alert id> does not let
-- an admin send "location" there.

DROP POLICY IF EXISTS "presence receive" ON realtime.messages;
CREATE POLICY "presence receive" ON realtime.messages
  FOR SELECT TO authenticated
  USING (
    realtime.messages.extension = 'presence'
    AND (
      (
        realtime.topic() = 'admin:sos'
        AND public.has_role(auth.uid(), 'admin'::public.app_role)
      )
      OR public.can_access_sos_topic(realtime.topic(), true)
    )
  );

DROP POLICY IF EXISTS "presence track" ON realtime.messages;
CREATE POLICY "presence track" ON realtime.messages
  FOR INSERT TO authenticated
  WITH CHECK (
    realtime.messages.extension = 'presence'
    AND public.has_role(auth.uid(), 'admin'::public.app_role)
    AND (
      realtime.topic() = 'admin:sos'
      OR public.sos_topic_id(realtime.topic()) IS NOT NULL
    )
  );
