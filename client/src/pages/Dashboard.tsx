import type { Alert, Child, ChildStatus, ClientToServerEvents, ServerToClientEvents } from "@clms/shared";
import { useEffect, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { ApiFailure, OUTAGE, api, entryOrigin, leaveEntry } from "../api";
import { useAuth } from "../auth";
import { AlertBanner } from "../components/AlertBanner";
import { ChildPanel } from "../components/ChildPanel";
import { FieldForm } from "../components/FieldForm";
import { effectiveStatus, isOpen, mergeAlert } from "../dashboard";

const NAME_ERROR = "Nhập tên của bé, tối đa 100 ký tự";
const SOCKET_RETRY_MS = 3000;

type Received = { status: ChildStatus; at: number };

export function Dashboard() {
  const { parent, logout } = useAuth();
  const [failed, setFailed] = useState(false);
  const [children, setChildren] = useState<Child[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [syncFailed, setSyncFailed] = useState(false);
  // Keyed by id: the notifier resends until a delivered() lands, so one alert can arrive more than once.
  const [alerts, setAlerts] = useState<Record<string, Alert>>({});
  const [statuses, setStatuses] = useState<Record<string, Received>>({});
  const [monitoring, setMonitoring] = useState<Record<string, boolean>>({});
  const [socketDown, setSocketDown] = useState(false);
  const [connects, setConnects] = useState(0);
  const [now, setNow] = useState(Date.now());

  const merge = (list: Alert[]) =>
    setAlerts((all) => {
      const next = { ...all };
      for (const a of list) next[a.id] = mergeAlert(next[a.id], a);
      return next;
    });
  // A status asked for before the held one arrived is older than it, so a slow reload never replaces a newer push.
  const keepStatus = (childId: string, status: ChildStatus, at: number) =>
    setStatuses((all) => ((all[childId]?.at ?? -Infinity) > at ? all : { ...all, [childId]: { status, at } }));
  const keepMonitoring = (childId: string, enabled: boolean) => setMonitoring((all) => ({ ...all, [childId]: enabled }));
  const sync = (childId: string) => {
    const sentAt = Date.now();
    return Promise.all([
      api.monitoring(childId).then((m) => keepMonitoring(childId, m.enabled)),
      api.status(childId).then((s) => {
        keepStatus(childId, s, sentAt);
        // Only fills a gap (GET monitoring failed): a GET status sent before a PUT off must not turn the label back on.
        setMonitoring((all) => (childId in all ? all : { ...all, [childId]: s.monitoring_enabled }));
      }),
      api.alerts(childId).then(merge),
    ]);
  };

  useEffect(() => {
    api.children().then(setChildren, () => setLoadFailed(true));
  }, []);

  // D6-1/D6-7: a push missed while the socket was down heals on the next connect, so reload on mount and on every connect.
  const ids = children?.map((c) => c.id).join(",") ?? "";
  useEffect(() => {
    if (!ids) return;
    Promise.all(ids.split(",").map(sync)).then(
      () => {
        setSyncFailed(false);
        setFailed(false);
      },
      () => setSyncFailed(true),
    );
  }, [ids, connects]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let socket: Socket<ServerToClientEvents, ClientToServerEvents>;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const open = () => {
      const origin = entryOrigin();
      // Websocket only: the two servers share no polling session (D7-8).
      socket = io(origin || undefined, { transports: ["websocket"], withCredentials: true });
      socket.on("alert:new", (alert, delivered) => {
        merge([alert]);
        delivered();
      });
      socket.on("alert:updated", (alert) => merge([alert]));
      socket.on("child:status", ({ child_id, ...status }) => {
        keepStatus(child_id, status, Date.now());
        keepMonitoring(child_id, status.monitoring_enabled);
      });
      socket.on("monitoring:changed", ({ child_id, enabled }) => {
        keepMonitoring(child_id, enabled);
        sync(child_id).catch(() => setSyncFailed(true));
      });
      socket.on("connect", () => {
        setSocketDown(false);
        setConnects((n) => n + 1);
      });
      // A refused handshake gives no reason (D7-8), so the API tells whether the session ended.
      // The next try goes to the next entry point (D7-6); socket.io-client alone retries only the same origin.
      socket.on("connect_error", () => {
        setSocketDown(true);
        socket.close();
        leaveEntry(origin);
        api.me().catch((err) => err instanceof ApiFailure && err.status === 401 && void onLogout());
        clearTimeout(retry);
        retry = setTimeout(open, SOCKET_RETRY_MS);
      });
    };
    open();
    // Unmounting on logout or session end closes the socket, so no alert reaches a logged-out page.
    return () => {
      clearTimeout(retry);
      socket.disconnect();
    };
  }, []);

  const replace = (child: Child) => setChildren((list) => list?.map((c) => (c.id === child.id ? child : c)) ?? null);

  async function onLogout() {
    setFailed(false);
    try {
      await logout();
    } catch (err) {
      // A 401 already sent the parent to /login through the unauthorized handler.
      if (!(err instanceof ApiFailure && err.status === 401)) setFailed(true);
    }
  }

  async function ack(alertId: string) {
    try {
      merge([await api.ack(alertId)]);
      setFailed(false);
    } catch (err) {
      // 409: the alert was cancelled (monitoring turned off) before the ack reached the server.
      if (err instanceof ApiFailure && err.status === 409) merge([{ ...alerts[alertId]!, status: "CANCELLED" }]);
      else setFailed(true);
    }
  }

  const all = Object.values(alerts);
  const newestFirst = (a: Alert, b: Alert) => b.created_at.localeCompare(a.created_at);

  return (
    <main className="card wide">
      <header className="topbar">
        <div>
          <h1>CLMS</h1>
          <p className="muted">{parent?.email}</p>
        </div>
        <button type="button" className="ghost" onClick={onLogout}>Đăng xuất</button>
      </header>
      {(failed || loadFailed || syncFailed || socketDown) && <p role="alert" className="form-error">{OUTAGE}</p>}
      <AlertBanner
        open={all.filter(isOpen).sort(newestFirst)}
        childName={(id) => children?.find((c) => c.id === id)?.name ?? id}
        onAck={(id) => void ack(id)}
      />
      <h2>Các bé</h2>
      <ul className="children">
        {children?.map((c) => (
          <ChildPanel
            key={c.id}
            child={c}
            monitoring={monitoring[c.id]}
            shown={effectiveStatus(statuses[c.id]?.status, statuses[c.id]?.at ?? 0, now, monitoring[c.id])}
            history={all.filter((a) => a.child_id === c.id).sort(newestFirst)}
            onLinked={replace}
            onMonitoring={keepMonitoring}
            onFail={() => setFailed(true)}
          />
        ))}
      </ul>
      <FieldForm
        id="child-name"
        label="Tên của bé"
        button="Thêm con"
        valid={(v) => v.length > 0 && [...v].length <= 100}
        invalidMessage={NAME_ERROR}
        send={async (v) => {
          await api.addChild(v);
          // Reload instead of appending: after a failed first load the list is unknown.
          try {
            setChildren(await api.children());
            setLoadFailed(false);
          } catch {
            setLoadFailed(true);
          }
        }}
      />
    </main>
  );
}
