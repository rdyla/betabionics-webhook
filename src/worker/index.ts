/// <reference path="../../worker-configuration.d.ts" />
import { Hono } from "hono";
import { cors } from "hono/cors";

// ---- Shared types --------------------------------------------------------

export type EventSummary = {
	id: string;
	event: string;
	event_ts: number;
	received_at: string;
	account_id?: string;
	engagement_id?: string;
	engagement_direction?: string;
	disposition_name?: string;
	disposition_description?: string;
	user_id?: string;
	user_display_name?: string;
	consumer_display_name?: string;
	consumer_number?: string;
	queue_name?: string;
	channel?: string;
	channel_source?: string;
	date_time_ms?: string;
};

export type ZoomEngagement = {
	engagement_id?: string;
	start_time?: string;
	end_time?: string;
	duration?: number;
	talk_duration?: number;
	waiting_duration?: number;
	wrap_up_duration?: number;
	handling_duration?: number;
	flow_duration?: number;
	direction?: string;
	agents?: { user_id: string; display_name: string }[];
	consumers?: {
		consumer_id: string;
		consumer_display_name: string;
		consumer_number: string;
	}[];
	dispositions?: { disposition_id: string; disposition_name: string }[];
	notes?: {
		user_id: string;
		note_id: string;
		note: string;
		last_modified_time: string;
	}[];
	transcript_url?: string;
};

export type StoredEventDetail = {
	webhook: Record<string, unknown>;
	engagement: ZoomEngagement | null;
	engagement_error?: string;
};

// ---- Zoom OAuth ----------------------------------------------------------

async function getZoomAccessToken(env: Env): Promise<string> {
	const cached = await env.EVENTS_KV.get("zoom:access_token");
	if (cached) return cached;

	const credentials = btoa(`${env.ZOOM_CLIENT_ID}:${env.ZOOM_CLIENT_SECRET}`);
	const resp = await fetch(
		`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${env.ZOOM_ACCOUNT_ID}`,
		{
			method: "POST",
			headers: { Authorization: `Basic ${credentials}` },
		}
	);
	if (!resp.ok) throw new Error(`Zoom OAuth failed: ${resp.status}`);

	const data = await resp.json<{ access_token: string; expires_in: number }>();
	await env.EVENTS_KV.put("zoom:access_token", data.access_token, {
		expirationTtl: data.expires_in - 60,
	});
	return data.access_token;
}

async function fetchAndStoreEngagement(
	id: string,
	engagementId: string,
	env: Env
): Promise<void> {
	const raw = await env.EVENTS_KV.get(`events:full:${id}`);
	if (!raw) return;
	const stored: StoredEventDetail = JSON.parse(raw);

	try {
		const token = await getZoomAccessToken(env);
		const resp = await fetch(
			`https://api.zoom.us/v2/contact_center/engagements/${engagementId}`,
			{ headers: { Authorization: `Bearer ${token}` } }
		);
		if (!resp.ok) {
			const body = await resp.text();
			stored.engagement_error = `Zoom API ${resp.status}: ${body}`;
			await env.EVENTS_KV.put(`events:full:${id}`, JSON.stringify(stored));
			return;
		}
		stored.engagement = await resp.json<ZoomEngagement>();
	} catch (err) {
		stored.engagement_error = String(err);
	}

	await env.EVENTS_KV.put(`events:full:${id}`, JSON.stringify(stored));
}

// ---- App -----------------------------------------------------------------

const MAX_INDEX_SIZE = 200;
const app = new Hono<{ Bindings: Env }>();

app.use("/api/*", cors());

