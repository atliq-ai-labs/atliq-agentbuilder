import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderResult } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { AppRoutes } from "@/app/App";
import { api } from "@/api/endpoints";

/** Renders the whole console at a path, signed in against the installed mock API. */
export async function renderApp(path: string, options: { signedIn?: boolean } = {}): Promise<RenderResult> {
  if (options.signedIn !== false) await api.login("admin", "admin").catch(() => undefined);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0, refetchOnWindowFocus: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
