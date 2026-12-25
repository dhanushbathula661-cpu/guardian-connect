"use client";

import { useEffect, useRef, useState } from "react";
import { Checks, PaperPlaneRight } from "@phosphor-icons/react";
import { SectionHeading } from "@/components/phoenix/AppShell";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/lib/phoenix/auth";
import { CHAT_MAX_LENGTH, useSosChat } from "@/lib/phoenix/realtime";
import { cn } from "@/lib/utils";

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * Live chat between the person who raised an SOS and the responders. Pass
 * `open={false}` once the SOS has ended to keep the transcript but stop replies.
 */
export function SosChat({
  alertId,
  ownerId,
  open = true,
  className,
}: {
  alertId: string;
  ownerId: string;
  open?: boolean;
  className?: string;
}) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const { messages, loaded, connection, typing, readUpTo, send, notifyTyping } = useSosChat(
    alertId,
    { userId, ownerId, active: open },
  );
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = useRef<HTMLOListElement | null>(null);
  // Enter and a click can land before React re-renders; only one send at a time.
  const inFlight = useRef(false);
  const isOwner = userId === ownerId;

  // Keep the newest message in view.
  useEffect(() => {
    const element = list.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages.length, typing.length]);

  const trimmed = draft.trim();
  // Sending saves to the database, so it works even while live updates reconnect.
  const canSend =
    open && Boolean(userId) && !sending && trimmed.length > 0 && trimmed.length <= CHAT_MAX_LENGTH;

  const submit = async () => {
    if (!canSend || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setError(null);
    const ok = await send(trimmed);
    inFlight.current = false;
    setSending(false);
    if (ok) setDraft("");
    else setError("Message not sent. Check your connection and try again.");
  };

  const who = (senderId: string, role: "user" | "admin") =>
    senderId === userId ? "You" : role === "admin" ? "Responder" : "Person in need";

  const typingLine = typing.length
    ? isOwner
      ? typing.length > 1
        ? "Responders are typing…"
        : "Responder is typing…"
      : typing.includes(ownerId)
        ? "Person in need is typing…"
        : "Another responder is typing…"
    : null;

  const statusLine =
    connection === "live"
      ? null
      : connection === "connecting"
        ? "Connecting to chat…"
        : connection === "reconnecting"
          ? "Connection lost · reconnecting…"
          : "Chat can't connect right now. Retrying automatically…";

  return (
    <section aria-labelledby={`chat-heading-${alertId}`} className={className}>
      <SectionHeading id={`chat-heading-${alertId}`} title="Live chat" />
      <p className="mt-3 text-sm text-muted-foreground">
        {isOwner
          ? "Message the responders handling your SOS."
          : "Message the person who raised this SOS."}{" "}
        Messages are saved with this SOS.
      </p>

      <ol
        ref={list}
        aria-live="polite"
        aria-label="Chat messages"
        className="mt-4 max-h-80 space-y-3 overflow-y-auto border border-border bg-surface p-3"
      >
        {messages.length ? (
          messages.map((message) => {
            const mine = message.sender_id === userId;
            return (
              <li
                key={message.id}
                className={cn("flex flex-col", mine ? "items-end" : "items-start")}
              >
                <span className="text-xs text-muted-foreground">
                  {who(message.sender_id, message.sender_role)} ·{" "}
                  <time dateTime={message.at} className="tabular-nums">
                    {time(message.at)}
                  </time>
                </span>
                <span
                  className={cn(
                    "mt-1 max-w-[85%] whitespace-pre-wrap break-words px-3 py-2 text-[15px]",
                    mine
                      ? "bg-ink text-paper"
                      : message.sender_role === "admin"
                        ? "border border-ink bg-paper"
                        : "border border-emergency bg-paper",
                  )}
                >
                  {message.text}
                </span>
                {mine && message.id === readUpTo ? (
                  <span className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                    <Checks size={14} aria-hidden /> Read
                  </span>
                ) : null}
              </li>
            );
          })
        ) : (
          <li className="py-6 text-center text-[15px] text-muted-foreground">
            {loaded ? "No messages yet." : "Loading messages…"}
          </li>
        )}
      </ol>
      <p className="mt-1 h-5 text-sm italic text-muted-foreground" aria-live="polite">
        {typingLine}
      </p>

      {statusLine ? (
        <p className="mt-2 text-sm text-muted-foreground" role="status">
          {statusLine}
        </p>
      ) : null}

      {open ? (
        <form
          className="mt-3 space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label htmlFor={`chat-input-${alertId}`} className="sr-only">
            Message
          </label>
          <Textarea
            id={`chat-input-${alertId}`}
            rows={2}
            value={draft}
            maxLength={CHAT_MAX_LENGTH}
            placeholder={isOwner ? "Tell responders what's happening…" : "Reply to the person…"}
            onChange={(event) => {
              setDraft(event.target.value);
              if (event.target.value.trim()) notifyTyping();
            }}
            onKeyDown={(event) => {
              // Enter sends; Shift+Enter adds a new line.
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-muted-foreground tabular-nums">
              {draft.length}/{CHAT_MAX_LENGTH}
            </span>
            <Button type="submit" size="sm" disabled={!canSend}>
              <PaperPlaneRight size={16} aria-hidden />
              {sending ? "Sending…" : "Send"}
            </Button>
          </div>
          {error ? (
            <p className="text-sm text-emergency" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      ) : (
        <p className="mt-3 text-sm text-muted-foreground">This SOS has ended, so chat is closed.</p>
      )}
    </section>
  );
}
