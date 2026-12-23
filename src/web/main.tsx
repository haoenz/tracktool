import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import {
  createBrowserRouter,
  Navigate,
  RouterProvider,
} from "react-router-dom";
import { StartupScreen } from "./components/startup-screen.js";
import { Toaster } from "./components/ui/sonner.js";
import "./style.css";
import { initializeTheme, ThemeProvider } from "./app/theme.js";
import { configureOverviewDetailCache } from "./overview/overview-detail-cache.js";
import { mapBootstrapQuery } from "./map/bootstrap.js";
const client = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: false,
      // Returning to the tab should preserve the current detail/editor view.
      refetchOnWindowFocus: false,
    },
  },
});
configureOverviewDetailCache(client);
const MapPage = lazy(() => {
  void client.prefetchQuery(mapBootstrapQuery);
  return import("./map/map-page.js");
});
initializeTheme();
const router = createBrowserRouter([
  {
    path: "/map",
    element: (
      <Suspense fallback={<StartupScreen />}>
        <MapPage />
      </Suspense>
    ),
  },
  { path: "/", element: <Navigate to="/map" replace /> },
]);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider>
      <Toaster
        position="top-right"
        visibleToasts={1}
        containerAriaLabel="通知"
      />
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ThemeProvider>
  </StrictMode>,
);
