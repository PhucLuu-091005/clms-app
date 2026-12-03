import type { Credentials, Parent } from "@clms/shared";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { api, setUnauthorizedHandler } from "./api";

// undefined = still asking the server, null = logged out.
type Session = Parent | null | undefined;
interface Auth {
  parent: Session;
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

  useEffect(() => {
    setUnauthorizedHandler(() => setParent(null));
    api.me().then(setParent, () => setParent(null));
  }, []);

  const value: Auth = {
    parent,
    login: async (c) => setParent(await api.login(c)),
    register: async (c) => setParent(await api.register(c)),
    logout: async () => {
      await api.logout();
      setParent(null);
    },
  };
  return <AuthContext value={value}>{children}</AuthContext>;
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const { parent } = useAuth();
  const location = useLocation();
  if (parent === undefined) return <p className="status">Đang tải…</p>;
  if (parent === null) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return children;
}
