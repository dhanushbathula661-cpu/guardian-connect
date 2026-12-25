"use client";

import { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import type { Circle, Map as LeafletMap, Marker, Polyline } from "leaflet";
import { MapPinSimpleArea } from "@phosphor-icons/react";
import { PageHeader, SectionHeading, TextLink } from "@/components/phoenix/AppShell";
import { EmptyState } from "@/components/phoenix/EmptyState";
import { SosChat } from "@/components/phoenix/SosChat";
import { StatusBadge } from "@/components/phoenix/StatusBadge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/lib/phoenix/auth";
import { getSos } from "@/lib/phoenix/api";
import { SOS_STATUS_TONE, formatDateTime, labelize } from "@/lib/phoenix/constants";
import type { SosStatus } from "@/lib/phoenix/constants";
import {
  LOCATION_INTERVAL_MS,
  sosTopic,
  useLiveSos,
  useShareResponderLocation,
  useTrackPresence,
} from "@/lib/phoenix/realtime";
import type { LivePosition } from "@/lib/phoenix/realtime";
import { cn } from "@/lib/utils";

const LIVE: SosStatus[] = ["ACTIVE", "ACKNOWLEDGED", "RESPONDING"];
/** No update for this long means the phone has probably stopped sending. */
const STALE_MS = LOCATION_INTERVAL_MS * 6;

function formatAge(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

const markerHtml =
  '<span style="display:block;width:18px;height:18px;background:var(--color-emergency);border:3px solid var(--color-paper);outline:1px solid var(--color-ink)"></span>';

export function LiveSosPage() {
  const { alertId } = useParams<{ alertId: string }>();
  const { user, isAdmin } = useAuth();

  const { data: alert, isLoading } = useQuery({
    queryKey: ["sos", alertId],
    queryFn: () => getSos(alertId),
    enabled: Boolean(user && alertId),
  });

  const live = useLiveSos(alert ? alertId : null);

  // Re-render every few seconds so "updated 12s ago" and staleness stay honest.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 2000);
    return () => window.clearInterval(timer);
  }, []);

  const status: SosStatus | undefined = live.status?.status ?? alert?.status;
  const isLive = status ? LIVE.includes(status) : false;

  // Admins following a live SOS appear as "watching" to the person who raised it.
  // Only a count is shown there, so no name is shared on this channel.
  useTrackPresence(
    isAdmin && isLive && alert ? sosTopic(alertId) : null,
    user ? { user_id: user.id, role: "admin", name: null } : null,
  );

  // While RESPONDING, an admin can share their own position with the person.
  const [shareMine, setShareMine] = useState(false);
  const canShareMine = isAdmin && status === "RESPONDING";
  useEffect(() => {
    if (!canShareMine) setShareMine(false);
  }, [canShareMine]);
  const mySharing = useShareResponderLocation(
    canShareMine && shareMine ? alertId : null,
    user?.id ?? null,
  );

  // Before the first broadcast arrives, fall back to where the SOS was raised.
  const fallback: LivePosition | null =
    alert?.latitude != null && alert.longitude != null
      ? {
          latitude: alert.latitude,
          longitude: alert.longitude,
          accuracy: alert.accuracy,
          at: alert.created_at,
        }
      : null;
  const position = live.position ?? fallback;
  // Measured on this device's clock, so a phone with a wrong clock can't look live or dead.
  const sinceUpdate = live.receivedAt === null ? null : Math.max(0, now - live.receivedAt);
  const stale = sinceUpdate === null || sinceUpdate > STALE_MS;

  const headline = !isLive
    ? "This SOS has ended"
    : live.connection === "failed"
      ? "Live updates unavailable"
      : live.connection === "connecting"
        ? "Connecting to live updates…"
        : live.connection === "reconnecting"
          ? "Connection lost · reconnecting…"
          : sinceUpdate === null
            ? "Waiting for the phone to send its location"
            : stale
              ? `No update for ${formatAge(sinceUpdate)}`
              : `Live · updated ${formatAge(sinceUpdate)} ago`;

  const detail = !isLive
    ? null
    : live.connection === "failed"
      ? "You may not have access to follow this SOS, or the live service is down. Retrying automatically; the map shows the last saved location."
      : stale && live.connection === "live"
        ? live.position
          ? "The phone may have lost signal or closed the app. Showing its last known position."
          : "Showing where the SOS was raised until the first live update arrives."
        : null;
  const healthy = isLive && live.connection === "live" && !stale;

  const back = isAdmin
    ? { href: "/admin", label: "Command center" }
    : { href: "/sos", label: "Emergency SOS" };

  if (isLoading) {
    return (
      <>
        <PageHeader back={back} title="Live SOS" />
        <Skeleton className="h-[420px]" />
      </>
    );
  }

  if (!alert) {
    return (
      <>
        <PageHeader back={back} title="Live SOS" />
        <EmptyState
          icon={MapPinSimpleArea}
          title="SOS not found"
          description="This alert doesn't exist, or you don't have access to follow it."
        />
      </>
    );
  }

  return (
    <>
      <PageHeader
        back={back}
        title={`${labelize(alert.emergency_type)} SOS`}
        description={`Raised ${formatDateTime(alert.created_at)}${alert.address ? ` · ${alert.address}` : ""}`}
        action={status ? <StatusBadge status={status} tone={SOS_STATUS_TONE[status]} /> : null}
      />

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_320px]">
        <LiveMap position={position} trail={live.trail} />

        <aside className="space-y-8">
          <section aria-labelledby="live-heading">
            <SectionHeading id="live-heading" title="Live location" />
            <p
              className="mt-4 flex items-center gap-2 text-[15px] font-semibold"
              aria-live="polite"
            >
              <span
                aria-hidden
                className={cn(
                  "h-2.5 w-2.5 shrink-0",
                  !isLive ? "bg-muted-foreground" : healthy ? "live-dot bg-success" : "bg-warning",
                )}
              />
              {headline}
            </p>
            {detail ? <p className="mt-2 text-[15px] text-muted-foreground">{detail}</p> : null}

            {position ? (
              <dl className="mt-5 space-y-3 text-[15px]">
                <div>
                  <dt className="text-sm text-muted-foreground">Coordinates</dt>
                  <dd className="tabular-nums">
                    {position.latitude.toFixed(5)}, {position.longitude.toFixed(5)}
                  </dd>
                </div>
                {position.accuracy != null ? (
                  <div>
                    <dt className="text-sm text-muted-foreground">Accuracy</dt>
                    <dd className="tabular-nums">±{Math.round(position.accuracy)} m</dd>
                  </div>
                ) : null}
                <div>
                  <dt className="text-sm text-muted-foreground">Points received</dt>
                  <dd className="tabular-nums">{live.trail.length}</dd>
                </div>
              </dl>
            ) : (
              <p className="mt-4 text-[15px] text-muted-foreground">
                No location yet. The phone may not have allowed location access.
              </p>
            )}

            {position ? (
              <p className="mt-5">
                <TextLink
                  href={`https://www.google.com/maps?q=${position.latitude},${position.longitude}`}
                >
                  Open in Google Maps
                </TextLink>
              </p>
            ) : null}
          </section>

          {alert.message ? (
            <section aria-labelledby="message-heading">
              <SectionHeading id="message-heading" title="Message" />
              <p className="mt-4 text-[15px]">{alert.message}</p>
            </section>
          ) : null}

          {canShareMine ? (
            <section aria-labelledby="responder-share-heading">
              <SectionHeading id="responder-share-heading" title="Your location" />
              <p className="mt-4 text-[15px] text-muted-foreground">
                Let the person see where you are and how far away you are while you head to them.
              </p>
              <Button
                className="mt-4"
                variant={shareMine ? "outline" : "default"}
                onClick={() => setShareMine((value) => !value)}
              >
                {shareMine ? "Stop sharing my location" : "Share my location with them"}
              </Button>
              {shareMine ? (
                <p className="mt-3 text-sm text-muted-foreground" aria-live="polite">
                  {mySharing.error ??
                    (mySharing.lastSentAt ? "Sharing live." : "Getting your location…")}
                </p>
              ) : null}
            </section>
          ) : null}

          <SosChat alertId={alert.id} ownerId={alert.user_id} open={isLive} />
        </aside>
      </div>
    </>
  );
}

