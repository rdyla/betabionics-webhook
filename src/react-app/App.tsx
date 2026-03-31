import { useCallback, useEffect, useState } from "react";
import type { EventSummary, StoredEventDetail, ZoomEngagement } from "../worker/index";
import "./App.css";

type EventsResponse = {
	total: number;
	by_type: Record<string, number>;
	last_received: string | null;
	events: EventSummary[];
};

function formatTs(iso: string) {
	return new Date(iso).toLocaleString();
}

function formatDuration(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	const m = Math.floor(seconds / 60);
	const s = seconds % 60;
	return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

// ---- Event row -----------------------------------------------------------

function EventRow({
	event,
	onExpand,
}: {
	event: EventSummary;
	onExpand: (id: string) => void;
}) {
	const eventLabel = event.event.replace("contact_center.", "");

	return (
		<tr className="event-row" onClick={() => onExpand(event.id)}>
			<td>{formatTs(event.received_at)}</td>
			<td>
				<span className={`event-badge event-badge--${eventLabel}`}>
					{eventLabel}
				</span>
			</td>
			<td>{event.engagement_id ?? "—"}</td>
			<td>{event.disposition_name ?? "—"}</td>
			<td>{event.user_display_name ?? "—"}</td>
			<td>
				{event.consumer_display_name ?? "—"}
				{event.consumer_number && (
					<span className="subtext"> {event.consumer_number}</span>
				)}
			</td>
			<td>{event.queue_name ?? "—"}</td>
			<td>{event.channel ?? "—"}</td>
			<td>{event.engagement_direction ?? "—"}</td>
		</tr>
	);
}

// ---- Engagement card -----------------------------------------------------

function EngagementCard({ eng }: { eng: ZoomEngagement }) {
	const hasDurations =
		eng.duration != null ||
		eng.talk_duration != null ||
		eng.waiting_duration != null ||
		eng.wrap_up_duration != null;

	return (
		<div className="engagement-card">
			<h3 className="engagement-title">Engagement Details</h3>

			{(eng.start_time || eng.end_time) && (
				<div className="eng-row">
					<span className="eng-label">Time</span>
					<span className="eng-value">
						{eng.start_time ? formatTs(eng.start_time) : "?"}
						{" → "}
						{eng.end_time ? formatTs(eng.end_time) : "ongoing"}
					</span>
				</div>
			)}

			{hasDurations && (
				<div className="eng-row">
					<span className="eng-label">Duration</span>
					<span className="eng-value">
						{eng.duration != null && (
							<span className="dur-total">
								{formatDuration(eng.duration)}
							</span>
						)}
						<span className="dur-breakdown">
							{eng.talk_duration != null && (
								<span>Talk: {formatDuration(eng.talk_duration)}</span>
							)}
							{eng.waiting_duration != null && (
								<span>Wait: {formatDuration(eng.waiting_duration)}</span>
							)}
							{eng.wrap_up_duration != null && (
								<span>Wrap-up: {formatDuration(eng.wrap_up_duration)}</span>
							)}
							{eng.handling_duration != null && (
								<span>Handling: {formatDuration(eng.handling_duration)}</span>
							)}
						</span>
					</span>
				</div>
			)}

			{eng.agents && eng.agents.length > 0 && (
				<div className="eng-row">
					<span className="eng-label">
						{eng.agents.length === 1 ? "Agent" : "Agents"}
					</span>
					<span className="eng-value">
						{eng.agents.map((a) => a.display_name).join(", ")}
					</span>
				</div>
			)}

			{eng.consumers && eng.consumers.length > 0 && (
				<div className="eng-row">
					<span className="eng-label">
						{eng.consumers.length === 1 ? "Consumer" : "Consumers"}
					</span>
					<span className="eng-value">
						{eng.consumers.map((c, i) => (
							<span key={i}>
								{c.consumer_display_name}
								{c.consumer_number && (
									<span className="subtext"> {c.consumer_number}</span>
								)}
							</span>
						))}
					</span>
				</div>
			)}

			{eng.dispositions && eng.dispositions.length > 0 && (
				<div className="eng-row">
					<span className="eng-label">Disposition</span>
					<span className="eng-value">
						{eng.dispositions.map((d) => d.disposition_name).join(", ")}
					</span>
				</div>
			)}

			{eng.notes && eng.notes.length > 0 && (
				<div className="eng-row eng-row--notes">
					<span className="eng-label">Notes</span>
					<ul className="eng-notes">
						{eng.notes.map((n) => (
							<li key={n.note_id}>
								<span className="note-text">{n.note}</span>
							</li>
						))}
					</ul>
				</div>
			)}

			{eng.transcript_url && (
				<div className="eng-row">
					<span className="eng-label">Transcript</span>
					<span className="eng-value">
						<span className="transcript-note">
							Available — requires OAuth token to download
						</span>
					</span>
				</div>
			)}
		</div>
	);
}

// ---- Detail panel --------------------------------------------------------

function EventDetail({
	id,
	onClose,
}: {
	id: string;
	onClose: () => void;
}) {
	const [detail, setDetail] = useState<StoredEventDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [rawOpen, setRawOpen] = useState(false);
	const [retrying, setRetrying] = useState(false);

	useEffect(() => {
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;

		async function poll(attempt: number) {
			try {
				const r = await fetch(`/api/events/${id}`);
				const d = await r.json() as StoredEventDetail;
				if (cancelled) return;
				setDetail(d);
				// Keep polling until engagement is resolved (data or error), up to ~20s
				if (!d.engagement && !d.engagement_error && attempt < 10) {
					timer = setTimeout(() => poll(attempt + 1), 2000);
				}
			} catch (e) {
				if (!cancelled) setError(String(e));
			}
		}

		poll(0);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [id]);

	const refetch = () => {
		setRetrying(true);
		setDetail((d) => d ? { ...d, engagement: null, engagement_error: undefined } : d);
		fetch(`/api/events/${id}/refetch`, { method: "POST" })
			.then((r) => r.json() as Promise<StoredEventDetail>)
			.then(() => fetch(`/api/events/${id}`))
			.then((r) => r.json() as Promise<StoredEventDetail>)
			.then(setDetail)
			.catch((e) => setError(String(e)))
			.finally(() => setRetrying(false));
	};

	return (
		<div className="detail-panel">
			<div className="detail-header">
				<span>Engagement: {detail?.webhook?.payload
					? ((detail.webhook.payload as Record<string, unknown>).object as Record<string, unknown>)?.engagement_id as string ?? id
					: id}
				</span>
				<button onClick={onClose}>Close</button>
			</div>

			{error && <p className="error">{error}</p>}
			{!detail && !error && <p className="loading">Loading…</p>}

			{detail && (
				<div className="detail-body">
					{detail.engagement ? (
						<EngagementCard eng={detail.engagement} />
					) : detail.engagement_error ? (
						<div className="banner-error">
							<strong>Engagement fetch failed:</strong> {detail.engagement_error}
							<button onClick={refetch} disabled={retrying} style={{ marginLeft: "0.75rem" }}>
								{retrying ? "Retrying…" : "Retry"}
							</button>
						</div>
					) : (
						<div className="loading-row">
							<span>Fetching engagement details from Zoom…</span>
							<button onClick={refetch} disabled={retrying}>
								{retrying ? "Retrying…" : "Retry now"}
							</button>
						</div>
					)}

					<details className="raw-details" open={rawOpen} onToggle={(e) => setRawOpen((e.target as HTMLDetailsElement).open)}>
						<summary className="raw-summary">Raw Payload</summary>
						<pre className="json-view">
							{JSON.stringify(detail.webhook, null, 2)}
						</pre>
					</details>
				</div>
			)}
		</div>
	);
}

// ---- App root ------------------------------------------------------------

export default function App() {
	const [data, setData] = useState<EventsResponse | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [clearing, setClearing] = useState(false);

	const load = useCallback(() => {
		setLoading(true);
		fetch("/api/events")
			.then((r) => r.json() as Promise<EventsResponse>)
			.then((d) => {
				setData(d);
				setError(null);
			})
			.catch((e) => setError(String(e)))
			.finally(() => setLoading(false));
	}, []);

	useEffect(() => {
		load();
		const interval = setInterval(load, 30_000);
		return () => clearInterval(interval);
	}, [load]);

	const clearAll = () => {
		if (!confirm("Delete all stored events?")) return;
		setClearing(true);
		fetch("/api/events", { method: "DELETE" })
			.then(() => {
				setData(null);
				setExpandedId(null);
				load();
			})
			.finally(() => setClearing(false));
	};

	return (
		<div className="app">
			<header className="app-header">
				<div>
					<h1>Beta Bionics</h1>
					<p>Zoom Contact Center Webhook Monitor</p>
				</div>
				<div className="header-actions">
					<button onClick={load} disabled={loading}>
						{loading ? "Refreshing…" : "Refresh"}
					</button>
					<button
						onClick={clearAll}
						disabled={clearing}
						className="btn-danger"
					>
						Clear All
					</button>
				</div>
			</header>

			{error && <div className="banner-error">Error: {error}</div>}

			{data && (
				<section className="summary">
					<div className="stat-card">
						<span className="stat-value">{data.total}</span>
						<span className="stat-label">Total Events</span>
					</div>
					<div className="stat-card">
						<span className="stat-value">
							{data.last_received ? formatTs(data.last_received) : "—"}
						</span>
						<span className="stat-label">Last Received</span>
					</div>
					{Object.entries(data.by_type).map(([type, count]) => (
						<div key={type} className="stat-card">
							<span className="stat-value">{count}</span>
							<span className="stat-label">
								<code>{type}</code>
							</span>
						</div>
					))}
				</section>
			)}

			{expandedId && (
				<EventDetail
					id={expandedId}
					onClose={() => setExpandedId(null)}
				/>
			)}

			<section className="events-section">
				{(!data || data.events.length === 0) && !loading && (
					<p className="empty">
						No events yet. Point your Zoom Contact Center webhook at{" "}
						<code>/api/webhook</code>.
					</p>
				)}
				{data && data.events.length > 0 && (
					<table className="events-table">
						<thead>
							<tr>
								<th>Received</th>
								<th>Event</th>
								<th>Engagement ID</th>
								<th>Disposition</th>
								<th>Agent</th>
								<th>Consumer</th>
								<th>Queue</th>
								<th>Channel</th>
								<th>Direction</th>
							</tr>
						</thead>
						<tbody>
							{data.events.map((e) => (
								<EventRow
									key={e.id}
									event={e}
									onExpand={setExpandedId}
								/>
							))}
						</tbody>
					</table>
				)}
			</section>
		</div>
	);
}
