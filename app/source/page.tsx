import type { Metadata } from 'next';
import { ToolsLayout } from '@/components/ToolsLayout';
import ReleaseDetails from './ReleaseDetails';

export const metadata: Metadata = {
  title: 'Source & release | InnoSage Tools',
  description: 'Find the exact InnoSage Tools release commit, build verification instructions, and privacy boundaries.',
  alternates: { canonical: 'https://innosage.co/tools/source' },
};

export default function SourcePage() {
  return (
    <ToolsLayout>
      <div className="mx-auto max-w-2xl space-y-9 py-6 sm:py-12">
        <div className="space-y-3">
          <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">Source &amp; release</h1>
          <p className="text-zinc-700">See the source code for this version and verify that its GitHub release tag points to the same commit.</p>
        </div>
        <ReleaseDetails />
        <section className="space-y-3 border-t border-zinc-200 pt-6" aria-labelledby="processing-heading">
          <h2 id="processing-heading" className="text-xl font-semibold">What stays on your device</h2>
          <p className="text-zinc-700">Local tools process your text and files in your browser. The site loads app assets, including the bundled media processor when needed. Text to QR and SVG to Image can export PNGs after the page loads and you disconnect. File Transfer connects to another device when you start pairing. Optional agent features use the network when you connect.</p>
          <p className="text-zinc-700">Photo Restore preview downloads the exact upstream checkpoint only when you choose Prepare model, from the pinned AMD model repository on ModelScope and its download CDN, with AMD’s identical Hugging Face checkpoint as a transport-failure fallback. Those hosts receive normal connection metadata (such as IP address); no photo, filename, image-derived data, or application telemetry is sent to them. InnoSage does not host trained model weights. The model is checksum-verified and converted to the WebGPU format on your device, then cached in private browser storage if available; browser storage may be evicted or cleared. Manual import of the author’s original PTH is also supported. WebGPU runtime assets come from this site. Input images and generated results stay on the device; temporary results may use private local file storage until cleared. See the <a className="underline" href="/tools/photo-restore-engine/REAL-ESRGAN-LICENSE.txt">Real-ESRGAN BSD-3-Clause notice</a> and the AMD model sources on <a className="underline" href="https://modelscope.cn/models/amd/realesrgan-x4plus">ModelScope</a> and <a className="underline" href="https://huggingface.co/amd/realesrgan-x4plus/blob/bda69abcaf525425b371622349e975245ae090c2/README.md">Hugging Face</a>. The <a className="underline" href="/tools/photo-restore-engine/ONNX-RUNTIME-LICENSE.txt">ONNX Runtime license</a> and <a className="underline" href="/tools/photo-restore-engine/ONNX-RUNTIME-THIRD-PARTY-NOTICES.txt">third-party notices</a> accompany its runtime.</p>
          <p className="text-zinc-700">SideSend (staging): after you start discovery or create a room, a temporary Cloudflare signaling service groups connections by shared egress (IPv4 address or IPv6 /64) and exchanges host connection details. It is not proof of proximity. Check the random room and device names in person. Participants may learn local network addresses. File offers and contents travel directly between the selected browsers, without a cloud file relay. Rooms close after 30 minutes at most.</p>
          <p className="text-zinc-700">Tools pages run without usage analytics or session replay. <a href="https://github.com/innosage-llc/innosage-tools/issues/158" className="text-zinc-900 underline underline-offset-4">See the per-tool checks</a>. Cloudflare serves the site and processes request data such as IP addresses, requested URLs and browser details for delivery and security. See the <a href="https://innosage.co/privacy" className="text-zinc-900 underline underline-offset-4">privacy policy</a> for details.</p>
        </section>
      </div>
    </ToolsLayout>
  );
}
