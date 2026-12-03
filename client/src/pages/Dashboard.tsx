import { useState } from "react";
import { ApiFailure, OUTAGE } from "../api";
import { useAuth } from "../auth";

export function Dashboard() {
  const { parent, logout } = useAuth();
  const [failed, setFailed] = useState(false);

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
      {failed && <p role="alert" className="form-error">{OUTAGE}</p>}
      <button type="button" onClick={onLogout}>Đăng xuất</button>
    </main>
  );
}
