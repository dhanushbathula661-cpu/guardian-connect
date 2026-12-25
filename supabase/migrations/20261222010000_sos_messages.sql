-- Stored SOS chat, so a conversation survives a refresh.
--
-- Every chat message is a row here. A trigger then broadcasts it on the private
-- sos-chat:<alert id> topic ("message") for instant delivery; receivers re-read
-- the row before showing it, so the sender shown is always the real one.
--
--   read    the SOS owner and admins
--   insert  the SOS owner and admins, as themselves, while the SOS is live
--   no update or delete: a conversation about an emergency is a record
--
-- Clients may only supply alert_id and text: the sender and time are always set
-- by the database, so no one can post as someone else or reorder the record.
-- If an account is deleted its messages stay, with sender_id set to NULL.

CREATE TABLE IF NOT EXISTS public.sos_messages (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_id   UUID NOT NULL REFERENCES public.sos_alerts(id) ON DELETE CASCADE,
  sender_id  UUID DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE SET NULL,
  text       TEXT NOT NULL CHECK (char_length(btrim(text)) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sos_messages_alert_created_idx
  ON public.sos_messages (alert_id, created_at DESC);

ALTER TABLE public.sos_messages ENABLE ROW LEVEL SECURITY;

-- True when the caller owns the SOS or is an admin.
CREATE OR REPLACE FUNCTION public.can_access_sos(_alert_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.sos_alerts a
    WHERE a.id = _alert_id
      AND (
        a.user_id = auth.uid()
        OR public.has_role(auth.uid(), 'admin'::public.app_role)
      )
  );
$$;

REVOKE EXECUTE ON FUNCTION public.can_access_sos(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_sos(UUID) TO authenticated;

DROP POLICY IF EXISTS "sos messages read" ON public.sos_messages;
CREATE POLICY "sos messages read" ON public.sos_messages
  FOR SELECT TO authenticated
  USING (public.can_access_sos(alert_id));

DROP POLICY IF EXISTS "sos messages insert" ON public.sos_messages;
CREATE POLICY "sos messages insert" ON public.sos_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    sender_id = auth.uid()
    AND public.can_access_sos(alert_id)
    AND EXISTS (
      SELECT 1 FROM public.sos_alerts a
      WHERE a.id = alert_id
        AND a.status IN ('ACTIVE', 'ACKNOWLEDGED', 'RESPONDING')
    )
  );

REVOKE ALL ON public.sos_messages FROM anon, authenticated;
GRANT SELECT ON public.sos_messages TO authenticated;
GRANT INSERT (alert_id, text) ON public.sos_messages TO authenticated;

-- Belt and braces with the column grant: the database owns sender and time.
CREATE OR REPLACE FUNCTION public.stamp_sos_message()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.sender_id := auth.uid();
  NEW.created_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS sos_messages_stamp ON public.sos_messages;
CREATE TRIGGER sos_messages_stamp
  BEFORE INSERT ON public.sos_messages
  FOR EACH ROW
  EXECUTE FUNCTION public.stamp_sos_message();

GRANT ALL ON public.sos_messages TO service_role;

-- Broadcast each new message. A failed broadcast must never lose the message,
-- so errors are downgraded to warnings (receivers still get it on reload).
CREATE OR REPLACE FUNCTION public.broadcast_sos_message()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _owner UUID;
BEGIN
  BEGIN
    SELECT user_id INTO _owner FROM public.sos_alerts WHERE id = NEW.alert_id;
    PERFORM realtime.send(
      jsonb_build_object(
        'id', NEW.id,
        'sender_id', NEW.sender_id,
        'sender_role', CASE WHEN NEW.sender_id = _owner THEN 'user' ELSE 'admin' END,
        'text', NEW.text,
        'at', to_char(NEW.created_at AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ),
      'message',
      'sos-chat:' || NEW.alert_id::text,
      true
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'broadcast_sos_message failed for %: %', NEW.id, SQLERRM;
  END;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.broadcast_sos_message() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sos_messages_broadcast ON public.sos_messages;
CREATE TRIGGER sos_messages_broadcast
  AFTER INSERT ON public.sos_messages
  FOR EACH ROW
  EXECUTE FUNCTION public.broadcast_sos_message();
