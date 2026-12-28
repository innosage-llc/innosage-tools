import type { Metadata } from 'next';
import PhotoRestore from './PhotoRestore';

export const metadata: Metadata = {
  title: 'Photo Restore – Local Browser Photo Restoration | InnoSage DevTools',
  description: 'Review the Photo Restore local-processing workspace. Restore opaque JPEG or PNG photos on compatible desktop WebGPU hardware using a verified model downloaded once from its external model-hosting source and cached locally. No photo uploads.',
  alternates: { canonical: 'https://innosage.co/tools/photo-restore' },
  robots: { index:false, follow:false },
};
export default function Page(){return <PhotoRestore/>;}