app.post("/api/webhook", async (c) => {
	const body = await c.req.json<Record<string, unknown>>();

	// Handle Zoom URL validation challenge
	if (body.event === "endpoint.url_validation") {
		const plainToken = (body.payload as Record<string, string> | undefined)
			?.plainToken;
		const secret = c.env.ZOOM_SECRET_TOKEN;
		if (plainToken && secret) {
			const enc = new TextEncoder();
			const key = await crypto.subtle.importKey(
				"raw",
				enc.encode(secret),
				{ name: "HMAC", hash: "SHA-256" },
				false,
				["sign"]
			);
			const sig = await crypto.subtle.sign("HMAC", key, enc.encode(plainToken));
			const encryptedToken = Array.from(new Uint8Array(sig))
				.map((b) => b.toString(16).padStart(2, "0"))
				.join("");
			return c.json({ plainToken, encryptedToken });
		}
		return c.json({ plainToken }, 200);
	}

	const id = `${body.event_ts ?? Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
	const payload = body.payload as Record<string, unknown> | undefined;
	const obj = (payload?.object ?? {}) as Record<string, unknown>;

	const summary: EventSummary = {
		id,
		event: (body.event as string) ?? "unknown",
		event_ts: (body.event_ts as number) ?? Date.now(),
		received_at: new Date().toISOString(),
		account_id: payload?.account_id as string | undefined,
		engagement_id: obj.engagement_id as string | undefined,
		engagement_direction: obj.engagement_direction as string | undefined,
		disposition_name: obj.disposition_name as string | undefined,
		disposition_description: obj.disposition_description as string | undefined,
		user_id: obj.user_id as string | undefined,
		user_display_name: obj.user_display_name as string | undefined,
		consumer_display_name: obj.consumer_display_name as string | undefined,
		consumer_number: obj.consumer_number as string | undefined,
		queue_name: obj.queue_name as string | undefined,
		channel: obj.channel as string | undefined,
		channel_source: obj.channel_source as string | undefined,
		date_time_ms: obj.date_time_ms as string | undefined,
	};

	const stored: StoredEventDetail = { webhook: body, engagement: null };
	await c.env.EVENTS_KV.put(`events:full:${id}`, JSON.stringify(stored));

	const indexRaw = await c.env.EVENTS_KV.get("events:index");
	const index: EventSummary[] = indexRaw ? JSON.parse(indexRaw) : [];
	index.unshift(summary);
	if (index.length > MAX_INDEX_SIZE) index.splice(MAX_INDEX_SIZE);
	await c.env.EVENTS_KV.put("events:index", JSON.stringify(index));

	// Fetch engagement details in the background — don't make Zoom wait
	if (summary.engagement_id) {
		c.executionCtx.waitUntil(
			fetchAndStoreEngagement(id, summary.engagement_id, c.env)
		);
	}

	return c.json({ ok: true, id }, 200);
});

app.get("/api/events", async (c) => {
	const indexRaw = await c.env.EVENTS_KV.get("events:index");
	const events: EventSummary[] = indexRaw ? JSON.parse(indexRaw) : [];

	const byType: Record<string, number> = {};
	for (const e of events) {
		byType[e.event] = (byType[e.event] ?? 0) + 1;
	}

	return c.json({
		total: events.length,
		by_type: byType,
		last_received: events[0]?.received_at ?? null,
		events,
	});
});

app.get("/api/events/:id", async (c) => {
	const id = c.req.param("id");
	const raw = await c.env.EVENTS_KV.get(`events:full:${id}`);
	if (!raw) return c.json({ error: "not found" }, 404);
	return c.json(JSON.parse(raw) as StoredEventDetail);
});

// Returns which Zoom credentials are present (never their values)
app.get("/api/debug/credentials", (c) => {
	return c.json({
		ZOOM_ACCOUNT_ID: !!c.env.ZOOM_ACCOUNT_ID,
		ZOOM_CLIENT_ID: !!c.env.ZOOM_CLIENT_ID,
		ZOOM_CLIENT_SECRET: !!c.env.ZOOM_CLIENT_SECRET,
		ZOOM_SECRET_TOKEN: !!c.env.ZOOM_SECRET_TOKEN,
	});
});

// Full end-to-end debug: fresh token + raw engagement API response
app.get("/api/debug/zoom/:engagementId", async (c) => {
	const engagementId = c.req.param("engagementId");

	// Step 1: fresh token (bypass cache)
	const credentials = btoa(`${c.env.ZOOM_CLIENT_ID}:${c.env.ZOOM_CLIENT_SECRET}`);
	const tokenResp = await fetch(
		`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${c.env.ZOOM_ACCOUNT_ID}`,
		{ method: "POST", headers: { Authorization: `Basic ${credentials}` } }
	);
	const tokenBody = await tokenResp.text();

	if (!tokenResp.ok) {
		return c.json({ step: "oauth", status: tokenResp.status, body: tokenBody });
	}

	const tokenData = JSON.parse(tokenBody) as {
		access_token?: string;
		scope?: string;
		token_type?: string;
	};

	// Step 2: call engagement API
	const engResp = await fetch(
		`https://api.zoom.us/v2/contact_center/engagements/${engagementId}`,
		{ headers: { Authorization: `Bearer ${tokenData.access_token}` } }
	);
	const engBody = await engResp.text();

	// Step 3: list queues (different CC endpoint)
	const queuesResp = await fetch(
		`https://api.zoom.us/v2/contact_center/queues?page_size=1`,
		{ headers: { Authorization: `Bearer ${tokenData.access_token}` } }
	);
	const queuesBody = await queuesResp.text();

	// Step 4: basic non-CC endpoint to confirm token validity
	const usersResp = await fetch(
		`https://api.zoom.us/v2/users?page_size=1`,
		{ headers: { Authorization: `Bearer ${tokenData.access_token}` } }
	);
	const usersBody = await usersResp.text();

	return c.json({
		oauth_status: tokenResp.status,
		token_type: tokenData.token_type,
		account_id_prefix: c.env.ZOOM_ACCOUNT_ID?.slice(0, 6) ?? "MISSING",
		users_api_status: usersResp.status,
		engagement_status: engResp.status,
		engagement_body: engBody,
		queues_status: queuesResp.status,
		queues_body: queuesBody,
		users_body: usersBody,
	});
});

