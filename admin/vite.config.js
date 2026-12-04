import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

// Serves /l/:token from list.html locally, as vercel.json does on Vercel.
const sharedListRoute = {
  name: "shared-list-route",
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (/^\/l\/[^/]+\/?(\?.*)?$/.test(req.url)) req.url = "/list.html";
      next();
    });
  },
};

// Two pages: the admin panel (index.html) and the public shared list page
// (list.html, served at /l/:token by vercel.json).
export default defineConfig({
  plugins: [sharedListRoute],
  build: {
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        list: fileURLToPath(new URL("./list.html", import.meta.url)),
      },
    },
  },
});
