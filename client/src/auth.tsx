import type { Credentials, Parent } from "@clms/shared";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { ApiFailure, api, OUTAGE, setUnauthorizedHandler } from "./api";

// Same pace as the socket retry; 20 calls a minute stay under the account limit of 60.
const ME_RETRY_MS = 3000;

// undefined = still asking the server, null = logged out.
type Session = Parent | null | undefined;
interface Auth {
  parent: Session;
  loadFailed: boolean;
  retry: () => void;
  login: (c: Credentials) => Promise<void>;
  register: (c: Credentials) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<Auth | null>(null);

export function useAuth(): Auth {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth needs AuthProvider");
  return ctx;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [parent, setParent] = useState<Session>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  // loadFailed stays true across retries (its live region is not announced again), so this counter re-arms the timer.
  const [failures, setFailures] = useState(0);
  // A login or register wins over a slower initial me() answer.
  const settled = useRef(false);
  // A late 503 from a second parallel me() would put the outage screen over a dashboard that already loaded.
  const inFlight = useRef(false);

  const load = () => {
    if (inFlight.current) return;
    inFlight.current = true;
    api.me().finally(() => (inFlight.current = false)).then(
      (p) => {
        if (settled.current) return;
        setLoadFailed(false);
        setParent(p);
      },
      (err) => {
        if (settled.current) return;
        if (err instanceof ApiFailure && err.status === 401) {
          setLoadFailed(false);
          setParent(null);
        } else {
          setLoadFailed(true);
          setFailures((n) => n + 1);
        }
      },
    );
  };

  useEffect(() => {
    setUnauthorizedHandler(() => setParent(null));
    load();
  }, []);

  // SAF-2: after a reload during a failover the parent sees no alert until me() answers, so do not wait for a click.
  useEffect(() => {
    if (!loadFailed) return;
    const t = setTimeout(load, ME_RETRY_MS);
    return () => clearTimeout(t);
  }, [loadFailed, failures]);

  const enter = async (call: Promise<Parent>) => {
    const p = await call;
    settled.current = true;
    setLoadFailed(false);
    setParent(p);
  };

  const value: Auth = {
    parent,
    loadFailed,
    retry: load,
    login: (c) => enter(api.login(c)),
    register: (c) => enter(api.register(c)),
    logout: async () => {
      await api.logout();
      setParent(null);
    },
  };
  return <AuthContext value={value}>{children}</AuthContext>;
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const { parent, loadFailed, retry } = useAuth();
  const location = useLocation();
  if (loadFailed)
    return (
      <main className="card">
        <p role="alert" className="form-error">{OUTAGE}</p>
        <button type="button" onClick={retry}>Thử lại</button>
      </main>
    );
  if (parent === undefined) return <p className="status">Đang tải…</p>;
  if (parent === null) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  return children;
}