// Synchronously re-fetch the engagement for a stored event and return the result
app.post("/api/events/:id/refetch", async (c) => {
	const id = c.req.param("id");
	const raw = await c.env.EVENTS_KV.get(`events:full:${id}`);
	if (!raw) return c.json({ error: "event not found" }, 404);

	const stored: StoredEventDetail = JSON.parse(raw);
	const engagementId = (
		(stored.webhook.payload as Record<string, unknown> | undefined)
			?.object as Record<string, unknown> | undefined
	)?.engagement_id as string | undefined;

	if (!engagementId) return c.json({ error: "no engagement_id in event" }, 400);

	// Clear previous error so UI doesn't immediately show stale error
	delete stored.engagement_error;

	try {
		const token = await getZoomAccessToken(c.env);
		const resp = await fetch(
			`https://api.zoom.us/v2/contact_center/engagements/${engagementId}`,
			{ headers: { Authorization: `Bearer ${token}` } }
		);
		if (!resp.ok) {
			const body = await resp.text();
			if (resp.status === 401) {
				await c.env.EVENTS_KV.delete("zoom:access_token");
			}
			stored.engagement_error = `Zoom API ${resp.status}: ${body}`;
		} else {
			stored.engagement = await resp.json<ZoomEngagement>();
		}
	} catch (err) {
		stored.engagement_error = String(err);
	}

	await c.env.EVENTS_KV.put(`events:full:${id}`, JSON.stringify(stored));
	return c.json({ engagement: stored.engagement, error: stored.engagement_error ?? null });
});

app.delete("/api/zoom-token", async (c) => {
	await c.env.EVENTS_KV.delete("zoom:access_token");
	return c.json({ ok: true, message: "Cached Zoom token cleared" });
});

app.delete("/api/events", async (c) => {
	const indexRaw = await c.env.EVENTS_KV.get("events:index");
	if (indexRaw) {
		const index: EventSummary[] = JSON.parse(indexRaw);
		await Promise.all(
			index.map((e) => c.env.EVENTS_KV.delete(`events:full:${e.id}`))
		);
		await c.env.EVENTS_KV.delete("events:index");
	}
	return c.json({ ok: true });
});

export default app;
