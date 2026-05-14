/** @type {import('tailwindcss').Config} */

// Callora Brand System v1.0 — spec tokens (used by the marketing landing).
// These take precedence over the legacy dashboard palette below.
const brandRed = {
  50: '#FFF1F4',
  100: '#FFE0E7',
  200: '#FFC1CF',
  300: '#FF8AA1',
  400: '#FA4566',
  500: '#E80C40',
  600: '#C40835',
  700: '#9E0729',
  800: '#78051F',
  900: '#530417',
  950: '#2E0309',
};

const ink = {
  50: '#F7F8FA',
  100: '#EFF1F4',
  200: '#E1E5EA',
  300: '#C4CAD2',
  400: '#98A0AB',
  500: '#6B7280',
  600: '#4B525C',
  700: '#2D333C',
  800: '#1E232A',
  900: '#15181D',
  950: '#0B0D10',
};

module.exports = {
  // Dark mode disabled — light theme only. Stray `dark:` classes in the
  // codebase are deliberately no-ops via this selector that can never match.
  darkMode: ['selector', '[data-theme="__never__"]'],
  mode: 'jit',
  content: ['./src/**/*.{js,ts,jsx,tsx,mdx}'],
  theme: {
    screens: {
      sm: '576px',
      'sm-max': { max: '576px' },
      md: '768px',
      'md-max': { max: '768px' },
      lg: '992px',
      'lg-max': { max: '992px' },
      xl: '1200px',
      'xl-max': { max: '1200px' },
      '2xl': '1320px',
      '2xl-max': { max: '1320px' },
      '3xl': '1600px',
      '3xl-max': { max: '1600px' },
      '4xl': '1850px',
      '4xl-max': { max: '1850px' },
    },
    colors: {
      transparent: 'transparent',
      current: 'currentColor',
      white: '#ffffff',
      black: '#000000',

      // —— Brand-spec tokens (override legacy where they collide) ——
      red: brandRed,
      ink,
      paper: '#FBFAF8',
      info: '#0B6BCB',

      // —— Legacy dashboard palette (kept for /admin and /dashboard pages) ——
      lightPrimary: '#F9FAFB',
      blueSecondary: '#DC0014',
      brandLinear: '#FF1A2E',
      gray: {
        50: '#F9FAFB', 100: '#F3F4F6', 200: '#E5E7EB', 300: '#D1D5DB',
        400: '#9CA3AF', 500: '#6B7280', 600: '#4B5563', 700: '#374151',
        800: '#1F2937', 900: '#111827',
      },
      navy: {
        50: '#F3F4F6', 100: '#E5E7EB', 200: '#D1D5DB', 300: '#9CA3AF',
        400: '#6B7280', 500: '#374151', 600: '#1F2937', 700: '#1C1C1C',
        800: '#0D0D0D', 900: '#000000',
      },
      orange: {
        50: '#fff7ed', 100: '#ffedd5', 200: '#fed7aa', 300: '#fdba74',
        400: '#fb923c', 500: '#f97316', 600: '#ea580c', 700: '#c2410c',
        800: '#9a3412', 900: '#7c2d12',
      },
      amber: {
        50: '#fffbeb', 100: '#fef3c7', 200: '#fde68a', 300: '#fcd34d',
        400: '#fbbf24', 500: '#f59e0b', 600: '#d97706', 700: '#b45309',
        800: '#92400e', 900: '#78350f',
      },
      yellow: {
        50: '#fefce8', 100: '#fef9c3', 200: '#fef08a', 300: '#fde047',
        400: '#fbcf33', 500: '#eab308', 600: '#ca8a04', 700: '#a16207',
        800: '#854d0e', 900: '#713f12',
      },
      lime: {
        50: '#f7fee7', 100: '#ecfccb', 200: '#d9f99d', 300: '#bef264',
        400: '#98ec2d', 500: '#82d616', 600: '#65a30d', 700: '#4d7c0f',
        800: '#3f6212', 900: '#365314',
      },
      green: {
        50: '#D1FAE5', 100: '#A7F3D0', 200: '#6EE7B7', 300: '#34D399',
        400: '#10B981', 500: '#10B981', 600: '#059669', 700: '#047857',
        800: '#065F46', 900: '#064E3B',
      },
      teal: {
        50: '#f0fdfa', 100: '#ccfbf1', 200: '#99f6e4', 300: '#5eead4',
        400: '#2dd4bf', 500: '#14b8a6', 600: '#0d9488', 700: '#0f766e',
        800: '#115e59', 900: '#134e4a',
      },
      cyan: {
        50: '#ecfeff', 100: '#cffafe', 200: '#a5f3fc', 300: '#67e8f9',
        400: '#21d4fd', 500: '#17c1e8', 600: '#0891b2', 700: '#0e7490',
        800: '#155e75', 900: '#164e63',
      },
      blue: {
        50: '#eff6ff', 100: '#dbeafe', 200: '#bfdbfe', 300: '#93c5fd',
        400: '#60a5fa', 500: '#3b82f6', 600: '#2152ff', 700: '#1d4ed8',
        800: '#344e86', 900: '#00007d',
      },
      indigo: {
        50: '#eef2ff', 100: '#e0e7ff', 200: '#c7d2fe', 300: '#a5b4fc',
        400: '#818cf8', 500: '#6366f1', 600: '#4f46e5', 700: '#4338ca',
        800: '#3730a3', 900: '#312e81',
      },
      purple: {
        50: '#faf5ff', 100: '#f3e8ff', 200: '#e9d5ff', 300: '#d8b4fe',
        400: '#c084fc', 500: '#a855f7', 600: '#9333ea', 700: '#7928ca',
        800: '#6b21a8', 900: '#581c87',
      },
      pink: {
        50: '#fdf2f8', 100: '#fce7f3', 200: '#fbcfe8', 300: '#f9a8d4',
        400: '#f472b6', 500: '#ff0080', 600: '#db2777', 700: '#be185d',
        800: '#9d174d', 900: '#831843',
      },
      background: { 100: '#F9FAFB', 900: '#0D0D0D' },
      success: { DEFAULT: '#058A4F', bg: '#D1FAE5' },
      warning: { DEFAULT: '#C97A05', bg: '#FEF3C7' },
      danger: { DEFAULT: '#E80C40', bg: '#FFE4E6' },
      brand: {
        50: '#FFE4E6', 100: '#FECACA', 200: '#FCA5A5', 300: '#F87171',
        400: '#FF1A2E', 500: '#DC0014', 600: '#A5000F', 700: '#7F1D1D',
        800: '#5C0009', 900: '#3D0006',
      },
      callora: brandRed, // legacy alias used in some marketing files
      // Marketing legacy aliases used in older code paths.
      graphite: ink[900],
      steel: ink[600],
      fog: ink[400],
      mist: ink[200],
      cloud: ink[100],
      snow: ink[50],
      horizonGreen: {
        50: '#E1FFF4', 100: '#BDFFE7', 200: '#7BFECE', 300: '#39FEB6',
        400: '#01F99E', 500: '#01B574', 600: '#01935D', 700: '#016B44',
        800: '#00472D', 900: '#002417',
      },
      horizonOrange: {
        50: '#FFF7EB', 100: '#FFF1DB', 200: '#FFE2B8', 300: '#FFD28F',
        400: '#FFC46B', 500: '#FFB547', 600: '#FF9B05', 700: '#C27400',
        800: '#855000', 900: '#422800', 950: '#1F1200',
      },
      horizonRed: {
        50: '#FCE8E8', 100: '#FAD1D1', 200: '#F4A4A4', 300: '#EF7676',
        400: '#EA4848', 500: '#E31A1A', 600: '#B71515', 700: '#891010',
        800: '#5B0B0B', 900: '#2E0505', 950: '#170303',
      },
      horizonBlue: {
        50: '#EBEFFF', 100: '#D6DFFF', 200: '#ADBFFF', 300: '#8AA3FF',
        400: '#6183FF', 500: '#3965FF', 600: '#0036FA', 700: '#0029BD',
        800: '#001B7A', 900: '#000D3D', 950: '#00071F',
      },
      horizonTeal: {
        50: '#EBFAF8', 100: '#D7F4F2', 200: '#AAE9E4', 300: '#82DED6',
        400: '#59D4C9', 500: '#33C3B7', 600: '#299E94', 700: '#1F756E',
        800: '#144D48', 900: '#0B2826', 950: '#051413',
      },
      horizonPurple: {
        50: '#EFEBFF', 100: '#E9E3FF', 200: '#422AFB', 300: '#422AFB',
        400: '#7551FF', 500: '#422AFB', 600: '#3311DB', 700: '#02044A',
        800: '#190793', 900: '#11047A',
      },
      shadow: { 100: 'var(--shadow-100)', 500: 'rgba(112, 144, 176, 0.08)' },

      // —— shadcn/ui tokens (mapped to CSS variables in globals.css) ——
      border: 'hsl(var(--border))',
      input: 'hsl(var(--input))',
      ring: 'hsl(var(--ring))',
      background: { 100: '#F9FAFB', 900: '#0D0D0D', DEFAULT: 'hsl(var(--background))' },
      foreground: 'hsl(var(--foreground))',
      primary: {
        DEFAULT: 'hsl(var(--primary))',
        foreground: 'hsl(var(--primary-foreground))',
      },
      secondary: {
        DEFAULT: 'hsl(var(--secondary))',
        foreground: 'hsl(var(--secondary-foreground))',
      },
      destructive: {
        DEFAULT: 'hsl(var(--destructive))',
        foreground: 'hsl(var(--destructive-foreground))',
      },
      muted: {
        DEFAULT: 'hsl(var(--muted))',
        foreground: 'hsl(var(--muted-foreground))',
      },
      accent: {
        DEFAULT: 'hsl(var(--accent))',
        foreground: 'hsl(var(--accent-foreground))',
      },
      popover: {
        DEFAULT: 'hsl(var(--popover))',
        foreground: 'hsl(var(--popover-foreground))',
      },
      card: {
        DEFAULT: 'hsl(var(--card))',
        foreground: 'hsl(var(--card-foreground))',
      },
      sidebar: {
        DEFAULT: 'hsl(var(--sidebar-background))',
        foreground: 'hsl(var(--sidebar-foreground))',
        primary: 'hsl(var(--sidebar-primary))',
        'primary-foreground': 'hsl(var(--sidebar-primary-foreground))',
        accent: 'hsl(var(--sidebar-accent))',
        'accent-foreground': 'hsl(var(--sidebar-accent-foreground))',
        border: 'hsl(var(--sidebar-border))',
        ring: 'hsl(var(--sidebar-ring))',
      },
    },
    extend: {
      fontFamily: {
        sans: ['Manrope', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'sans-serif'],
        display: ['Manrope', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
        // Legacy aliases — dashboard pages still reference these.
        poppins: ['Manrope', 'sans-serif'],
        dm: ['Manrope', 'sans-serif'],
      },
      fontSize: {
        display: ['96px', { lineHeight: '1', letterSpacing: '-0.035em', fontWeight: '700' }],
        h1: ['56px', { lineHeight: '1.05', letterSpacing: '-0.028em', fontWeight: '700' }],
        h2: ['40px', { lineHeight: '1.15', letterSpacing: '-0.022em', fontWeight: '700' }],
        h3: ['28px', { lineHeight: '1.25', letterSpacing: '-0.014em', fontWeight: '600' }],
        'body-l': ['18px', { lineHeight: '1.55', fontWeight: '400' }],
        body: ['15px', { lineHeight: '1.6', fontWeight: '400' }],
        small: ['13px', { lineHeight: '1.55', fontWeight: '500' }],
        eyebrow: ['11px', { lineHeight: '16px', letterSpacing: '0.14em', fontWeight: '500' }],
        'mono-cap': ['11px', { lineHeight: '16px', letterSpacing: '0.12em', fontWeight: '500' }],
        // Legacy aliases
        'display-xl': ['72px', { lineHeight: '80px', letterSpacing: '-0.03em', fontWeight: '800' }],
        'display-lg': ['56px', { lineHeight: '64px', letterSpacing: '-0.02em', fontWeight: '800' }],
        'display-md': ['40px', { lineHeight: '48px', letterSpacing: '-0.02em', fontWeight: '700' }],
        'display-sm': ['32px', { lineHeight: '40px', letterSpacing: '-0.02em', fontWeight: '700' }],
        'body-lg': ['16px', { lineHeight: '24px', fontWeight: '400' }],
        'body-sm': ['13px', { lineHeight: '18px', fontWeight: '400' }],
        caption: ['12px', { lineHeight: '16px', fontWeight: '500' }],
        micro: ['11px', { lineHeight: '14px', letterSpacing: '0.04em', fontWeight: '600' }],
      },
      borderRadius: {
        none: '0',
        sm: '4px',
        DEFAULT: '8px',
        md: '8px',
        lg: '12px',
        xl: '14px',
        '2xl': '16px',
        '3xl': '18px',
        full: '9999px',
      },
      boxShadow: {
        // Spec
        card: '0 30px 60px -30px rgba(11,13,16,0.18)',
        tile: '0 8px 24px rgba(11,13,16,0.10)',
        // Legacy aliases (used by dashboard)
        '3xl': '14px 17px 40px 4px',
        inset: 'inset 0px 18px 22px',
        darkinset: '0px 4px 4px inset',
        sm: '0 1px 2px 0 rgba(10, 10, 15, 0.05)',
        DEFAULT: '0 1px 3px 0 rgba(10, 10, 15, 0.08), 0 1px 2px -1px rgba(10, 10, 15, 0.06)',
        md: '0 4px 6px -1px rgba(10, 10, 15, 0.08), 0 2px 4px -2px rgba(10, 10, 15, 0.05)',
        lg: '0 10px 15px -3px rgba(10, 10, 15, 0.10), 0 4px 6px -4px rgba(10, 10, 15, 0.06)',
        xl: '0 20px 25px -5px rgba(10, 10, 15, 0.12), 0 8px 10px -6px rgba(10, 10, 15, 0.06)',
        glow: '0 0 0 4px rgba(232, 12, 64, 0.18)',
        'glow-lg': '0 8px 32px -4px rgba(232, 12, 64, 0.32)',
      },
      maxWidth: {
        page: '1240px',
      },
      keyframes: {
        marquee: {
          '0%': { transform: 'translateX(0)' },
          '100%': { transform: 'translateX(-50%)' },
        },
        pulseDot: {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.4' },
        },
        scoreFill: {
          '0%': { transform: 'scaleX(0)' },
          '100%': { transform: 'scaleX(1)' },
        },
        callFloat: {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-6px)' },
        },
        waveSm: {
          '0%': { opacity: '0.35', height: '20px' },
          '100%': { opacity: '1', height: '48px' },
        },
        waveMd: {
          '0%': { opacity: '0.35', height: '32px' },
          '100%': { opacity: '1', height: '112px' },
        },
        waveLg: {
          '0%': { opacity: '0.35', height: '40px' },
          '100%': { opacity: '1', height: '180px' },
        },
        calloraBar: {
          '0%, 100%': { transform: 'scaleY(0.32)' },
          '50%':      { transform: 'scaleY(1.0)' },
        },
        calloraPulse: {
          '0%':   { transform: 'scale(1)',   opacity: '0.6' },
          '100%': { transform: 'scale(2.6)', opacity: '0' },
        },
        calloraCaret: {
          '50%': { opacity: '0' },
        },
        shimmer: {
          '0%': { backgroundPosition: '-200% 0' },
          '100%': { backgroundPosition: '200% 0' },
        },
        'float-slow': {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-12px)' },
        },
      },
      animation: {
        marquee: 'marquee 40s linear infinite',
        'pulse-dot': 'pulseDot 1.4s ease-in-out infinite',
        pulseDot: 'pulseDot 1.6s ease-in-out infinite',
        'score-fill': 'scoreFill 1.4s ease-out 0.6s both',
        'call-float': 'callFloat 6s ease-in-out infinite',
        'wave-sm': 'waveSm 0.5s ease-in-out infinite alternate',
        'wave-md': 'waveMd 0.5s ease-in-out infinite alternate',
        'wave-lg': 'waveLg 0.5s ease-in-out infinite alternate',
        'callora-bar':   'calloraBar 1.6s ease-in-out infinite',
        'callora-pulse': 'calloraPulse 1.6s ease-out infinite',
        'callora-caret': 'calloraCaret 1.05s steps(2, end) infinite',
        shimmer: 'shimmer 2.4s linear infinite',
        'float-slow': 'float-slow 6s ease-in-out infinite',
      },
    },
  },
  plugins: [require('tailwindcss-rtl')],
};
