import type { Credentials } from "@clms/shared";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiFailure, messageFor } from "../api";

type Errors = Partial<Record<keyof Credentials, string>>;

const EMAIL_ERROR = "Nhập một địa chỉ email hợp lệ";
const PASSWORD_ERROR = "Mật khẩu dài từ 8 đến 72 ký tự và không quá 72 byte";

// Same rules as the server, which stays the authority.
function validate({ email, password }: Credentials): Errors {
  const errors: Errors = {};
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) errors.email = EMAIL_ERROR;
  const length = [...password].length;
  if (length < 8 || length > 72 || new TextEncoder().encode(password).length > 72) errors.password = PASSWORD_ERROR;
  return errors;
}

interface Props {
  title: string;
  submitLabel: string;
  submit: (c: Credentials) => Promise<void>;
  altText: string;
  altLabel: string;
  altTo: string;
  newPassword?: boolean;
}

export function AuthForm({ title, submitLabel, submit, altText, altLabel, altTo, newPassword }: Props) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState("");
  const [sending, setSending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const found = validate({ email, password });
    setErrors(found);
    setFormError("");
    if (Object.keys(found).length) return;
    setSending(true);
    try {
      await submit({ email, password });
    } catch (err) {
      setSending(false);
      if (err instanceof ApiFailure && err.status === 400) {
        // Never render server text: it is English.
        setErrors(err.body?.message.startsWith("email") ? { email: EMAIL_ERROR } : { password: PASSWORD_ERROR });
        return;
      }
      setFormError(messageFor(err));
      setPassword("");
      // The submit button lost focus when it was disabled.
      (err instanceof ApiFailure && err.status === 409 ? emailInput : passwordInput).current?.focus();
    }
  }

  return (
    <main className="card">
      <h1>{title}</h1>
      <form ref={form} onSubmit={onSubmit} noValidate>
        <label htmlFor="email">Email</label>
        <input
          id="email"
          ref={emailInput}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-invalid={!!errors.email}
          aria-describedby={errors.email ? "email-error" : undefined}
        />
        {errors.email && <p id="email-error" className="field-error">{errors.email}</p>}
        <label htmlFor="password">Mật khẩu</label>
        <input
          id="password"
          ref={passwordInput}
          type="password"
          autoComplete={newPassword ? "new-password" : "current-password"}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-invalid={!!errors.password}
          aria-describedby={errors.password ? "password-error" : undefined}
        />
        {errors.password && <p id="password-error" className="field-error">{errors.password}</p>}
        {formError && <p role="alert" className="form-error">{formError}</p>}
        <button type="submit" disabled={sending}>{submitLabel}</button>
      </form>
      <p>
        {altText} <Link to={altTo}>{altLabel}</Link>
      </p>
    </main>
  );
}
