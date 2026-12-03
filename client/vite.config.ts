import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // Mirrors nginx, which strips the /api prefix.
  server: {
    proxy: {
      "/api": { target: "http://localhost:3000", rewrite: (p) => p.replace(/^\/api/, "") },
      "/socket.io": { target: "http://localhost:3000", ws: true },
    },
  },
});
