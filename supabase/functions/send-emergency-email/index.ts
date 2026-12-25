import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface EmergencyAlertRequest {
  message?: string;
  latitude?: number | null;
  longitude?: number | null;
}

serve(async (req: Request) => {
  // Handle CORS preflight requests
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Unauthorized: Missing Authorization header" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || supabaseAnonKey;
    const resendApiKey = Deno.env.get("RESEND_API_KEY");
    const resendFromEmail = Deno.env.get("RESEND_FROM_EMAIL") || "PHOENIX <onboarding@resend.dev>";

    // Initialize Supabase Client with Auth header to verify user
    const supabaseClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    // Validate authentication token
    const token = authHeader.replace("Bearer ", "");
    const {
      data: { user },
      error: userError,
    } = await supabaseClient.auth.getUser(token);

    if (userError || !user) {
      return new Response(
        JSON.stringify({ error: "Unauthorized: Invalid or expired authentication token" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // Initialize Admin Supabase Client to bypass RLS for updating alert status if needed
    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);

    // Fetch user profile
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("*")
      .eq("id", user.id)
      .maybeSingle();

    if (profileError) {
      console.error("Error fetching profile:", profileError);
    }

    // Build the recipient list: the profile's emergency contact first (so the cap never drops it),
    // then all emergency_contacts (primary first). Invalid emails are skipped, duplicates are
    // removed case-insensitively, and the list is capped at 20.
    const { data: contacts } = await supabaseAdmin
      .from("emergency_contacts")
      .select("email, name")
      .eq("user_id", user.id)
      .order("is_primary", { ascending: false });

    const candidates: { email: string; name: string | null }[] = [
      {
        email: String(profile?.emergency_contact_email || "").trim(),
        name: profile?.emergency_contact_name?.trim() || null,
      },
    ];
    for (const c of contacts || []) {
      candidates.push({ email: String(c.email || "").trim(), name: c.name?.trim() || null });
    }

    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const seen = new Set<string>();
    const recipients: { email: string; name: string | null }[] = [];
    for (const c of candidates) {
      const key = c.email.toLowerCase();
      if (!emailPattern.test(c.email) || seen.has(key)) continue;
      seen.add(key);
      recipients.push(c);
      if (recipients.length >= 20) break;
    }

    // Parse request body
    let body: EmergencyAlertRequest = {};
    try {
      body = await req.json();
    } catch {
      // Empty body is okay, defaults used
    }

    const alertMessage = (body.message?.trim() || "Emergency SOS alert triggered by user.").slice(
      0,
      500,
    );
    const latitude = typeof body.latitude === "number" ? body.latitude : null;
    const longitude = typeof body.longitude === "number" ? body.longitude : null;
    const userName =
      profile?.full_name || user.user_metadata?.full_name || user.email || "PHOENIX user";

    // Validate emergency contact emails
    if (recipients.length === 0) {
      // Create record with failed status if no contact configured
      const { data: failedAlert } = await supabaseAdmin
        .from("emergency_alerts")
        .insert({
          user_id: user.id,
          message: alertMessage,
          latitude,
          longitude,
          status: "failed",
          email_sent_to: null,
        })
        .select()
        .single();

      return new Response(
        JSON.stringify({
          error: "Please configure an emergency contact before using this feature.",
          alert: failedAlert,
        }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // Light per-user throttle, checked before any rows are inserted
    const windowStart = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const { count: recentCount } = await supabaseAdmin
      .from("emergency_alerts")
      .select("id", { count: "exact", head: true })
      .eq("user_id", user.id)
      .gte("created_at", windowStart);

    if ((recentCount ?? 0) > 60) {
      return new Response(
        JSON.stringify({
          error:
            "Too many alerts sent in a short time. Please call emergency services directly if you need help.",
        }),
        { status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // Insert one pending emergency_alerts record per recipient
    const { data: insertedAlerts, error: insertError } = await supabaseAdmin
      .from("emergency_alerts")
      .insert(
        recipients.map((r) => ({
          user_id: user.id,
          message: alertMessage,
          latitude,
          longitude,
          status: "pending",
          email_sent_to: r.email,
        })),
      )
      .select();

    if (insertError || !insertedAlerts || insertedAlerts.length === 0) {
      console.error("Failed to create emergency_alerts records:", insertError);
      return new Response(
        JSON.stringify({ error: "Failed to record emergency alert in database" }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    const alertRecords = insertedAlerts;
    const recipientNames = new Map(
      recipients.filter((r) => r.name).map((r) => [r.email.toLowerCase(), r.name as string]),
    );

    // Check Resend API Key
    if (!resendApiKey) {
      console.warn("RESEND_API_KEY environment variable is not configured.");
      const { data: failedAlerts } = await supabaseAdmin
        .from("emergency_alerts")
        .update({ status: "failed" })
        .in(
          "id",
          alertRecords.map((a) => a.id),
        )
        .select();

      return new Response(
        JSON.stringify({
          error:
            "RESEND_API_KEY is not configured on the server. Please set the RESEND_API_KEY secret in Supabase Edge Function settings.",
          alerts: failedAlerts || alertRecords.map((a) => ({ ...a, status: "failed" })),
        }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // Prepare location string and link
    const hasLocation = latitude !== null && longitude !== null;
    const locationStr = hasLocation
      ? `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`
      : "Location unavailable";
    const mapLink = hasLocation ? `https://www.google.com/maps?q=${latitude},${longitude}` : "N/A";
    const timestampStr = new Date().toLocaleString("en-US", { timeZoneName: "short" });

    // Format Email Body
    const emailText = `🚨 PHOENIX EMERGENCY ALERT

User:
${userName} (${user.email || "No email"})

Message:
${alertMessage}

Time:
${timestampStr}

Location:
${locationStr}

Location link:
${mapLink}

Please contact the user immediately.`;

    const safeName = esc(String(userName));
    const safeMessage = esc(alertMessage);
    const safeEmail = esc(user.email || "");

    const emailHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 2px solid #d4351c; border-radius: 8px; overflow: hidden;">
        <div style="background-color: #d4351c; color: #ffffff; padding: 16px 24px;">
          <h1 style="margin: 0; font-size: 20px; font-weight: bold;">🚨 PHOENIX EMERGENCY ALERT</h1>
        </div>
        <div style="padding: 24px; background-color: #ffffff; color: #1f2937; line-height: 1.6;">
          <p style="font-size: 16px; font-weight: bold; color: #a32a16; margin-top: 0;">
            Immediate assistance may be required for ${safeName}.
          </p>
          <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
            <tr>
              <td style="padding: 8px 0; font-weight: bold; width: 140px; color: #4b5563;">User:</td>
              <td style="padding: 8px 0; font-weight: 600;">${safeName} &lt;${safeEmail}&gt;</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; font-weight: bold; color: #4b5563;">Message:</td>
              <td style="padding: 8px 0; background-color: #fef2f2; border-left: 4px solid #d4351c; padding-left: 12px;">${safeMessage}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; font-weight: bold; color: #4b5563;">Time:</td>
              <td style="padding: 8px 0;">${timestampStr}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; font-weight: bold; color: #4b5563;">Location:</td>
              <td style="padding: 8px 0;">${locationStr}</td>
            </tr>
            ${
              hasLocation
                ? `<tr>
                    <td style="padding: 8px 0; font-weight: bold; color: #4b5563;">Map Link:</td>
                    <td style="padding: 8px 0;"><a href="${mapLink}" target="_blank" style="color: #2563eb; text-decoration: underline; font-weight: 600;">View Location on Google Maps</a></td>
                  </tr>`
                : `<tr>
                    <td style="padding: 8px 0; font-weight: bold; color: #4b5563;">Map Link:</td>
                    <td style="padding: 8px 0; color: #9ca3af; italic;">Location permission was unavailable</td>
                  </tr>`
            }
          </table>
          <div style="margin-top: 24px; padding: 12px; background-color: #fff1f2; border-radius: 6px; border: 1px solid #fecdd3; color: #9f1239; font-weight: bold; text-align: center;">
            Please contact the user immediately.
          </div>
        </div>
        <div style="background-color: #f9fafb; padding: 12px 24px; border-top: 1px solid #e5e7eb; font-size: 12px; color: #6b7280; text-align: center;">
          Sent automatically by PHOENIX safety alerts
        </div>
      </div>
    `;

    // Send one email per contact. Each send succeeds or fails on its own, so one bad
    // address (or Resend test mode, which only accepts the account owner's address)
    // can't block the others. Sequential to stay under Resend's rate limit; retry once
    // on 429 / 5xx.
    async function sendOne(record: { email_sent_to: unknown }): Promise<string | null> {
      const to = String(record.email_sent_to);
      const greetingName = recipientNames.get(to.toLowerCase());
      const greetingText = greetingName ? `Hi ${greetingName},\n\n` : "";
      const greetingHtml = greetingName
        ? `<p style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto 12px; color: #1f2937;">Hi ${esc(greetingName)},</p>`
        : "";
      const payload = {
        from: resendFromEmail,
        to: [to],
        subject: `🚨 PHOENIX EMERGENCY ALERT: ${userName}`,
        text: greetingText + emailText,
        html: greetingHtml + emailHtml,
      };

      let lastError = "Failed to send email via Resend API";
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${resendApiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10_000),
          });
          if (res.ok) return null;

          const data = await res.json().catch(() => ({}));
          console.error(`Resend API error for ${to}:`, data);
          lastError = data.message || lastError;

          const retryable = res.status === 429 || res.status >= 500;
          if (!retryable || attempt === 1) break;
          const retryAfter = Number(res.headers.get("retry-after"));
          const waitMs = retryAfter > 0 ? Math.min(retryAfter, 5) * 1000 : 1000;
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
      } catch (err: unknown) {
        console.error(`Resend request failed for ${to}:`, err);
        lastError =
          err instanceof Error && err.name === "TimeoutError"
            ? "Timed out sending email via Resend API"
            : "Failed to send email via Resend API";
      }
      return lastError;
    }

    const sent: string[] = [];
    const failed: { email: string; error: string }[] = [];
    const sentIds: string[] = [];
    const failedIds: string[] = [];
    for (const [i, record] of alertRecords.entries()) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 300)); // Resend per-second limit
      const error = await sendOne(record);
      if (error === null) {
        sent.push(String(record.email_sent_to));
        sentIds.push(record.id);
      } else {
        failed.push({ email: String(record.email_sent_to), error });
        failedIds.push(record.id);
      }
    }

    const nowIso = new Date().toISOString();
    const updates = await Promise.all([
      sentIds.length
        ? supabaseAdmin
            .from("emergency_alerts")
            .update({ status: "sent", sent_at: nowIso })
            .in("id", sentIds)
            .select()
        : Promise.resolve({ data: [], error: null }),
      failedIds.length
        ? supabaseAdmin
            .from("emergency_alerts")
            .update({ status: "failed" })
            .in("id", failedIds)
            .select()
        : Promise.resolve({ data: [], error: null }),
    ]);

    let alerts: Record<string, unknown>[] = updates.flatMap((u) => u.data || []);
    if (updates.some((u) => u.error) || alerts.length !== alertRecords.length) {
      console.error(
        "Failed to update emergency_alerts status; returning in-memory rows:",
        updates.map((u) => u.error),
      );
      alerts = alertRecords.map((a) =>
        sentIds.includes(a.id)
          ? { ...a, status: "sent", sent_at: nowIso }
          : { ...a, status: "failed" },
      );
    }

    if (sent.length === 0) {
      return new Response(
        JSON.stringify({
          error: failed[0]?.error || "Failed to send email via Resend API",
          sent: [],
          failed,
          alerts,
        }),
        { status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: `Emergency alert sent to ${sent.length} of ${alertRecords.length} contacts`,
        sent,
        failed,
        alerts,
        // Kept for backward compatibility with single-recipient clients
        alert: alerts.find((a) => a.status === "sent"),
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Internal Server Error";
    console.error("Unhandled error in Edge Function:", err);
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
