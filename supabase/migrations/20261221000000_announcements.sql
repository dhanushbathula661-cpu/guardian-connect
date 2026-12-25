-- Admin announcements, pushed to every signed-in user over Realtime Broadcast.
--
-- An admin inserts a row into public.announcements. A trigger then publishes it
-- on the private `announcements` topic, so every open app shows it instantly.
-- The table is the record (new sessions read the latest rows); the broadcast is
-- only the "it just happened" ping.
--
--   announcements   Any signed-in user may listen. No browser may send, so an
--                   announcement can only come from the database trigger, i.e.
--                   only from an admin's insert. (The "sos broadcast send" policy
--                   only allows sos:<id> topics, so it does not cover this one.)

CREATE TABLE IF NOT EXISTS public.announcements (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title      TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
  body       TEXT NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 500),
  severity   TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'critical')),
  created_by UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS announcements_created_at_idx
  ON public.announcements (created_at DESC);

ALTER TABLE public.announcements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "announcements read" ON public.announcements;
CREATE POLICY "announcements read" ON public.announcements
  FOR SELECT TO authenticated
  USING (true);

DROP POLICY IF EXISTS "announcements admin insert" ON public.announcements;
CREATE POLICY "announcements admin insert" ON public.announcements
  FOR INSERT TO authenticated
  WITH CHECK (
    public.has_role(auth.uid(), 'admin'::public.app_role)
    AND created_by = auth.uid()
  );

DROP POLICY IF EXISTS "announcements admin delete" ON public.announcements;
CREATE POLICY "announcements admin delete" ON public.announcements
  FOR DELETE TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role));

-- No UPDATE policy: an announcement that went out can be deleted, not rewritten.
GRANT SELECT, INSERT, DELETE ON public.announcements TO authenticated;
GRANT ALL ON public.announcements TO service_role;

-- Publish each new announcement. A failed broadcast must never block saving it,
-- so errors are downgraded to warnings.
CREATE OR REPLACE FUNCTION public.broadcast_announcement()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  BEGIN
    PERFORM realtime.send(
      jsonb_build_object(
        'id', NEW.id,
        'title', NEW.title,
        'body', NEW.body,
        'severity', NEW.severity,
        'created_by', NEW.created_by,
        'created_at', to_char(NEW.created_at AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ),
      'announcement',
      'announcements',
      true
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'broadcast_announcement failed for %: %', NEW.id, SQLERRM;
  END;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.broadcast_announcement() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS announcements_broadcast ON public.announcements;
CREATE TRIGGER announcements_broadcast
  AFTER INSERT ON public.announcements
  FOR EACH ROW
  EXECUTE FUNCTION public.broadcast_announcement();

-- Every signed-in user may listen on `announcements`. There is deliberately no
-- INSERT policy for this topic.
DROP POLICY IF EXISTS "announcements receive" ON realtime.messages;
CREATE POLICY "announcements receive" ON realtime.messages
  FOR SELECT TO authenticated
  USING (
    realtime.messages.extension = 'broadcast'
    AND realtime.topic() = 'announcements'
  );
