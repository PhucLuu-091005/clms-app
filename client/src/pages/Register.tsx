import { Navigate } from "react-router-dom";
import { useAuth } from "../auth";
import { AuthForm } from "./AuthForm";

export function Register() {
  const { parent, register } = useAuth();
  if (parent) return <Navigate to="/dashboard" replace />;
  return (
    <AuthForm
      title="Đăng ký"
      submitLabel="Đăng ký"
      submit={register}
      altText="Đã có tài khoản?"
      altLabel="Đăng nhập"
      altTo="/login"
      newPassword
    />
  );
}
