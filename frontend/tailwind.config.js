/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        space: {
          bg: '#0b141a',
          bar: '#101c23',
          panel: '#15242c',
          active: '#193637',
          text: '#e9f0f2',
          muted: '#98adb7',
          ink: '#072622',
          warning: '#ebc28b',
          error: '#ffaba5',
          border: '#2b3b44',
          surface: '#20323a',
        },
        neon: {
          cyan: '#96e5cf',
          purple: '#7b2fbe',
          blue: '#4466ff',
        },
      },
      fontFamily: {
        sans: ['Inter', '"Segoe UI"', '"Microsoft YaHei UI"', 'system-ui', 'sans-serif'],
      },
    },
  },
  plugins: [
    require('@tailwindcss/typography'),
  ],
}
