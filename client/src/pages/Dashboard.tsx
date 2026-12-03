import { useAuth } from "../auth";

export function Dashboard() {
  const { parent, logout } = useAuth();
  return (
    <main className="card">
      <h1>CLMS</h1>
      <p>{parent?.email}</p>
      <button type="button" onClick={logout}>Đăng xuất</button>
    </main>
  );
}