/** Leaflet map with a red square for the latest position and an ink trail behind it. */
function LiveMap({ position, trail }: { position: LivePosition | null; trail: LivePosition[] }) {
  const element = useRef<HTMLDivElement | null>(null);
  const leaflet = useRef<typeof import("leaflet") | null>(null);
  const map = useRef<LeafletMap | null>(null);
  const marker = useRef<Marker | null>(null);
  const accuracy = useRef<Circle | null>(null);
  const path = useRef<Polyline | null>(null);
  const [ready, setReady] = useState(false);

  // Leaflet touches `window`, so it loads on the client once there is a point to centre on.
  const hasPosition = position !== null;
  useEffect(() => {
    if (!hasPosition || !element.current || map.current) return;
    let cancelled = false;
    void import("leaflet").then((L) => {
      if (cancelled || !element.current || map.current) return;
      leaflet.current = L;
      const instance = L.map(element.current, { scrollWheelZoom: false }).setView([0, 0], 16);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap contributors",
      }).addTo(instance);
      map.current = instance;
      setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [hasPosition]);

  useEffect(
    () => () => {
      map.current?.remove();
      map.current = null;
    },
    [],
  );

  // Move the marker and extend the trail as updates arrive; keep the person in view.
  useEffect(() => {
    const L = leaflet.current;
    const instance = map.current;
    if (!ready || !L || !instance || !position) return;
    const point: [number, number] = [position.latitude, position.longitude];
    // Leaflet writes SVG attributes, which can't read CSS variables. The map tiles
    // are light in both themes, so these stay the light-theme colours.
    const red = "#d4351c";
    const ink = "#14161a";

    if (!marker.current) {
      marker.current = L.marker(point, {
        icon: L.divIcon({
          className: "",
          html: markerHtml,
          iconSize: [18, 18],
          iconAnchor: [9, 9],
        }),
        title: "Latest position",
        zIndexOffset: 1000,
      }).addTo(instance);
      instance.setView(point, 16);
    } else {
      marker.current.setLatLng(point);
      if (!instance.getBounds().pad(-0.2).contains(point)) instance.panTo(point);
    }

    if (position.accuracy != null) {
      if (!accuracy.current) {
        accuracy.current = L.circle(point, {
          radius: position.accuracy,
          color: red,
          weight: 1,
          fillOpacity: 0.08,
        }).addTo(instance);
      } else {
        accuracy.current.setLatLng(point).setRadius(position.accuracy);
      }
    }

    const line = trail.map((p) => [p.latitude, p.longitude] as [number, number]);
    if (!path.current) {
      path.current = L.polyline(line, { color: ink, weight: 3, opacity: 0.6 }).addTo(instance);
    } else {
      path.current.setLatLngs(line);
    }
  }, [ready, position, trail]);

  if (!position) {
    return (
      <div className="grid h-[420px] place-items-center border border-border bg-surface p-6 text-center text-[15px] text-muted-foreground">
        Waiting for a location…
      </div>
    );
  }

  return (
    <div
      ref={element}
      className="h-[420px] w-full border border-ink lg:h-[560px]"
      role="region"
      aria-label="Live map of the SOS location"
    />
  );
}
