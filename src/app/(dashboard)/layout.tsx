'use client';

import { useState, useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Sidebar } from '@/components/layout/sidebar';
import { Topbar } from '@/components/layout/topbar';
import { CriticalAlertsLoginModal } from '@/components/layout/critical-alerts-modal';
import { cn } from '@/lib/utils';

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const router = useRouter();
  const pathname = usePathname();
  const isStandaloneViewer = Boolean(pathname?.startsWith('/reports/daily-executive'));

  useEffect(() => {
    if (typeof window !== 'undefined' && !isStandaloneViewer) {
      const isMobile = window.innerWidth < 768 || /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
      const params = new URLSearchParams(window.location.search);
      if (isMobile && params.get('force') !== 'desktop') {
        router.push('/supervisor');
      }
    }
  }, [router, isStandaloneViewer]);

  if (isStandaloneViewer) {
    return (
      <div className="min-h-screen bg-slate-50/70">
        <main className="mx-auto max-w-6xl p-4 md:p-6">{children}</main>
      </div>
    );
  }

  return (
    <div className="flex h-screen overflow-hidden bg-slate-50/50 dark:bg-slate-950">
      {/* Sidebar */}
      <Sidebar
        collapsed={sidebarCollapsed}
        onToggle={() => setSidebarCollapsed(!sidebarCollapsed)}
      />

      {/* Main content */}
      <div className="flex flex-1 flex-col min-w-0 overflow-hidden">
        <Topbar />
        <CriticalAlertsLoginModal />
        <main
          className={cn(
            'flex-1 overflow-y-auto p-6',
            'transition-all duration-300'
          )}
        >
          {children}
        </main>
      </div>
    </div>
  );
}
