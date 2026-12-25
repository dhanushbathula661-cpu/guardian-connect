"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Megaphone } from "@phosphor-icons/react";
import { EmptyState } from "@/components/phoenix/EmptyState";
import { StatusBadge } from "@/components/phoenix/StatusBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { createAnnouncement, deleteAnnouncement, listAnnouncements } from "@/lib/phoenix/api";
import type { AnnouncementRow } from "@/lib/phoenix/api";
import { labelize, timeAgo } from "@/lib/phoenix/constants";
import { ANNOUNCEMENT_SEVERITIES } from "@/lib/phoenix/realtime";
import type { AnnouncementSeverity } from "@/lib/phoenix/realtime";

const TITLE_MAX = 120;
const BODY_MAX = 500;

const TONE: Record<AnnouncementSeverity, "info" | "warning" | "emergency"> = {
  info: "info",
  warning: "warning",
  critical: "emergency",
};

export function AdminAnnouncements() {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [severity, setSeverity] = useState<AnnouncementSeverity>("info");
  const [removing, setRemoving] = useState<AnnouncementRow | null>(null);

  const { data: items = [], isLoading } = useQuery({
    queryKey: ["announcements", "admin"],
    queryFn: () => listAnnouncements(20),
  });

  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["announcements"] });

  const send = useMutation({
    mutationFn: createAnnouncement,
    onSuccess: () => {
      toast.success("Announcement sent to all users");
      setTitle("");
      setBody("");
      setSeverity("info");
      refresh();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const remove = useMutation({
    mutationFn: deleteAnnouncement,
    onSuccess: () => {
      toast.success("Announcement deleted.");
      setRemoving(null);
      refresh();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const valid =
    title.trim().length > 0 &&
    title.trim().length <= TITLE_MAX &&
    body.trim().length > 0 &&
    body.trim().length <= BODY_MAX;

  return (
    <div className="mt-6 grid gap-12 lg:grid-cols-[420px_1fr] lg:gap-16">
      <form
        className="space-y-5"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && !send.isPending) send.mutate({ title, body, severity });
        }}
      >
        <div className="space-y-2">
          <Label htmlFor="announcement-title">Title</Label>
          <Input
            id="announcement-title"
            value={title}
            maxLength={TITLE_MAX}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Severe weather warning"
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="announcement-body">Message</Label>
          <Textarea
            id="announcement-body"
            rows={5}
            value={body}
            maxLength={BODY_MAX}
            onChange={(event) => setBody(event.target.value)}
            placeholder="What should people know or do?"
            aria-describedby="announcement-count"
          />
          <p
            id="announcement-count"
            className="text-right text-sm text-muted-foreground tabular-nums"
          >
            {body.length}/{BODY_MAX}
          </p>
        </div>
        <div className="space-y-2">
          <Label htmlFor="announcement-severity">Severity</Label>
          <Select
            value={severity}
            onValueChange={(value) => setSeverity(value as AnnouncementSeverity)}
          >
            <SelectTrigger id="announcement-severity" className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ANNOUNCEMENT_SEVERITIES.map((value) => (
                <SelectItem key={value} value={value}>
                  {labelize(value)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button type="submit" disabled={!valid || send.isPending}>
          {send.isPending ? "Sending…" : "Send to all users"}
        </Button>
      </form>

      <div className="min-w-0">
        <h2 className="mb-1 border-b-2 border-ink pb-2 text-xl font-bold">Recent announcements</h2>
        {items.length ? (
          <ul>
            {items.map((item) => (
              <li key={item.id} className="border-b border-border py-3.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-3">
                    <StatusBadge status={item.severity} tone={TONE[item.severity]} />
                    <span className="truncate font-medium">{item.title}</span>
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setRemoving(item)}
                    aria-label={`Delete announcement ${item.title}`}
                  >
                    Delete
                  </Button>
                </div>
                <p className="mt-1.5 text-[15px] text-muted-foreground">{item.body}</p>
                <time
                  dateTime={item.created_at}
                  className="mt-1 block text-sm text-muted-foreground tabular-nums"
                >
                  {timeAgo(item.created_at)}
                </time>
              </li>
            ))}
          </ul>
        ) : isLoading ? (
          <p className="py-4 text-muted-foreground">Loading announcements…</p>
        ) : (
          <EmptyState
            icon={Megaphone}
            title="Nothing sent yet"
            description="Announcements you send appear here and pop up for every signed-in user."
          />
        )}
      </div>

      <AlertDialog open={Boolean(removing)} onOpenChange={(value) => !value && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this announcement?</AlertDialogTitle>
            <AlertDialogDescription>
              It will disappear from users&apos; dashboards. Anyone who already saw the pop-up keeps
              having seen it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              className="bg-emergency text-emergency-foreground hover:bg-emergency-deep"
              onClick={() => removing && remove.mutate(removing.id)}
            >
              Delete announcement
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
