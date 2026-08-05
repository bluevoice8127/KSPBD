/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        brand: {
          50: '#f0f7ff',
          100: '#e0effe',
          500: '#3b9eff',
          600: '#1a85f7',
          700: '#0d6ed4',
          900: '#0a3b7a',
        },
        surface: {
          900: '#050d1a',
          800: '#0a1628',
          700: '#0f1f38',
          600: '#152843',
          500: '#1c3454',
        },
        danger: {
          400: '#ff6b6b',
          500: '#ff3b30',
          600: '#d92b21',
        },
        warning: {
          400: '#ffd166',
          500: '#ffbe0b',
          600: '#e6a800',
        },
        success: {
          400: '#6ee7b7',
          500: '#34c759',
          600: '#28a745',
        },
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', 'sans-serif'],
        mono: ['JetBrains Mono', 'monospace'],
      },
      animation: {
        'pulse-slow': 'pulse 3s cubic-bezier(0.4, 0, 0.6, 1) infinite',
        'fade-in': 'fadeIn 0.3s ease-out',
        'slide-in': 'slideIn 0.3s ease-out',
      },
      keyframes: {
        fadeIn: { '0%': { opacity: '0' }, '100%': { opacity: '1' } },
        slideIn: { '0%': { transform: 'translateX(100%)' }, '100%': { transform: 'translateX(0)' } },
      },
    },
  },
  plugins: [],
};
