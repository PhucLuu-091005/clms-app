import type { Alert, Child } from "@clms/shared";
import { api } from "../api";
import { ALERT_STATUS, ALERT_TYPE, BADGE, formatTime, type Shown } from "../dashboard";
import { AreaEditor } from "./AreaEditor";
import { FieldForm } from "./FieldForm";

const DEVICE_ERROR = "Mã thiết bị gồm 1 đến 64 ký tự: chữ, số, dấu chấm, gạch dưới hoặc gạch ngang";
const DEVICE_TAKEN = "Thiết bị này đã được gắn cho bé khác";

interface Props {
  child: Child;
  monitoring: boolean | undefined;
  shown: Shown;
  history: Alert[];
  onLinked: (child: Child) => void;
  onMonitoring: (childId: string, enabled: boolean) => void;
  onFail: () => void;
}

export function ChildPanel({ child, monitoring, shown, history, onLinked, onMonitoring, onFail }: Props) {
  async function setMonitoring(enabled: boolean) {
    try {
      onMonitoring(child.id, (await api.setMonitoring(child.id, enabled)).enabled);
    } catch {
      onFail();
    }
  }

  return (
    <li className="child">
      <div className="child-head">
        <strong className="child-name">{child.name}</strong>
        <span className="device">{child.device_external_id ?? "Chưa gắn thiết bị"}</span>
      </div>
      <FieldForm
        id={`device-${child.id}`}
        label={`Mã thiết bị của ${child.name}`}
        button="Gắn thiết bị"
        buttonLabel={`Gắn thiết bị cho ${child.name}`}
        valid={(v) => /^[A-Za-z0-9._-]{1,64}$/.test(v)}
        invalidMessage={DEVICE_ERROR}
        conflictMessage={DEVICE_TAKEN}
        send={async (v) => onLinked(await api.linkDevice(child.id, v))}
      />
      <div className="status-row">
        <p>
          Trạng thái: <strong className={`badge ${shown.decision.toLowerCase()}`}>{BADGE[shown.decision]}</strong>
          {shown.age !== null && <span className="muted"> · cập nhật {shown.age} giây trước</span>}
          {shown.stale && shown.fix && <> · <span className="stale-note">Vị trí cũ</span></>}
        </p>
        {monitoring !== undefined && (
          <p className="monitoring">
            Giám sát: <strong className={monitoring ? "on" : "off"}>{monitoring ? "ĐANG BẬT" : "ĐANG TẮT"}</strong>
            <button
              type="button"
              className="secondary inline"
              aria-label={`${monitoring ? "Tắt" : "Bật"} giám sát cho ${child.name}`}
              onClick={() => void setMonitoring(!monitoring)}
            >
              {monitoring ? "Tắt giám sát" : "Bật giám sát"}
            </button>
          </p>
        )}
      </div>
      {shown.reason === "GPS_UNAVAILABLE" && <p role="alert" className="form-error">Giám sát tạm gián đoạn</p>}
      <AreaEditor
        childId={child.id}
        name={child.name}
        monitoring={monitoring}
        fix={shown.fix}
        stale={shown.stale}
        onEnable={() => void setMonitoring(true)}
      />
      <h3>Lịch sử cảnh báo</h3>
      {history.length === 0 ? (
        <p className="hint">Chưa có cảnh báo</p>
      ) : (
        <ul aria-label={`Lịch sử cảnh báo của ${child.name}`} className="history">
          {history.map((a) => (
            <li key={a.id} className={a.status === "CANCELLED" ? "dimmed" : undefined}>
              <strong>{ALERT_TYPE[a.type]}</strong> <span className="tag">{ALERT_STATUS[a.status]}</span>
              <span className="times">
                Tạo {formatTime(a.created_at)} · Nhận {formatTime(a.delivered_at)} · Xác nhận {formatTime(a.acked_at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
