import type { Metadata } from "next";
import { ToolsLayout } from "@/components/ToolsLayout";
import { TextQr } from "./text-qr";

export const metadata: Metadata = {
  title: "Text to QR Code | InnoSage",
  description: "Turn plain text into a QR code you can scan on your phone. Generated locally in your browser.",
  alternates: { canonical: "https://innosage.co/tools/qrcode" },
  robots: { index: false, follow: true },
  referrer: "no-referrer",
};

export default function QrcodePage() {
  return (
    <ToolsLayout>
      <TextQr />
    </ToolsLayout>
  );
}
