// Route guard: every page requires a session except the auth pages.
// Unauthenticated users are redirected to the login page. Authenticated users
// are also kept out of pages their account type isn't allowed to see, so
// typing a URL directly can't bypass the role-filtered sidebar.

// Which account types may access a given path prefix. Omitted = everyone.
const ROLE_ROUTES: { prefix: string; roles: string[] }[] = [
  // More specific prefixes first (first match wins).
  // NOTE: system_admin bypasses ALL of these (see below) — so these lists only
  // gate the NON-system-admin roles.
  // system_admin + provisioning_admin register hospitals.
  { prefix: '/hospitals/new', roles: ['system_admin', 'provisioning_admin'] },
  { prefix: '/hospitals', roles: ['system_admin', 'hospital_admin', 'provisioning_admin'] },
  // deployment_contact: an invited external team member, scoped to their
  // assigned deployment(s) only — the API enforces that scoping, this just
  // lets them reach the page at all.
  // deployment_viewer: platform staff with read-only visibility into EVERY
  // deployment (not scoped like deployment_contact) — every stage action
  // stays disabled for them; see DeploymentAccess::canActOnStage().
  { prefix: '/deployments', roles: ['system_admin', 'deployment_contact', 'deployment_viewer'] },
  // Integration config carries third-party credentials — restricted to the
  // roles that administer hospitals, matching the backend's
  // IntegrationController::authorizeOrgAccess check.
  { prefix: '/integrations', roles: ['system_admin', 'hospital_admin', 'provisioning_admin'] },
  // Per-environment integration variables in the V3 integration-service —
  // same roles as the backend's TenantIntegrationController::authorize.
  { prefix: '/tenant-integrations', roles: ['system_admin', 'hospital_admin', 'provisioning_admin'] },
  // Integrations to other platforms, not tied to any hospital — system admin
  // only, like the backend's external-platforms routes.
  { prefix: '/external-platforms', roles: ['system_admin'] },
  { prefix: '/my-test-cases', roles: ['developer', 'tester', 'provisioning_admin'] }, // authors' own submissions
  { prefix: '/test-cases/new', roles: ['developer', 'tester', 'provisioning_admin'] }, // authoring only
  { prefix: '/test-cases', roles: ['developer', 'tester', 'qa', 'provisioning_admin'] },
  { prefix: '/test-approvals', roles: ['developer', 'system_admin'] }, // devs approve too
  { prefix: '/systems', roles: ['system_admin'] },
  { prefix: '/maintenance', roles: ['system_admin'] }, // can take the HMIS offline
  { prefix: '/settings', roles: ['system_admin'] },
  { prefix: '/tester-activity', roles: ['system_admin'] },
  { prefix: '/sha-claims', roles: ['system_admin'] }, // cross-tenant claim visibility
  // /run-history is open to all platform users — no rule needed.
  { prefix: '/feedback-admin', roles: ['system_admin'] },
  { prefix: '/users', roles: ['system_admin'] },
  { prefix: '/work', roles: ['developer'] }, // system_admin bypasses this check
  // /feedback (submit + my reports) is open to everyone — no rule.
]

export default defineNuxtRouteMiddleware(async (to) => {
  const auth = useAuthStore()

  const isAuthRoute = to.path.startsWith('/auth')

  // Not signed in -> only auth pages are reachable.
  if (!auth.isAuthenticated && !isAuthRoute) {
    return navigateTo('/auth/login')
  }

  // Already signed in -> keep users out of the login/auth screens.
  if (auth.isAuthenticated && isAuthRoute) {
    return navigateTo('/dashboard')
  }

  // Send the bare root to the dashboard for signed-in users.
  if (auth.isAuthenticated && to.path === '/') {
    return navigateTo('/dashboard')
  }

  // Role-gating for known feature areas.
  if (auth.isAuthenticated) {
    // After a hard reload the token cookie persists but the user object does
    // not — hydrate it before deciding the role, or we'd misroute (client only).
    if (import.meta.client && !auth.user) {
      await auth.fetchCurrentUser()
    }

    // If the user still could not be hydrated (slow backend, transient error)
    // we don't know their role — skip client-side gating rather than misroute
    // them to /dashboard. The API enforces permissions on every request anyway.
    if (!auth.user) return

    // The Admin console is root-admin only — the one area a system admin's
    // bypass below does not open.
    if ((to.path === '/admin' || to.path.startsWith('/admin/')) && !auth.isRootAdmin) {
      return navigateTo('/dashboard')
    }

    // System admin is a superuser — every route is allowed.
    if (!auth.isSystemAdmin) {
      const role = auth.platformRole ?? 'hospital_admin'
      const rule = ROLE_ROUTES.find((r) => to.path.startsWith(r.prefix))
      if (rule && !rule.roles.includes(role)) {
        return navigateTo('/dashboard')
      }
    }
  }
})
