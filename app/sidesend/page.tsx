import type { Metadata } from "next";
import { ToolsLayout } from "@/components/ToolsLayout";
import Guest from "./guest";

export const metadata: Metadata = {
  title: "桌边传 SideSend | InnoSage Tools",
  description: "一台电脑开房间，附近的手机和电脑用浏览器直接互传文件。",
  robots: { index: false, follow: false },
};

export default function SideSendPage() {
  return <ToolsLayout compactDesktop><Guest /></ToolsLayout>;
}
