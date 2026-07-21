"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

export type AuthMode = "login" | "register";

export interface AuthCredentials {
  mode: AuthMode;
  email: string;
  password: string;
  displayName?: string;
}

export interface AuthModalProps {
  open: boolean;
  mode: AuthMode;
  busy?: boolean;
  error?: string | null;
  onModeChange: (mode: AuthMode) => void;
  onSubmit?: (credentials: AuthCredentials) => void;
  onGuest?: () => void;
  onClose: () => void;
}

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export function AuthModal({
  open,
  mode,
  busy = false,
  error,
  onModeChange,
  onSubmit,
  onGuest,
  onClose,
}: AuthModalProps) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");

  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const firstFocusable = dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE);
    firstFocusable?.focus();
    return () => previousFocus?.focus();
  }, [open]);

  if (!open) return null;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !busy) {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;

    const focusable = Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [],
    ).filter((element) => !element.hasAttribute("disabled"));
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!onSubmit || busy) return;
    onSubmit({
      mode,
      email: email.trim(),
      password,
      ...(mode === "register" && displayName.trim()
        ? { displayName: displayName.trim() }
        : {}),
    });
  };

  return (
    <div className="online-modal-layer" role="presentation">
      <button
        className="online-modal-backdrop"
        type="button"
        aria-label="关闭登录窗口"
        disabled={busy}
        onClick={onClose}
      />
      <div
        ref={dialogRef}
        className="online-auth-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        aria-busy={busy}
        onKeyDown={handleKeyDown}
      >
        <div className="online-auth-seal" aria-hidden="true">
          弈
        </div>
        <button
          className="online-modal-close"
          type="button"
          aria-label="关闭"
          disabled={busy}
          onClick={onClose}
        >
          ×
        </button>

        <p className="online-kicker">YIJING CLUB</p>
        <h2 id={titleId}>{mode === "login" ? "重返弈境" : "落座弈境"}</h2>
        <p id={descriptionId} className="online-auth-intro">
          {mode === "login"
            ? "同步你的等级、战绩与好友，继续未完的棋局。"
            : "创建你的棋手身份，在每一次落子中积累段位。"}
        </p>

        <div className="online-auth-tabs" role="tablist" aria-label="登录方式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "login"}
            className={mode === "login" ? "is-active" : undefined}
            onClick={() => onModeChange("login")}
          >
            登录
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "register"}
            className={mode === "register" ? "is-active" : undefined}
            onClick={() => onModeChange("register")}
          >
            注册
          </button>
        </div>

        <form className="online-auth-form" onSubmit={handleSubmit}>
          {mode === "register" ? (
            <label>
              <span>棋手名</span>
              <input
                name="displayName"
                type="text"
                autoComplete="nickname"
                maxLength={24}
                value={displayName}
                placeholder="如：听松"
                required
                disabled={busy}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </label>
          ) : null}
          <label>
            <span>邮箱</span>
            <input
              name="email"
              type="email"
              inputMode="email"
              autoComplete="email"
              value={email}
              placeholder="name@example.com"
              required
              disabled={busy}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          <label>
            <span>密码</span>
            <input
              name="password"
              type="password"
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              minLength={8}
              value={password}
              placeholder="至少 8 位"
              required
              disabled={busy}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>

          {error ? (
            <p className="online-auth-error" role="alert">
              {error}
            </p>
          ) : null}

          <button className="online-button online-button-primary online-auth-submit" type="submit" disabled={busy}>
            {busy ? "正在进入…" : mode === "login" ? "进入弈境" : "创建棋手身份"}
          </button>
        </form>

        <div className="online-auth-divider" aria-hidden="true">
          <span>或</span>
        </div>
        <button
          className="online-button online-button-quiet online-auth-guest"
          type="button"
          disabled={busy}
          onClick={onGuest}
        >
          以游客身份体验
        </button>
        <p className="online-auth-note">游客战绩仅保存在当前设备</p>
      </div>
    </div>
  );
}

