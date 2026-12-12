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
          <p className="text-zinc-700">Tools pages run without usage analytics or session replay. <a href="https://github.com/innosage-llc/innosage-tools/issues/158" className="text-zinc-900 underline underline-offset-4">See the per-tool checks</a>. Cloudflare serves the site and processes request data such as IP addresses, requested URLs and browser details for delivery and security. See the <a href="https://innosage.co/privacy" className="text-zinc-900 underline underline-offset-4">privacy policy</a> for details.</p>
        </section>
      </div>
    </ToolsLayout>
  );
}
