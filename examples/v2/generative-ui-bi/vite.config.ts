import "dotenv/config";
import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [tailwindcss(), reactRouter()],
  server: {
    port: process.env.PORT ? parseInt(process.env.PORT) : 3014,
  },
  resolve: {
    dedupe: ["react", "react-dom"],
  },
});
