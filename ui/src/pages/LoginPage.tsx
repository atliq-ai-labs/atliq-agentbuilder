import { useEffect, useRef, useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router";
import { Button, FormField, Halftone, Input, Mark, ThemeToggle } from "@atliq/ui";
import { isApiError } from "@/api/errors";
import { PlatformSignIn, useAuth } from "@/app/auth";
import { platformOwnsSignIn } from "@/lib/config";
import { useDocumentTitle } from "@/components/common";

function safeNext(raw: string | null): string {
  return raw && raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/login") ? raw : "/agents";
}

export default function LoginPage() {
  useDocumentTitle("Sign in");
  const { status, login } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const userRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    userRef.current?.focus();
  }, []);

  if (status === "authenticated") return <Navigate to={safeNext(params.get("next"))} replace />;
  if (platformOwnsSignIn()) return <PlatformSignIn next={safeNext(params.get("next"))} />;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!user.trim() || !password) {
      setError(!user.trim() ? "Enter your user name." : "Enter your password.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await login(user.trim(), password);
      navigate(safeNext(params.get("next")), { replace: true });
    } catch (e) {
      setError(isApiError(e) ? (e.status === 401 ? "Wrong user name or password." : e.isNetwork ? "The server is not reachable. Try again in a moment." : e.message) : "Sign in failed. Try again.");
      setBusy(false);
    }
  }

  return (
    <div className="cx-login au-root">
      <div className="cx-login__art" aria-hidden="true">
        <Halftone variant="field" cell={8} seed={7} speed={0.5} density={0.55} />
      </div>
      <div className="cx-login__theme">
        <ThemeToggle />
      </div>
      <main className="cx-login__panel" aria-labelledby="login-title">
        <div className="cx-login__brand">
          <Mark />
          <span className="cx-login__wordmark">Atliq AI</span>
          <span className="cx-login__product">AgentBuilder</span>
        </div>
        <span className="au-page-header__eyebrow">Console</span>
        <h1 id="login-title" className="cx-login__title">Sign in</h1>
        <p className="cx-login__lede">Define, run and supervise agents.</p>
        <form onSubmit={submit} noValidate className="cx-form">
          <FormField label="User">
            <Input ref={userRef} value={user} onChange={(e) => setUser(e.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} invalid={!!error && !user.trim()} />
          </FormField>
          <FormField label="Password" error={error ?? undefined}>
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" invalid={!!error} />
          </FormField>
          <Button type="submit" variant="primary" block loading={busy}>
            Sign in
          </Button>
        </form>
      </main>
    </div>
  );
}
