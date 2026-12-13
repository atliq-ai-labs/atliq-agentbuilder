import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, useLocation } from "react-router";
import { api } from "@/api/endpoints";
import { setUnauthorizedHandler } from "@/api/client";
import { isApiError } from "@/api/errors";
import { qk } from "@/api/queries";
import { platformLoginHref, platformOwnsSignIn, platformLink, withBase } from "@/lib/config";
import { CSRF_HEADER } from "@/api/client";
import { redirect } from "@/lib/navigate";
import { hasSessionHint, setSessionHint } from "@/lib/storage";
import type { Session } from "@/api/types";

interface AuthState {
  status: "loading" | "authenticated" | "anonymous";
  user: Session | null;
  login: (user: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: qk.me,
    queryFn: async () => {
      // never signed in on this browser: no session to look for, and no failed request to log
      // (behind the platform the session cookie belongs to the platform, so the hint says nothing)
      if (!hasSessionHint() && !platformOwnsSignIn()) return null;
      try {
        const session = await api.me();
        setSessionHint(true);
        return session;
      } catch (error) {
        if (isApiError(error) && error.status === 401) {
          setSessionHint(false);
          return null;
        }
        throw error;
      }
    },
    retry: (count, error) => !(isApiError(error) && error.status === 401) && count < 2,
    staleTime: 60_000,
  });

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setSessionHint(false);
      client.setQueryData(qk.me, null);
    });
    return () => setUnauthorizedHandler(null);
  }, [client]);

  const login = useCallback(
    async (user: string, password: string) => {
      const session = await api.login(user, password);
      client.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
      client.setQueryData(qk.me, session);
    },
    [client],
  );
  const logout = useCallback(async () => {
    try {
      if (platformOwnsSignIn()) {
        // the one sign-in is the platform's: its /logout clears the shared cookie (and answers with a redirect)
        await fetch(platformLink("/logout"), { method: "POST", headers: { ...CSRF_HEADER }, credentials: "same-origin", redirect: "manual" }).catch(() => undefined);
      } else {
        await api.logout();
      }
    } finally {
      client.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
      client.setQueryData(qk.me, null);
    }
  }, [client]);

  const value = useMemo<AuthState>(() => {
    const user = query.data ?? null;
    return { status: query.isPending ? "loading" : user ? "authenticated" : "anonymous", user, login, logout };
  }, [query.data, query.isPending, login, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}

/** Renders its children for a signed-in account; otherwise goes to the login page and comes back afterwards. */
export function RequireAuth({ children, fallback }: { children: ReactNode; fallback: ReactNode }) {
  const { status } = useAuth();
  const location = useLocation();
  if (status === "loading") return <>{fallback}</>;
  if (status === "anonymous" && platformOwnsSignIn()) return <PlatformSignIn />;
  if (status === "anonymous") {
    const next = `${location.pathname}${location.search}`;
    return <Navigate to={next === "/" || next === "/agents" ? "/login" : `/login?next=${encodeURIComponent(next)}`} replace />;
  }
  return <>{children}</>;
}

/** Sends the browser to the platform sign-in and back to this page afterwards. */
export function PlatformSignIn({ next }: { next?: string }) {
  const location = useLocation();
  const target = platformLoginHref(withBase(next ?? `${location.pathname}${location.search}`));
  useEffect(() => {
    redirect(target);
  }, [target]);
  return (
    <p className="au-muted" role="status">
      Taking you to the sign-in. <a href={target}>Continue</a>
    </p>
  );
}
