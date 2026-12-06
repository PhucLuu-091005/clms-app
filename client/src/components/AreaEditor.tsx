import type { Area, Point } from "@clms/shared";
import { useEffect, useState, type FormEvent } from "react";
import { ApiFailure, OUTAGE, api } from "../api";
import { addPoint, areaError, buildArea, type Draft } from "../dashboard";
import { AreaMap } from "./AreaMap";

interface Props {
  childId: string;
  name: string;
  monitoring: boolean | undefined;
  fix: Point | null;
  stale: boolean;
  onEnable: () => void;
}

export function AreaEditor({ childId, name, monitoring, fix, stale, onEnable }: Props) {
  const [area, setArea] = useState<Area | null>(null);
  const [draft, setDraft] = useState<Draft>({ kind: "circle", points: [] });
  const [radius, setRadius] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<Area | null>(null);
  const [saved, setSaved] = useState(false);
  const [sending, setSending] = useState(false);

  // The prompt answers one save made while off; once monitoring is on, a later turn-off must not bring it back.
  useEffect(() => {
    if (monitoring) setSaved(false);
  }, [monitoring]);

  useEffect(() => {
    api.area(childId).then(
      (c) => setArea(c.area),
      () => setError(OUTAGE),
    );
  }, [childId]);

  async function send(a: Area) {
    setConfirm(null);
    setSending(true);
    try {
      setArea((await api.saveArea(childId, a)).area);
      setDraft({ kind: a.kind, points: [] });
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiFailure && err.status === 400 ? areaError(err.body?.details) : OUTAGE);
    }
    setSending(false);
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setSaved(false);
    const built = buildArea(draft, radius);
    if (typeof built === "string") return setError(built);
    // CM-54: a radius of 300 m or more is likely a typo, so the parent confirms it first (D6-10).
    if (built.kind === "circle" && built.radius_m >= 300) return setConfirm(built);
    void send(built);
  }

  const id = `area-${childId}`;
  return (
    <form onSubmit={onSubmit} noValidate aria-label={`Vùng an toàn của ${name}`}>
      <h3>Vùng an toàn</h3>
      <AreaMap
        label={`Bản đồ của ${name}`}
        childName={name}
        area={area}
        draft={draft}
        radius={Number(radius)}
        fix={fix}
        stale={stale}
        onPick={(p) => setDraft((d) => addPoint(d, p))}
      />
      <div className="area-fields">
        <div>
          <label htmlFor={`${id}-kind`}>Hình dạng vùng</label>
          <select
            id={`${id}-kind`}
            value={draft.kind}
            onChange={(e) => setDraft({ kind: e.target.value as Draft["kind"], points: [] })}
          >
            <option value="circle">Hình tròn</option>
            <option value="quad">Tứ giác</option>
          </select>
        </div>
        {draft.kind === "circle" && (
          <div>
            <label htmlFor={`${id}-radius`}>Bán kính (m)</label>
            <input id={`${id}-radius`} inputMode="decimal" value={radius} onChange={(e) => setRadius(e.target.value)} />
          </div>
        )}
      </div>
      <p className="hint">
        {draft.kind === "circle"
          ? draft.points.length ? "Đã chọn tâm" : "Bấm lên bản đồ để chọn tâm"
          : `Đã chọn ${draft.points.length}/4 góc`}
      </p>
      <div className="actions">
        <button type="button" className="secondary" onClick={() => setDraft((d) => ({ ...d, points: [] }))}>
          Xoá điểm
        </button>
        <button type="submit" disabled={sending}>Lưu vùng</button>
      </div>
      {error && <p role="alert" className="form-error">{error}</p>}
      {confirm?.kind === "circle" && (
        <div
          role="alertdialog"
          aria-labelledby={`${id}-confirm`}
          className="dialog"
          onKeyDown={(e) => e.key === "Escape" && setConfirm(null)}
        >
          <p id={`${id}-confirm`}>Bán kính {confirm.radius_m} m, lớn hơn 300 m. Vẫn lưu?</p>
          <div className="actions">
            <button type="button" className="secondary" autoFocus onClick={() => setConfirm(null)}>Huỷ</button>
            <button type="button" onClick={() => void send(confirm)}>Lưu</button>
          </div>
        </div>
      )}
      {saved && monitoring === false && (
        <div role="status" className="dialog">
          <p>Giám sát đang tắt. Bật giám sát?</p>
          <div className="actions">
            <button type="button" onClick={onEnable}>Bật giám sát</button>
          </div>
        </div>
      )}
    </form>
  );
}
