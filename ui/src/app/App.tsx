import { lazy } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { isApiError } from "@/api/errors";
import { basePath } from "@/lib/config";
import { AuthProvider } from "./auth";
import { Layout, NotFoundPage } from "./Layout";

const LoginPage = lazy(() => import("@/pages/LoginPage"));
const AgentsPage = lazy(() => import("@/pages/AgentsPage"));
const EditorPage = lazy(() => import("@/pages/editor/EditorPage"));
const ProjectsPage = lazy(() => import("@/pages/ProjectsPage"));
const ProjectDetailPage = lazy(() => import("@/pages/ProjectDetailPage"));
const RunsPage = lazy(() => import("@/pages/RunsPage"));
const RunDetailPage = lazy(() => import("@/pages/RunDetailPage"));
const ApprovalsPage = lazy(() => import("@/pages/ApprovalsPage"));
const ToolsPage = lazy(() => import("@/pages/ToolsPage"));
const ModelsPage = lazy(() => import("@/pages/ModelsPage"));
const AboutPage = lazy(() => import("@/pages/AboutPage"));

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        refetchOnWindowFocus: true,
        retry: (count, error) => !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 2,
      },
    },
  });
}

export function App({ client = createQueryClient() }: { client?: QueryClient }) {
  return (
    <QueryClientProvider client={client}>
      <BrowserRouter basename={basePath() || undefined}>
        <AppRoutes />
      </BrowserRouter>
    </QueryClientProvider>
  );
}

export function AppRoutes() {
  return (
    <AuthProvider>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route element={<Layout />}>
          <Route index element={<Navigate to="/agents" replace />} />
          <Route path="agents" element={<AgentsPage />} />
          <Route path="agents/:id/edit" element={<EditorPage />} />
          <Route path="agents/:id" element={<AgentRedirect />} />
          <Route path="projects" element={<ProjectsPage />} />
          <Route path="projects/:id" element={<ProjectDetailPage />} />
          <Route path="runs" element={<RunsPage />} />
          <Route path="runs/:id" element={<RunDetailPage />} />
          <Route path="approvals" element={<ApprovalsPage />} />
          <Route path="tools" element={<ToolsPage />} />
          <Route path="models" element={<ModelsPage />} />
          <Route path="about" element={<AboutPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </AuthProvider>
  );
}

function AgentRedirect() {
  const id = window.location.pathname.split("/").pop() ?? "";
  return <Navigate to={`/agents/${id}/edit`} replace />;
}
