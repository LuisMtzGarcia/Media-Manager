import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./browser",
  outputDir: ".runtime/browser",
  workers: 1,
  timeout: 90000,
  use: {
    baseURL: "http://127.0.0.1:4173",
    channel: "msedge",
    headless: true,
    launchOptions: { args: ["--enable-unsafe-swiftshader"] },
  },
  webServer: { command: "pnpm.cmd studies", url: "http://127.0.0.1:4173", reuseExistingServer: true },
  projects: [
    { name: "landscape", use: { hasTouch: true, viewport: { width: 1133, height: 744 } } },
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
    {
      name: "mini",
      use: { hasTouch: true, viewport: { width: 744, height: 1133 }, reducedMotion: "reduce" },
    },
  ],
});
