// Callora Brand — Tailwind CSS Config
// Drop into tailwind.config.ts under `theme.extend.colors`
// Usage: bg-callora-500, text-ink, border-mist, etc.

module.exports = {
  theme: {
    extend: {
      colors: {
        callora: {
          50:  '#FFE5EC',
          100: '#FFB8C9',
          200: '#FF8AA3',
          300: '#FA577A',
          400: '#F02E5C',
          500: '#E70D41', // primary brand
          600: '#C00832',
          700: '#960624',
          800: '#6B0418',
          900: '#42020E',
        },
        ink:      '#0A0A0F',
        graphite: '#1A1A24',
        slate:    '#2E2E3A',
        steel:    '#5A5A6B',
        fog:      '#9499A8',
        mist:     '#D9DCE4',
        cloud:    '#F1F2F6',
        snow:     '#FAFAFC',

        // Semantic
        success: '#10B981',
        warning: '#F59E0B',
        danger:  '#EF4444',
        info:    '#3B82F6',
      },
      fontFamily: {
        sans:    ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        display: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        mono:    ['JetBrains Mono', 'ui-monospace', 'monospace'],
      },
      fontSize: {
        'display-xl': ['72px', { lineHeight: '80px', letterSpacing: '-0.03em', fontWeight: '800' }],
        'display-lg': ['56px', { lineHeight: '64px', letterSpacing: '-0.02em', fontWeight: '800' }],
        'display-md': ['40px', { lineHeight: '48px', letterSpacing: '-0.02em', fontWeight: '700' }],
        'display-sm': ['32px', { lineHeight: '40px', letterSpacing: '-0.02em', fontWeight: '700' }],
        'h1': ['28px', { lineHeight: '36px', letterSpacing: '-0.01em', fontWeight: '700' }],
        'h2': ['22px', { lineHeight: '30px', letterSpacing: '-0.01em', fontWeight: '600' }],
        'h3': ['18px', { lineHeight: '26px', fontWeight: '600' }],
        'body-lg': ['16px', { lineHeight: '24px', fontWeight: '400' }],
        'body':    ['14px', { lineHeight: '20px', fontWeight: '400' }],
        'body-sm': ['13px', { lineHeight: '18px', fontWeight: '400' }],
        'caption': ['12px', { lineHeight: '16px', fontWeight: '500' }],
        'micro':   ['11px', { lineHeight: '14px', letterSpacing: '0.04em', fontWeight: '600', textTransform: 'uppercase' }],
      },
      borderRadius: {
        'sm': '4px',
        'DEFAULT': '8px',
        'md': '10px',
        'lg': '12px',
        'xl': '16px',
        '2xl': '20px',
      },
      boxShadow: {
        'sm':    '0 1px 2px 0 rgba(10, 10, 15, 0.05)',
        'DEFAULT': '0 1px 3px 0 rgba(10, 10, 15, 0.08), 0 1px 2px -1px rgba(10, 10, 15, 0.06)',
        'md':    '0 4px 6px -1px rgba(10, 10, 15, 0.08), 0 2px 4px -2px rgba(10, 10, 15, 0.05)',
        'lg':    '0 10px 15px -3px rgba(10, 10, 15, 0.10), 0 4px 6px -4px rgba(10, 10, 15, 0.06)',
        'xl':    '0 20px 25px -5px rgba(10, 10, 15, 0.12), 0 8px 10px -6px rgba(10, 10, 15, 0.06)',
        'glow':  '0 0 0 4px rgba(231, 13, 65, 0.18)',
        'glow-lg': '0 8px 32px -4px rgba(231, 13, 65, 0.32)',
      },
    },
  },
};
