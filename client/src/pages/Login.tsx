import { Navigate, useLocation } from "react-router-dom";
import { useAuth } from "../auth";
import { AuthForm } from "./AuthForm";

export function Login() {
  const { parent, login } = useAuth();
  const from = (useLocation().state as { from?: string } | null)?.from ?? "/dashboard";
  if (parent) return <Navigate to={from} replace />;
  return (
    <AuthForm
      title="Đăng nhập"
      submitLabel="Đăng nhập"
      submit={login}
      altText="Chưa có tài khoản?"
      altLabel="Đăng ký"
      altTo="/register"
    />
  );
}
