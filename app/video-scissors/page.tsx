import type { Metadata } from 'next';
import VideoScissorsApp from './VideoScissorsApp';

export const metadata: Metadata = {
  title: 'Video Scissors | Local Video Cutter & PNG Frame Export | InnoSage',
  description:
    'Trim or mute supported MP4 and MOV files, download MP4, or export original-resolution PNG frames, including HEVC when supported. Local processing; no media uploads.',
  alternates: {
    canonical: 'https://innosage.co/tools/video-scissors',
  },
};

export default function VideoScissorsPage() {
  return <VideoScissorsApp />;
}
