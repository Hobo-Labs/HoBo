import { ConvexProviderWithAuthKit } from "@convex-dev/workos";
import { AuthKitProvider, useAuth } from "@workos-inc/authkit-react";
import { ConvexReactClient } from "convex/react";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.tsx";
import "./index.css";

// SAFETY: assertion to `import.meta.env.VITE_CONVEX_URL as string` is required at this boundary.
const convex = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL as string);

const workosClientId = import.meta.env.VITE_WORKOS_CLIENT_ID;
if (!workosClientId) {
  throw new Error("VITE_WORKOS_CLIENT_ID is not set");
}
const workosRedirectUri = import.meta.env.VITE_WORKOS_REDIRECT_URI;
if (!workosRedirectUri) {
  throw new Error("VITE_WORKOS_REDIRECT_URI is not set");
}

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root element #root not found");
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <AuthKitProvider
      clientId={workosClientId}
      redirectUri={workosRedirectUri}
      onRedirectCallback={() => window.history.replaceState({}, "", "/")}
    >
      <ConvexProviderWithAuthKit client={convex} useAuth={useAuth}>
        <App />
      </ConvexProviderWithAuthKit>
    </AuthKitProvider>
  </React.StrictMode>,
);
