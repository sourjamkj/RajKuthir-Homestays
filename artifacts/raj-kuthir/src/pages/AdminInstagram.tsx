import { useEffect } from 'react';
import { useLocation } from 'wouter';
import { Loader2 } from 'lucide-react';

import { useAdminSession } from '@/lib/admin-api';
import { AdminHeader } from '@/components/AdminHeader';
import { AdminInstagramInbox } from '@/components/AdminInstagramInbox';

/** The Instagram DM inbox with owner replies. Signed-out visitors go to the login page. */
export default function AdminInstagram() {
  const [, navigate] = useLocation();
  const session = useAdminSession();
  const signedIn = session.data?.signedIn === true;

  useEffect(() => {
    if (session.isSuccess && !signedIn) navigate('/admin/login', { replace: true });
  }, [session.isSuccess, signedIn, navigate]);

  if (session.isLoading || (session.isSuccess && !signedIn)) {
    return (
      <div className="grid min-h-[100dvh] place-items-center bg-background">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="min-h-[100dvh] bg-background text-foreground">
      <AdminHeader eyebrow="Guests" title="Instagram" />
      <main className="mx-auto max-w-[1180px] px-5 py-8 md:px-8 md:py-10">
        <AdminInstagramInbox enabled={signedIn} />
      </main>
    </div>
  );
}
