import type { Alert, AlertStatus, AlertType, Child, ClientToServerEvents, ServerToClientEvents } from "@clms/shared";
import { useEffect, useState, type FormEvent } from "react";
import { io, type Socket } from "socket.io-client";
import { ApiFailure, OUTAGE, api } from "../api";
import { useAuth } from "../auth";

const NAME_ERROR = "Nhập tên của bé, tối đa 100 ký tự";
const DEVICE_ERROR = "Mã thiết bị gồm 1 đến 64 ký tự: chữ, số, dấu chấm, gạch dưới hoặc gạch ngang";
const DEVICE_TAKEN = "Thiết bị này đã được gắn cho bé khác";
const SOCKET_RETRY_MS = 3000;
const ALERT_TYPE: Record<AlertType, string> = {
  OUT_OF_AREA: "Ra khỏi vùng an toàn",
  SIGNAL_LOST: "Mất tín hiệu",
  MONITORING_FAULT: "Lỗi hệ thống giám sát",
};
const ALERT_STATUS: Record<AlertStatus, string> = {
  PENDING: "Mới",
  DELIVERED: "Đã nhận",
  ACKED: "Đã xác nhận",
  CANCELLED: "Đã huỷ",
};

interface FieldFormProps {
  id: string;
  label: string;
  button: string;
  buttonLabel?: string;
  valid: (value: string) => boolean;
  invalidMessage: string;
  send: (value: string) => Promise<void>;
  conflictMessage?: string;
}

// Same rules as the server, which stays the authority.
function FieldForm({ id, label, button, buttonLabel, valid, invalidMessage, send, conflictMessage }: FieldFormProps) {
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [sending, setSending] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const text = value.trim();
    setError("");
    setInvalid(!valid(text));
    if (!valid(text)) return setError(invalidMessage);
    setSending(true);
    try {
      await send(text);
      setValue("");
    } catch (err) {
      const status = err instanceof ApiFailure ? err.status : 0;
      // Never render server text: it is English.
      setInvalid(status === 400 || (status === 409 && !!conflictMessage));
      setError(status === 400 ? invalidMessage : status === 409 && conflictMessage ? conflictMessage : OUTAGE);
    }
    setSending(false);
  }

  return (
    <form onSubmit={onSubmit} noValidate>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        aria-invalid={invalid}
        aria-describedby={error ? `${id}-error` : undefined}
      />
      {error && <p id={`${id}-error`} role="alert" className="form-error">{error}</p>}
      <button type="submit" disabled={sending} aria-label={buttonLabel}>{button}</button>
    </form>
  );
}

export function Dashboard() {
  const { parent, logout } = useAuth();
  const [failed, setFailed] = useState(false);
  const [children, setChildren] = useState<Child[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // Keyed by id: the notifier resends until a delivered() lands, so one alert can arrive more than once.
  const [alerts, setAlerts] = useState<Record<string, Alert>>({});
  const [socketDown, setSocketDown] = useState(false);

  useEffect(() => {
    api.children().then(setChildren, () => setLoadFailed(true));
  }, []);

  useEffect(() => {
    const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io();
    const keep = (alert: Alert) => setAlerts((all) => ({ ...all, [alert.id]: alert }));
    socket.on("alert:new", (alert, delivered) => {
      keep(alert);
      delivered();
    });
    socket.on("alert:updated", keep);
    let retry: ReturnType<typeof setTimeout> | undefined;
    socket.on("connect", () => setSocketDown(false));
    // socket.io-client does not retry a handshake the server refused, so a short DB outage would end the push for good.
    socket.on("connect_error", (err) => {
      if (err.message === "UNAUTHORIZED") return void onLogout();
      setSocketDown(true);
      clearTimeout(retry);
      retry = setTimeout(() => socket.connect(), SOCKET_RETRY_MS);
    });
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

  return (
    <main className="card">
      <h1>CLMS</h1>
      <p>{parent?.email}</p>
      {(failed || loadFailed || socketDown) && <p role="alert" className="form-error">{OUTAGE}</p>}
      {Object.keys(alerts).length > 0 && (
        <ul aria-label="Cảnh báo">
          {Object.values(alerts).map((a) => (
            <li key={a.id}>
              <strong>{ALERT_TYPE[a.type]}</strong>: {children?.find((c) => c.id === a.child_id)?.name ?? a.child_id} (
              {ALERT_STATUS[a.status]})
            </li>
          ))}
        </ul>
      )}
      <h2>Các bé</h2>
      <ul>
        {children?.map((c) => (
          <li key={c.id}>
            <strong>{c.name}</strong>: {c.device_external_id ?? "Chưa gắn thiết bị"}
            <FieldForm
              id={`device-${c.id}`}
              label={`Mã thiết bị của ${c.name}`}
              button="Gắn thiết bị"
              buttonLabel={`Gắn thiết bị cho ${c.name}`}
              valid={(v) => /^[A-Za-z0-9._-]{1,64}$/.test(v)}
              invalidMessage={DEVICE_ERROR}
              conflictMessage={DEVICE_TAKEN}
              send={async (v) => replace(await api.linkDevice(c.id, v))}
            />
          </li>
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
      <button type="button" onClick={onLogout}>Đăng xuất</button>
    </main>
  );
}
