-- Live two-way SOS chat over Realtime Broadcast (private channel).
--
--   sos-chat:<alert id>  "message" events between the person who raised the SOS
--                        and responders. The owner and admins may listen AND send.
--
-- Why a separate topic instead of sos:<alert id>: Realtime checks the send
-- (INSERT) policy for the first message on a channel and caches the result for
-- the connection, so a policy can't reliably allow admins to send "message"
-- while keeping "location" owner-only on the same topic. sos:<alert id> keeps its
-- owner-only send rule unchanged ("sos broadcast send").
--
-- Messages are not stored; the database remains the record for the SOS itself.

-- The SOS id in a `sos-chat:<uuid>` topic, or NULL for anything else.
CREATE OR REPLACE FUNCTION public.sos_chat_topic_id(_topic TEXT)
RETURNS UUID
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN _topic ~* '^sos-chat:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN substr(_topic, 10)::uuid
  END;
$$;

-- True when the caller owns the SOS behind `sos-chat:<id>` or is an admin.
CREATE OR REPLACE FUNCTION public.can_access_sos_chat(_topic TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.sos_alerts a
    WHERE a.id = public.sos_chat_topic_id(_topic)
      AND (
        a.user_id = auth.uid()
        OR public.has_role(auth.uid(), 'admin'::public.app_role)
      )
  );
$$;

REVOKE EXECUTE ON FUNCTION public.sos_chat_topic_id(TEXT) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.can_access_sos_chat(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sos_chat_topic_id(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_access_sos_chat(TEXT) TO authenticated;

DROP POLICY IF EXISTS "sos chat receive" ON realtime.messages;
CREATE POLICY "sos chat receive" ON realtime.messages
  FOR SELECT TO authenticated
  USING (
    realtime.messages.extension = 'broadcast'
    AND public.can_access_sos_chat(realtime.topic())
  );

DROP POLICY IF EXISTS "sos chat send" ON realtime.messages;
CREATE POLICY "sos chat send" ON realtime.messages
  FOR INSERT TO authenticated
  WITH CHECK (
    realtime.messages.extension = 'broadcast'
    AND public.can_access_sos_chat(realtime.topic())
  );
