import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "warmer",
    compatibilityDate: "2026-12-20",
    observability: {
      logs: {
        enabled: true,
      },
      traces: {
        enabled: true,
      },
    },
  },
});
