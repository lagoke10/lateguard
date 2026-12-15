import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./src/**/*.{js,ts,jsx,tsx,mdx}"],
  theme: {
    extend: {
      colors: {
        ledgerBg: "#F8FAFC",
        ledgerCard: "#FFFFFF",
        inkPrimary: "#0F172A",
        inkSecondary: "#475569",
        inkMuted: "#64748B",
        borderLedger: "#CBD5E1",
        borderSoft: "#E2E8F0",
        cobalt: "#1D4ED8",
        cobaltHover: "#1E40AF",
        settled: "#047857",
        overdue: "#B91C1C",
        caution: "#B45309",
      },
      fontFamily: {
        sans: ["Inter", "system-ui", "-apple-system", "sans-serif"],
        serif: ["Georgia", "Cambria", "Times New Roman", "serif"],
        mono: ["JetBrains Mono", "Consolas", "monospace"],
      },
    },
  },
  plugins: [],
};

export default config;
