import type { Credentials, Parent } from "@clms/shared";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { ApiFailure, api, OUTAGE, setUnauthorizedHandler } from "./api";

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
  // A login or register wins over a slower initial me() answer.
  const settled = useRef(false);

  const load = () => {
    setLoadFailed(false);
    api.me().then(
      (p) => settled.current || setParent(p),
      (err) => {
        if (settled.current) return;
        if (err instanceof ApiFailure && err.status === 401) setParent(null);
        else setLoadFailed(true);
      },
    );
  };

  useEffect(() => {
    setUnauthorizedHandler(() => setParent(null));
    load();
  }, []);

  const enter = async (call: Promise<Parent>) => {
    const p = await call;
    settled.current = true;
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
