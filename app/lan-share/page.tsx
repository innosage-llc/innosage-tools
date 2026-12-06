import type { Metadata } from "next";
import { ToolsLayout } from "@/components/ToolsLayout";
import LanShare from "./lan-share";

export const metadata: Metadata = {
  title: "同桌传 | InnoSage Tools",
  description: "发现同一 Wi-Fi 上的设备，用浏览器直接互发文字和文件。",
  robots: { index: false, follow: false },
};

export default function LanSharePage() {
  return <ToolsLayout><LanShare /></ToolsLayout>;
}
