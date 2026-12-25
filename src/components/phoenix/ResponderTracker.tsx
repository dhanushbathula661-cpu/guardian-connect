"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Map as LeafletMap, Marker } from "leaflet";
import { SectionHeading } from "@/components/phoenix/AppShell";
import { distanceKm } from "@/lib/phoenix/geolocation";
import {
  LOCATION_INTERVAL_MS,
  RESPONDER_GONE_MS,
  useResponderLocations,
} from "@/lib/phoenix/realtime";
import type { LivePosition } from "@/lib/phoenix/realtime";

/** A responder silent for longer than this is shown as last known. */
const STALE_MS = LOCATION_INTERVAL_MS * 6;

export function formatDistance(km: number): string {
  if (km < 1) return `${Math.max(10, Math.round((km * 1000) / 10) * 10)} m`;
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} km`;
}

/**
 * For the person who raised an SOS: where the responders heading to them are,
 * and how far away. `me` is this device's latest shared position.
 */
export function ResponderTracker({
  alertId,
  me,
  className,
}: {
  alertId: string;
  me: LivePosition | null;
  className?: string;
}) {
  const { responders } = useResponderLocations(alertId);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 2000);
    return () => window.clearInterval(timer);
  }, []);

  // Someone silent for minutes has stopped sharing; don't keep showing them.
  const list = Object.values(responders)
    .filter((r) => now - r.receivedAt < RESPONDER_GONE_MS)
    .sort((a, b) => b.receivedAt - a.receivedAt);
  // Only a new fix (not the 2-second clock tick) should move the markers.
  const positionsKey = list.map((r) => `${r.position.responder_id}@${r.position.at}`).join("|");
  const positions = useMemo(
    () => list.map((r) => r.position),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [positionsKey],
  );
  if (!list.length) return null;

  return (
    <section aria-labelledby={`responders-heading-${alertId}`} className={className}>
      <SectionHeading id={`responders-heading-${alertId}`} title="Responder on the way" />
      <ul className="mt-4 space-y-2 text-[15px]" aria-live="polite">
        {list.map(({ position, receivedAt }, index) => {
          const age = now - receivedAt;
          const distance = me
            ? formatDistance(
                distanceKm(
                  { lat: me.latitude, lon: me.longitude },
                  { lat: position.latitude, lon: position.longitude },
                ),
              )
            : null;
          return (
            <li key={position.responder_id} className="flex items-center gap-2">
              <span aria-hidden className="h-2.5 w-2.5 shrink-0 bg-ink" />
              <span>
                <span className="font-semibold">
                  {list.length > 1 ? `Responder ${index + 1}` : "Responder"}
                </span>
                {distance ? ` is ${distance} away` : " is sharing their location"}
                <span className="text-muted-foreground">
                  {age > STALE_MS
                    ? " · last known position"
                    : ` · updated ${Math.max(1, Math.round(age / 1000))}s ago`}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
      <ResponderMap me={me} responders={positions} />
    </section>
  );
}

function ResponderMap({ me, responders }: { me: LivePosition | null; responders: LivePosition[] }) {
  const element = useRef<HTMLDivElement | null>(null);
  const leaflet = useRef<typeof import("leaflet") | null>(null);
  const map = useRef<LeafletMap | null>(null);
  const markers = useRef<Marker[]>([]);
  const fitted = useRef(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void import("leaflet").then((L) => {
      if (cancelled || !element.current || map.current) return;
      leaflet.current = L;
      map.current = L.map(element.current, { scrollWheelZoom: false }).setView([0, 0], 14);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap contributors",
      }).addTo(map.current);
      setReady(true);
    });
    return () => {
      cancelled = true;
      map.current?.remove();
      map.current = null;
      markers.current = [];
    };
  }, []);

  useEffect(() => {
    const L = leaflet.current;
    const instance = map.current;
    if (!ready || !L || !instance) return;
    markers.current.forEach((marker) => marker.remove());
    // Leaflet can't read CSS variables; the tiles are light in both themes.
    const square = (color: string) =>
      L.divIcon({
        className: "",
        html: `<span style="display:block;width:16px;height:16px;background:${color};border:3px solid #fff;outline:1px solid #14161a"></span>`,
        iconSize: [16, 16],
        iconAnchor: [8, 8],
      });
    const points: [number, number][] = [];
    const next: Marker[] = [];
    if (me) {
      points.push([me.latitude, me.longitude]);
      next.push(
        L.marker([me.latitude, me.longitude], { icon: square("#d4351c"), title: "You" }).addTo(
          instance,
        ),
      );
    }
    for (const r of responders) {
      points.push([r.latitude, r.longitude]);
      next.push(
        L.marker([r.latitude, r.longitude], { icon: square("#1d70b8"), title: "Responder" }).addTo(
          instance,
        ),
      );
    }
    markers.current = next;
    // Frame everyone once; after that, let the person pan freely.
    if (points.length && !fitted.current) {
      fitted.current = true;
      instance.fitBounds(L.latLngBounds(points).pad(0.3), { maxZoom: 16 });
    }
  }, [ready, me, responders]);

  return (
    <div className="mt-4">
      <div
        ref={element}
        className="h-64 w-full border border-ink"
        role="region"
        aria-label="Map of your position and the responder's"
      />
      <p className="mt-2 flex gap-4 text-sm text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="h-2.5 w-2.5 bg-[#d4351c]" /> You
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="h-2.5 w-2.5 bg-[#1d70b8]" /> Responder
        </span>
      </p>
    </div>
  );
}
