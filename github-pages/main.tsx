import { createRoot } from "react-dom/client";
import { AppShell } from "../app/AppShell";
import "../app/globals.css";
import "../app/online.css";

const baseUrl = import.meta.env.BASE_URL.endsWith("/")
  ? import.meta.env.BASE_URL
  : `${import.meta.env.BASE_URL}/`;

document.documentElement.style.setProperty(
  "--game-salon-bg-image",
  `url("${baseUrl}game-salon-bg.jpg")`,
);

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");

createRoot(root).render(<AppShell />);
