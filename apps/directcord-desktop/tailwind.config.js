/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      colors: {
        dc: {
          rail: "#1e1f22",
          sidebar: "#2b2d31",
          panel: "#232428",
          bg: "#313338",
          input: "#383a40",
          hover: "#35373c",
          active: "#404249",
          blurple: "#5865f2",
          blurpleHover: "#4752c4",
          green: "#23a55a",
          yellow: "#f0b232",
          red: "#da373c",
          text: "#dbdee1",
          muted: "#949ba4",
        },
      },
      keyframes: {
        "fade-in": {
          from: { opacity: "0" },
          to: { opacity: "1" },
        },
        "msg-in": {
          from: { opacity: "0", transform: "translateY(8px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        "modal-in": {
          from: { opacity: "0", transform: "translateY(10px) scale(0.96)" },
          to: { opacity: "1", transform: "translateY(0) scale(1)" },
        },
        "settings-in": {
          from: { opacity: "0", transform: "scale(1.03)" },
          to: { opacity: "1", transform: "scale(1)" },
        },
        "toast-in": {
          from: { opacity: "0", transform: "translateX(24px) scale(0.97)" },
          to: { opacity: "1", transform: "translateX(0) scale(1)" },
        },
        "slide-up": {
          from: { opacity: "0", transform: "translateY(100%)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        "pop": {
          "0%": { transform: "scale(0.6)" },
          "60%": { transform: "scale(1.15)" },
          "100%": { transform: "scale(1)" },
        },
        "typing-dot": {
          "0%, 80%, 100%": { transform: "translateY(0)", opacity: "0.4" },
          "40%": { transform: "translateY(-3px)", opacity: "1" },
        },
        "speaking": {
          "0%": { boxShadow: "0 0 0 0 rgba(35,165,90,0.7)" },
          "100%": { boxShadow: "0 0 0 6px rgba(35,165,90,0)" },
        },
        "radar": {
          "0%": { transform: "scale(0.4)", opacity: "0.8" },
          "100%": { transform: "scale(2.2)", opacity: "0" },
        },
        "shimmer": {
          "0%": { backgroundPosition: "-200% 0" },
          "100%": { backgroundPosition: "200% 0" },
        },
        "highlight": {
          "0%": { backgroundColor: "rgba(88,101,242,0.35)" },
          "100%": { backgroundColor: "rgba(88,101,242,0)" },
        },
        "drop-pulse": {
          "0%, 100%": { transform: "scale(1)" },
          "50%": { transform: "scale(1.06)" },
        },
      },
      animation: {
        "fade-in": "fade-in 150ms ease-out both",
        "msg-in": "msg-in 220ms cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "modal-in": "modal-in 180ms cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "settings-in": "settings-in 200ms cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "toast-in": "toast-in 220ms cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "slide-up": "slide-up 200ms cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "pop": "pop 260ms cubic-bezier(0.2, 0.8, 0.2, 1) both",
        "typing-dot": "typing-dot 1.2s infinite ease-in-out",
        "speaking": "speaking 0.9s infinite ease-out",
        "radar": "radar 2.4s infinite ease-out",
        "shimmer": "shimmer 1.4s infinite linear",
        "highlight": "highlight 1.6s ease-out both",
        "drop-pulse": "drop-pulse 1.2s infinite ease-in-out",
      },
    },
  },
  plugins: [],
};
