/** @type {import('tailwindcss').Config} */
export default {
  darkMode: ['class'],
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      fontFamily: { sans: ['Geist', '-apple-system', 'Segoe UI', 'sans-serif'] },
      colors: {
        // The pages were written for a dark theme. These scales are flipped
        // (950 = page background, 100 = text) to give the light theme.
        slate: { 50: '#0a0a0a', 100: '#171717', 200: '#262626', 300: '#404040', 400: '#5c5c5c', 500: '#666666', 600: '#737373', 700: '#e0e0e0', 800: '#ebebeb', 900: '#ffffff', 950: '#fafafa' },
        blue: { 200: '#0a4fb0', 300: '#0058d1', 400: '#006bff', 500: '#404040', 600: '#171717', 700: '#404040', 800: '#b8d6ff', 900: '#dcebff', 950: '#edf5ff' },
        red: { 200: '#8f1d1d', 300: '#b42318', 400: '#cb2a2f', 500: '#dc3a3f', 600: '#cb2a2f', 700: '#f0a8a8', 800: '#f3bcbc', 900: '#fbdcdc', 950: '#fef0f0' },
        green: { 200: '#0b5c25', 300: '#107d32', 400: '#107d32', 500: '#1f9d47', 600: '#107d32', 700: '#a5dbb4', 800: '#b9e4c5', 900: '#daf3e1', 950: '#eefaf1' },
        orange: { 200: '#7a3d00', 300: '#a35200', 400: '#a35200', 500: '#c76400', 600: '#a35200', 700: '#f2c48d', 800: '#f5d2a8', 900: '#fde8cf', 950: '#fff6eb' },
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        background: 'hsl(var(--background))',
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
      },
      borderRadius: {
        lg: 'var(--radius)',
        md: 'calc(var(--radius) - 2px)',
        sm: 'calc(var(--radius) - 4px)',
      },
    },
  },
  plugins: [],
}

