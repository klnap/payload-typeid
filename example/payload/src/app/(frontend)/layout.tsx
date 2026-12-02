import type { ReactNode } from "react";
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body
        style={{
          fontFamily: "system-ui",
          margin: "2rem auto",
          maxWidth: 960,
          padding: "0 1rem",
          color: "#18212b",
        }}
      >
        {children}
      </body>
    </html>
  );
}
