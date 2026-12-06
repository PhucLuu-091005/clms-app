import type { Alert } from "@clms/shared";
import { useEffect, useRef, useState } from "react";
import { ALERT_STATUS, ALERT_TYPE } from "../dashboard";

const BEEP_EVERY_MS = 5000;

// An oscillator needs no audio file to fetch, so the sound still works when the network is the problem.
function beep(ctx: AudioContext) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.frequency.value = 880;
  gain.gain.value = 0.3;
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  osc.stop(ctx.currentTime + 0.4);
}

interface Props {
  open: Alert[];
  childName: (childId: string) => string;
  onAck: (alertId: string) => void;
}

// SAF-2: the banner has no close control; only an ack (here or in another tab) removes an alert.
export function AlertBanner({ open, childName, onAck }: Props) {
  const audio = useRef<AudioContext | null>(null);
  const [soundOn, setSoundOn] = useState(false);
  const ringing = open.length > 0;

  useEffect(() => () => void audio.current?.close(), []);

  useEffect(() => {
    if (!soundOn || !ringing) return;
    const ctx = audio.current!;
    beep(ctx);
    const timer = setInterval(() => beep(ctx), BEEP_EVERY_MS);
    return () => clearInterval(timer);
  }, [soundOn, ringing]);

  // Browsers block audio until a user gesture, so the parent unlocks it once per page.
  function enableSound() {
    audio.current = new AudioContext();
    void audio.current.resume();
    setSoundOn(true);
  }

  return (
    <>
      {!soundOn && (
        <button type="button" className="secondary sound" onClick={enableSound}>
          Bật âm thanh
        </button>
      )}
      {ringing && (
        <section role="alert" className="alert-banner">
          <ul aria-label="Cảnh báo">
            {open.map((a) => (
              <li key={a.id}>
                <span>
                  <strong>{ALERT_TYPE[a.type]}</strong>: {childName(a.child_id)} ({ALERT_STATUS[a.status]})
                </span>
                <button type="button" onClick={() => onAck(a.id)}>Tôi đã biết</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
