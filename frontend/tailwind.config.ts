import type { Config } from "tailwindcss";

// Brand-spec tokens (Callora Brand System v1.0)
const red = {
  50: "#FFF1F4",
  100: "#FFE0E7",
  200: "#FFC1CF",
  300: "#FF8AA1",
  400: "#FA4566",
  500: "#E80C40",
  600: "#C40835",
  700: "#9E0729",
  800: "#78051F",
  900: "#530417",
  950: "#2E0309",
};

const ink = {
  50: "#F7F8FA",
  100: "#EFF1F4",
  200: "#E1E5EA",
  300: "#C4CAD2",
  400: "#98A0AB",
  500: "#6B7280",
  600: "#4B525C",
  700: "#2D333C",
  800: "#1E232A",
  900: "#15181D",
  950: "#0B0D10",
};

const config: Config = {
  content: ["./src/**/*.{js,ts,jsx,tsx,mdx}"],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        // —— Spec tokens (use these going forward) ——
        red,
        ink,
        paper: "#FBFAF8",
        success: "#058A4F",
        warning: "#C97A05",
        info: "#0B6BCB",
        danger: "#E80C40",

        // —— Compat aliases for legacy dashboard / auth / admin pages ——
        // These map the old custom color names onto the new spec scale so
        // existing pages keep compiling. Migrate over time.
        callora: {
          50: red[50],
          100: red[100],
          200: red[200],
          300: red[300],
          400: red[400],
          500: red[500],
          600: red[600],
          700: red[700],
          800: red[800],
          900: red[900],
        },
        graphite: ink[900],
        steel: ink[600],
        fog: ink[400],
        mist: ink[200],
        cloud: ink[100],
        snow: ink[50],
      },
      fontFamily: {
        sans: ["Manrope", "ui-sans-serif", "system-ui", "-apple-system", "Segoe UI", "sans-serif"],
        display: ["Manrope", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["JetBrains Mono", "ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
      },
      fontSize: {
        // Spec scale
        display: ["96px", { lineHeight: "1", letterSpacing: "-0.035em", fontWeight: "700" }],
        h1: ["56px", { lineHeight: "1.05", letterSpacing: "-0.028em", fontWeight: "700" }],
        h2: ["40px", { lineHeight: "1.15", letterSpacing: "-0.022em", fontWeight: "700" }],
        h3: ["28px", { lineHeight: "1.25", letterSpacing: "-0.014em", fontWeight: "600" }],
        "body-l": ["18px", { lineHeight: "1.55", fontWeight: "400" }],
        body: ["15px", { lineHeight: "1.6", fontWeight: "400" }],
        small: ["13px", { lineHeight: "1.55", fontWeight: "500" }],
        eyebrow: ["11px", { lineHeight: "16px", letterSpacing: "0.14em", fontWeight: "500" }],
        "mono-cap": ["11px", { lineHeight: "16px", letterSpacing: "0.12em", fontWeight: "500" }],

        // Legacy aliases used by dashboard pages — keep until migrated.
        "display-xl": ["72px", { lineHeight: "80px", letterSpacing: "-0.03em", fontWeight: "800" }],
        "display-lg": ["56px", { lineHeight: "64px", letterSpacing: "-0.02em", fontWeight: "800" }],
        "display-md": ["40px", { lineHeight: "48px", letterSpacing: "-0.02em", fontWeight: "700" }],
        "display-sm": ["32px", { lineHeight: "40px", letterSpacing: "-0.02em", fontWeight: "700" }],
        "body-lg": ["16px", { lineHeight: "24px", fontWeight: "400" }],
        "body-sm": ["13px", { lineHeight: "18px", fontWeight: "400" }],
        caption: ["12px", { lineHeight: "16px", fontWeight: "500" }],
        micro: ["11px", { lineHeight: "14px", letterSpacing: "0.04em", fontWeight: "600" }],
      },
      borderRadius: {
        none: "0",
        sm: "4px",
        DEFAULT: "8px", // controls
        md: "8px",      // controls
        lg: "12px",     // small cards
        xl: "14px",
        "2xl": "16px",  // cards
        "3xl": "18px",  // marketing surfaces
        full: "9999px",
      },
      boxShadow: {
        // Spec
        card: "0 30px 60px -30px rgba(11,13,16,0.18)",
        tile: "0 8px 24px rgba(11,13,16,0.10)",

        // Legacy aliases
        sm: "0 1px 2px 0 rgba(10, 10, 15, 0.05)",
        DEFAULT: "0 1px 3px 0 rgba(10, 10, 15, 0.08), 0 1px 2px -1px rgba(10, 10, 15, 0.06)",
        md: "0 4px 6px -1px rgba(10, 10, 15, 0.08), 0 2px 4px -2px rgba(10, 10, 15, 0.05)",
        lg: "0 10px 15px -3px rgba(10, 10, 15, 0.10), 0 4px 6px -4px rgba(10, 10, 15, 0.06)",
        xl: "0 20px 25px -5px rgba(10, 10, 15, 0.12), 0 8px 10px -6px rgba(10, 10, 15, 0.06)",
        glow: "0 0 0 4px rgba(232, 12, 64, 0.18)",
        "glow-lg": "0 8px 32px -4px rgba(232, 12, 64, 0.32)",
      },
      maxWidth: {
        page: "1240px",
      },
      keyframes: {
        marquee: {
          "0%": { transform: "translateX(0)" },
          "100%": { transform: "translateX(-50%)" },
        },
        pulseDot: {
          "0%, 100%": { opacity: "1" },
          "50%": { opacity: "0.4" },
        },
        shimmer: {
          "0%": { backgroundPosition: "-200% 0" },
          "100%": { backgroundPosition: "200% 0" },
        },
        "float-slow": {
          "0%, 100%": { transform: "translateY(0)" },
          "50%": { transform: "translateY(-12px)" },
        },
      },
      animation: {
        marquee: "marquee 40s linear infinite",
        "pulse-dot": "pulseDot 1.4s ease-in-out infinite",
        pulseDot: "pulseDot 1.6s ease-in-out infinite",
        shimmer: "shimmer 2.4s linear infinite",
        "float-slow": "float-slow 6s ease-in-out infinite",
      },
    },
  },
};

export default config;
