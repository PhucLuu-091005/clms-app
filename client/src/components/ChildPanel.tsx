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
      <div className="child-body">
        <section className="panel status-panel" aria-labelledby={`status-${child.id}`}>
          <h3 id={`status-${child.id}`}>Trạng thái</h3>
          <p className="status-line">
            <strong className={`badge ${shown.decision.toLowerCase()}`}>{BADGE[shown.decision]}</strong>
          </p>
          <p className="hint">
            {shown.age !== null ? <>cập nhật {shown.age} giây trước</> : "chưa có quyết định"}
            {shown.stale && shown.fix && <> · <span className="stale-note">Vị trí cũ</span></>}
          </p>
          {shown.reason === "GPS_UNAVAILABLE" && <p role="alert" className="form-error">Giám sát tạm gián đoạn</p>}
          {monitoring !== undefined && (
            <div className="monitoring">
              <span>
                Giám sát: <strong className={monitoring ? "on" : "off"}>{monitoring ? "ĐANG BẬT" : "ĐANG TẮT"}</strong>
              </span>
              <button
                type="button"
                className={monitoring ? "secondary small" : "small"}
                aria-label={`${monitoring ? "Tắt" : "Bật"} giám sát cho ${child.name}`}
                onClick={() => void setMonitoring(!monitoring)}
              >
                {monitoring ? "Tắt giám sát" : "Bật giám sát"}
              </button>
            </div>
          )}
        </section>
        <div className="child-main">
          <AreaEditor
            childId={child.id}
            name={child.name}
            monitoring={monitoring}
            fix={shown.fix}
            stale={shown.stale}
            onEnable={() => void setMonitoring(true)}
          />
        </div>
        <div className="child-side">
          <section className="panel">
            <h3>Lịch sử cảnh báo</h3>
            {history.length === 0 ? (
              <p className="hint">Chưa có cảnh báo</p>
            ) : (
              <ul aria-label={`Lịch sử cảnh báo của ${child.name}`} className="history" tabIndex={0}>
                {history.map((a) => (
                  <li key={a.id} className={a.status === "CANCELLED" ? "dimmed" : undefined}>
                    <span className="history-title">
                      <strong>{ALERT_TYPE[a.type]}</strong> <span className="tag">{ALERT_STATUS[a.status]}</span>
                    </span>
                    <span className="times">
                      Tạo {formatTime(a.created_at)} · Nhận {formatTime(a.delivered_at)} · Xác nhận {formatTime(a.acked_at)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="panel">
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
          </section>
        </div>
      </div>
    </li>
  );
}
