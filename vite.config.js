import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // host: true permite abrir la app desde el celular en la misma red.
    // Recuerda que getUserMedia exige HTTPS (o localhost) para usar la cámara.
    host: true,
    port: 5173,
  },
});
