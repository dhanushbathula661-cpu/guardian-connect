-- Responder live location over Realtime Broadcast (private channel).
--
--   sos-responder:<alert id>  "responder_location" from an admin heading to the
--                             SOS. Only admins may send; the SOS owner and
--                             admins may listen. Sending needs the SOS to be
--                             acknowledged or responding when the channel is
--                             joined (Realtime checks this once, at join).
--
-- It is its own topic, not sos:<alert id>: Realtime caches send permission per
-- channel, so allowing admins to send on sos:<alert id> would also let them send
-- "location" events, which must stay owner-only.

-- The SOS id in a `sos-responder:<uuid>` topic, or NULL for anything else.
CREATE OR REPLACE FUNCTION public.sos_responder_topic_id(_topic TEXT)
RETURNS UUID
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN _topic ~* '^sos-responder:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN substr(_topic, 15)::uuid
  END;
$$;

REVOKE EXECUTE ON FUNCTION public.sos_responder_topic_id(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sos_responder_topic_id(TEXT) TO authenticated;

-- public.can_access_sos(uuid) comes from *_sos_messages.sql (owner or admin).
DROP POLICY IF EXISTS "sos responder receive" ON realtime.messages;
CREATE POLICY "sos responder receive" ON realtime.messages
  FOR SELECT TO authenticated
  USING (
    realtime.messages.extension = 'broadcast'
    AND public.can_access_sos(public.sos_responder_topic_id(realtime.topic()))
  );

DROP POLICY IF EXISTS "sos responder send" ON realtime.messages;
CREATE POLICY "sos responder send" ON realtime.messages
  FOR INSERT TO authenticated
  WITH CHECK (
    realtime.messages.extension = 'broadcast'
    AND public.has_role(auth.uid(), 'admin'::public.app_role)
    AND EXISTS (
      SELECT 1 FROM public.sos_alerts a
      WHERE a.id = public.sos_responder_topic_id(realtime.topic())
        AND a.status IN ('ACKNOWLEDGED', 'RESPONDING')
    )
  );
