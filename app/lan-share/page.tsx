import type { Metadata } from "next";
import { ToolsLayout } from "@/components/ToolsLayout";
import LanShare from "./lan-share";

export const metadata: Metadata = {
  title: "同桌传 | InnoSage Tools",
  description: "扫码配对后，在浏览器里直连互发文字、媒体和文件。",
  robots: { index: false, follow: false },
};

export default function LanSharePage() {
  return <ToolsLayout><LanShare /></ToolsLayout>;
}
