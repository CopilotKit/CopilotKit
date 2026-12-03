import type { Metadata } from "next";
import { Plus_Jakarta_Sans, Spline_Sans_Mono } from "next/font/google";
import { CopilotKit } from "@copilotkit/react-core/v2";
import "@copilotkit/react-core/v2/styles.css";
import "./globals.css";
import { BlurBackdrop } from "@/components/BlurBackdrop";

const jakarta = Plus_Jakarta_Sans({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600", "700"],
  variable: "--font-jakarta",
});

const splineMono = Spline_Sans_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-spline-mono",
});

export const metadata: Metadata = {
  title: "Form Filling Copilot · CopilotKit",
  description:
    "Describe a security incident in plain words and a copilot fills in the incident report form for you.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${jakarta.variable} ${splineMono.variable}`}>
      <body>
        <BlurBackdrop />
        <CopilotKit
          runtimeUrl="/api/copilotkit"
          enableInspector={false}
          // The chat says why a run failed (RunErrorProvider); the dev
          // console's toast would repeat it over the form.
          showDevConsole={false}
          useSingleEndpoint={false}
        >
          {children}
        </CopilotKit>
      </body>
    </html>
  );
}
