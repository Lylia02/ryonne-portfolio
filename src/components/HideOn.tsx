'use client';
/* Renders its children everywhere except on the given pages
   (the 3D garage is full screen: no footer under it). */
import { usePathname } from 'next/navigation';

export default function HideOn({ paths, children }: { paths: string[]; children: React.ReactNode }) {
  const pathname = usePathname();
  return paths.includes(pathname) ? null : <>{children}</>;
}
