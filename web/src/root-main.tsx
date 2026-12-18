import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import RootApp from "./RootApp.tsx";

const root = document.getElementById("root");
if (root === null) {
  throw new Error("Root page element is missing");
}

createRoot(root).render(
  <StrictMode>
    <RootApp />
  </StrictMode>,
);
