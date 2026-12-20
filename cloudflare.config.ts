import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "warmer",
    compatibilityDate: "2026-12-20",
    domains: ["warmer.ryanfung.dev"],
    workersDev: true,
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
