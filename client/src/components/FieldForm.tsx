import { useState, type FormEvent } from "react";
import { ApiFailure, OUTAGE } from "../api";

interface FieldFormProps {
  id: string;
  label: string;
  button: string;
  buttonLabel?: string;
  valid: (value: string) => boolean;
  invalidMessage: string;
  send: (value: string) => Promise<void>;
  conflictMessage?: string;
}

// Same rules as the server, which stays the authority.
export function FieldForm({ id, label, button, buttonLabel, valid, invalidMessage, send, conflictMessage }: FieldFormProps) {
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [sending, setSending] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const text = value.trim();
    setError("");
    setInvalid(!valid(text));
    if (!valid(text)) return setError(invalidMessage);
    setSending(true);
    try {
      await send(text);
      setValue("");
    } catch (err) {
      const status = err instanceof ApiFailure ? err.status : 0;
      // Never render server text: it is English.
      setInvalid(status === 400 || (status === 409 && !!conflictMessage));
      setError(status === 400 ? invalidMessage : status === 409 && conflictMessage ? conflictMessage : OUTAGE);
    }
    setSending(false);
  }

  return (
    <form onSubmit={onSubmit} noValidate className="inline-form">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        aria-invalid={invalid}
        aria-describedby={error ? `${id}-error` : undefined}
      />
      {error && <p id={`${id}-error`} role="alert" className="form-error">{error}</p>}
      <button type="submit" disabled={sending} aria-label={buttonLabel}>{button}</button>
    </form>
  );
}
