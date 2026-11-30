import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { isPasswordChangePending } from '@/lib/auth/account-security';

/**
 * Estado autoritativo del usuario autenticado. El rol sale SOLO de public.users (nunca de user_metadata.role,
 * que el propio usuario puede modificar). Un cambio de contraseña pendiente se resuelve en el servidor.
 */
async function resolveAuthState(userId: string): Promise<{ role: string | undefined; passwordChangePending: boolean }> {
  const admin = createAdminClient();
  const [{ data: dbUser }, passwordChangePending] = await Promise.all([
    admin.from('users').select('role').eq('id', userId).maybeSingle(),
    isPasswordChangePending(userId),
  ]);
  const role = dbUser?.role ? String(dbUser.role).toUpperCase().trim() : undefined;
  return { role, passwordChangePending };
}

export async function updateSession(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  
  // Deprecate old login pages
  if (pathname === '/worker/login' || pathname === '/supervisor/login') {
    return NextResponse.redirect(new URL('/login', request.url));
  }

  let supabaseResponse = NextResponse.next({
    request,
  });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({
            request,
          });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  // Always allow /proyeccion without redirects (both for logged in and anonymous users)
  if (pathname.startsWith('/proyeccion')) {
    return supabaseResponse;
  }

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const isAuthPage = pathname.startsWith('/login') || pathname.endsWith('/login');
  const isPublicPage = pathname === '/' || pathname.startsWith('/api/') || pathname.startsWith('/onboarding') || pathname.startsWith('/actualizar-ficha');

  if (!user && !isAuthPage && !isPublicPage) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    return NextResponse.redirect(url);
  }

  if (user) {
    const authState = await resolveAuthState(user.id);
    let role: string = authState.role ?? '';

    // Contraseña temporal: solo se permite el procedimiento de cambio (/reset-password; el cierre de sesión es del cliente).
    // Las rutas /api/ no pasan por este proxy: sus guardias (requireApiAuth/requireActionAuth) aplican la misma regla.
    if (authState.passwordChangePending && !pathname.startsWith('/reset-password')) {
      const url = request.nextUrl.clone();
      url.pathname = '/reset-password';
      url.search = '?required=1';
      return NextResponse.redirect(url);
    }
    const managementPaths = [
      '/dashboard', '/personnel', '/transport', '/shifts', 
      '/leaves', '/reports', '/documents', '/settings'
    ];
    const isManagementPath = managementPaths.some(p => pathname.startsWith(p));
    const authorizedRoles = ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'ASSISTANT', 'SAFETY_OFFICER'];

    // Si public.users no tiene rol, se intenta el respaldo por cargo en personnel (nunca user_metadata).
    if (!role) {
      const { createClient: createAdmin } = await import('@supabase/supabase-js');
      const adminSupabase = createAdmin(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!
      );
      
      // 1. Check User Table
      let { data: dbUser } = await adminSupabase.from('users').select('role').eq('id', user.id).single();
      if (dbUser?.role) role = dbUser.role;

      // 2. Check Personnel Table (Automatic by Position UUID)
      if (!role && user.email) {
        const { data: personnel } = await adminSupabase
          .from('personnel')
          .select('main_position')
          .eq('email', user.email.trim().toLowerCase())
          .maybeSingle();
        
        if (personnel) {
          const ASSISTANT_UUID = '62575116-4546-44a7-bb06-d0e3a8ad4df9';
          const AIRPORT_ASSISTANT_UUID = '9a266902-5fce-425f-bca5-6c46787de302';
          const SUPERVISOR_UUID = '17153543-abd7-43d1-9d0d-93b2353967d0';

          if (personnel.main_position === ASSISTANT_UUID) role = 'AIRPORT_ASSISTANT';
          else if (personnel.main_position === SUPERVISOR_UUID) role = 'SUPERVISOR';
          else if (personnel.main_position === AIRPORT_ASSISTANT_UUID) role = 'AIRPORT_ASSISTANT';
        }
      }
    }
    
    // Inactive Personnel Protection: Block dismissed or inactive workers from portal
    if (user.email && role !== 'ADMIN' && role !== 'HR') {
      const { createClient: createAdmin } = await import('@supabase/supabase-js');
      const adminSupabase = createAdmin(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!
      );

      const { data: personnel } = await adminSupabase
        .from('personnel')
        .select('is_active')
        .eq('email', user.email.trim().toLowerCase())
        .maybeSingle();

      if (personnel && personnel.is_active === false) {
        const url = request.nextUrl.clone();
        url.pathname = '/login';
        url.searchParams.set('error', 'inactive');
        const redirectResponse = NextResponse.redirect(url);
        request.cookies.getAll().forEach(cookie => {
          if (cookie.name.includes('supabase') || cookie.name.includes('worker_') || cookie.name.includes('sb-')) {
            redirectResponse.cookies.delete(cookie.name);
          }
        });
        return redirectResponse;
      }
    }

    if (isAuthPage || isPublicPage) {
      const userAgent = request.headers.get('user-agent') || '';
      const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(userAgent);

      const url = request.nextUrl.clone();
      if (role === 'ADMIN' || role === 'HR' || role === 'SUPERVISOR' || role === 'SAFETY_OFFICER' || role === 'ASSISTANT' || role === 'AIRPORT_ASSISTANT') {
        url.pathname = isMobile ? '/supervisor' : '/dashboard';
      } else {
        url.pathname = '/worker';
      }
      return NextResponse.redirect(url);
    }

    // Define restricted paths per role (Settings is Admin & HR only)
    const adminOnlyPaths = ['/settings'];
    const isAdminOnlyPath = adminOnlyPaths.some(p => pathname.startsWith(p));

    // Role Selection & Management Path Protection
    if (pathname.startsWith('/role-selection') || isManagementPath) {
      // 1. Basic auth check
      if (!authorizedRoles.includes(role)) {
        const url = request.nextUrl.clone();
        url.pathname = '/worker';
        return NextResponse.redirect(url);
      }

      // 2. Settings protection (Only Admin and HR)
      if (isAdminOnlyPath && role !== 'ADMIN' && role !== 'HR') {
        const url = request.nextUrl.clone();
        url.pathname = (role === 'SUPERVISOR') ? '/supervisor' : '/dashboard';
        return NextResponse.redirect(url);
      }
    }

    // Supervisor path protection
    if (pathname.startsWith('/supervisor')) {
      if (role !== 'SUPERVISOR' && role !== 'ADMIN' && role !== 'AIRPORT_ASSISTANT' && role !== 'ASSISTANT') {
        const url = request.nextUrl.clone();
        url.pathname = '/worker';
        return NextResponse.redirect(url);
      }
    }

    // Auto-redirect mobile devices accessing /dashboard to /supervisor unless force=desktop is passed
    const userAgent = request.headers.get('user-agent') || '';
    const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(userAgent);
    const forceDesktop = request.nextUrl.searchParams.get('force') === 'desktop';

    if (pathname === '/dashboard' && isMobile && !forceDesktop && (role === 'SUPERVISOR' || role === 'ADMIN' || role === 'HR' || role === 'SAFETY_OFFICER' || role === 'ASSISTANT' || role === 'AIRPORT_ASSISTANT')) {
      const url = request.nextUrl.clone();
      url.pathname = '/supervisor';
      return NextResponse.redirect(url);
    }
  }

  return supabaseResponse;
}
