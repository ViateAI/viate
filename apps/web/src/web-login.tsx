import { useEffect, useState, type ReactNode } from "react";
import { isApiError, loadSession, login, logout, setCsrf, type WebIdentity } from "./api";
import { LocaleSwitch } from "./locale-switch";
import { m } from "./paraglide/messages.js";

export function isAdminPath(path: string): boolean {
  return path === "/admin" || path.startsWith("/admin/");
}

export function loginPath(next: string): string {
  return `/login?next=${encodeURIComponent(next)}`;
}

function requestedPage(): string {
  const next = new URLSearchParams(location.search).get("next");
  if (!next?.startsWith("/")) return "/portal";
  try {
    const url = new URL(next, location.origin);
    if (url.origin === location.origin && (
      isAdminPath(url.pathname) || url.pathname === "/portal" || url.pathname.startsWith("/portal/")
    )) return url.pathname + url.search;
  } catch {
    // Ignore malformed return targets.
  }
  return "/portal";
}

export function useWebSession() {
  const [identity, setIdentity] = useState<WebIdentity | null>();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    loadSession().then((result) => {
      if (!active) return;
      if (result) {
        const { csrf, ...identity } = result;
        setCsrf(csrf);
        setIdentity(identity);
      } else {
        setCsrf(null);
        setIdentity(null);
      }
    }).catch((failure) => {
      if (active) setError(isApiError(failure) ? failure.message : m.error_load_session());
    });
    return () => { active = false; };
  }, []);
  return { identity, setIdentity, error };
}

export function useWebLogout(next: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function signOut() {
    setBusy(true);
    setError(null);
    try {
      await logout();
      location.replace(loginPath(next));
    } catch (failure) {
      setError(isApiError(failure) ? failure.message : m.web_logout_error());
      setBusy(false);
    }
  }
  return { signOut, busy, error };
}

export function WebRedirect({ to }: { to: string }) {
  useEffect(() => { location.replace(to); }, [to]);
  return <WebLoading />;
}

export function WebLoading() {
  return <div className="login-screen"><p className="meta" role="status">{m.web_loading()}</p></div>;
}

export function WebSessionError({ error }: { error: string }) {
  return (
    <LoginFrame>
      <h1>{m.web_session_error_title()}</h1>
      <p className="banner error" role="alert">{error}</p>
      <button className="primary" type="button" onClick={() => location.reload()}>{m.action_retry()}</button>
    </LoginFrame>
  );
}

export function WebLoginPage() {
  const next = requestedPage();
  const adminRequested = isAdminPath(next.split("?")[0] ?? "");
  const { identity, setIdentity, error } = useWebSession();
  const exit = useWebLogout(next);

  if (error) return <WebSessionError error={error} />;
  if (identity === undefined) return <WebLoading />;
  if (identity) {
    if (!adminRequested || identity.canAdmin) return <WebRedirect to={next} />;
    return (
      <LoginFrame>
        <h1>{m.web_admin_denied_title()}</h1>
        <p className="meta">{m.web_admin_denied_body({ email: identity.user.email })}</p>
        <a className="login-continue" href="/portal">{m.web_continue_portal()}</a>
        <button className="login-switch-account" type="button" disabled={exit.busy} onClick={exit.signOut}>{m.web_switch_account()}</button>
        {exit.error ? <p className="banner error" role="alert">{exit.error}</p> : null}
      </LoginFrame>
    );
  }

  return <LoginForm onSignedIn={setIdentity} />;
}

function LoginFrame({ children }: { children: ReactNode }) {
  return (
    <div className="login-screen">
      <main className="login web-login">
        <div className="login-locale"><LocaleSwitch /></div>
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">V</span>
          <div className="brand-name">Viate</div>
        </div>
        {children}
      </main>
    </div>
  );
}

function LoginForm({ onSignedIn }: { onSignedIn: (identity: WebIdentity) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <LoginFrame>
      <h1>{m.web_sign_in_title()}</h1>
      <p className="meta">{m.web_sign_in_body()}</p>
      {new URLSearchParams(location.search).get("passwordChanged") === "1" ? (
        <p className="banner ok" role="status">{m.portal_changed()}</p>
      ) : null}
      <form className="form" onSubmit={async (event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        setBusy(true);
        setError(null);
        try {
          onSignedIn(await login(String(fields.get("email")), String(fields.get("password"))));
        } catch (failure) {
          const error = isApiError(failure) ? failure : null;
          setError(
            error?.status === 401 ? m.web_bad_credentials()
              : error?.status === 403 && error.message === "user disabled" ? m.web_account_disabled()
                : error?.status === 429 ? m.web_login_limited()
                  : m.error_login(),
          );
        } finally {
          setBusy(false);
        }
      }}>
        <label>
          {m.label_email()}
          {/* Use the server's email rules; native email validation rejects some existing identities. */}
          <input type="text" inputMode="email" name="email" autoComplete="username" autoCapitalize="none" spellCheck={false} required />
        </label>
        <label>
          {m.label_password()}
          <input type="password" name="password" autoComplete="current-password" maxLength={200} required />
        </label>
        {error ? <p className="banner error" role="alert">{error}</p> : null}
        <button className="primary" type="submit" disabled={busy}>
          {busy ? m.busy_signing_in() : m.action_sign_in()}
        </button>
      </form>
    </LoginFrame>
  );
}
