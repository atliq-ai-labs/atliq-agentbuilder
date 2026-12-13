import { Suspense, useMemo } from "react";
import { Link, Outlet, useLocation, useNavigate } from "react-router";
import { AppShell, Avatar, Button, Mark, Menu, ToastProvider, type MenuEntry, type NavItem } from "@atliq/ui";
import { usePendingApprovals } from "@/api/queries";
import { useAuth, RequireAuth } from "./auth";
import { CommandsProvider, useCommands } from "./commands";
import { PageSkeleton } from "./PageSkeleton";
import { ProductSwitcher } from "./ProductSwitcher";
import { platformActive, platformLink, withBase } from "@/lib/config";

function Shell() {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, logout } = useAuth();
  const { openPalette, openHelp } = useCommands();
  const pending = usePendingApprovals();
  const count = pending.data?.length ?? 0;

  const navItems = useMemo<NavItem[]>(
    () => [
      { id: "agents", label: "Agents", href: "/agents" },
      { id: "projects", label: "Projects", href: "/projects" },
      { id: "runs", label: "Runs", href: "/runs" },
      {
        id: "approvals",
        label: (
          <>
            Approvals
            {count > 0 ? (
              <sup className="cx-navcount" aria-label={`${count} pending`} data-testid="pending-count">
                {count > 99 ? "99+" : count}
              </sup>
            ) : null}
          </>
        ),
        href: "/approvals",
      },
      { id: "tools", label: "Tools", href: "/tools" },
      { id: "models", label: "Models", href: "/models" },
      { id: "about", label: "About", href: "/about" },
    ],
    [count],
  );

  const menu: MenuEntry[] = [
    { type: "heading", label: user ? `${user.user}${user.roles.length ? ` · ${user.roles.join(", ")}` : ""}` : "Account" },
    { id: "shortcuts", label: "Keyboard shortcuts", shortcut: "?", onSelect: openHelp },
    { type: "separator" },
    { id: "signout", label: "Sign out", onSelect: () => void logout().then(() => navigate("/login")) },
  ];

  const fullBleed = /^\/agents\/[^/]+\/edit/.test(location.pathname);
  return (
    <AppShell
      product="AgentBuilder"
      brandHref={platformActive() ? platformLink("/") : withBase("/agents")}
      actions={<ProductSwitcher current="agentbuilder" />}
      navItems={navItems}
      activePath={location.pathname === "/" ? "/agents" : location.pathname}
      renderLink={({ item, className, children }) => (
        <Link to={item.href} className={className} aria-current={className.includes("is-active") ? "page" : undefined}>
          {children}
        </Link>
      )}
      onOpenPalette={openPalette}
      account={
        <Menu
          label="Account"
          align="end"
          items={menu}
          trigger={
            <button type="button" className="cx-account" aria-label={`Account menu for ${user?.user ?? "you"}`}>
              <Avatar name={user?.user ?? "?"} size="sm" />
            </button>
          }
        />
      }
      className={fullBleed ? "cx-shell cx-shell--bleed" : "cx-shell"}
    >
      <Suspense fallback={<PageSkeleton />}>
        <Outlet />
      </Suspense>
    </AppShell>
  );
}

export function Layout() {
  return (
    <ToastProvider>
      <RequireAuth
        fallback={
          <div className="cx-boot" role="status" aria-live="polite">
            <Mark large />
            <span className="au-sr-only">Loading</span>
          </div>
        }
      >
        <CommandsProvider>
          <Shell />
        </CommandsProvider>
      </RequireAuth>
    </ToastProvider>
  );
}

export function NotFoundPage() {
  return (
    <div className="au-container au-page">
      <div className="cx-notfound">
        <span className="au-page-header__eyebrow">404 — Not found</span>
        <h1 className="au-page-header__title">That page does not exist</h1>
        <p className="au-page-header__desc">The link may be old, or the agent or run it points to was removed.</p>
        <Link to="/agents">
          <Button variant="primary" tabIndex={-1}>Back to agents</Button>
        </Link>
      </div>
    </div>
  );
}
