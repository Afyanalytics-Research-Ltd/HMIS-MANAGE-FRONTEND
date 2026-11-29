import { defineStore } from 'pinia'
import { ref } from 'vue'
import { useHospitalsApi } from '~/composables/useHospitalsApi'
import type { CoreOrganization, CreateAdminPayload, CreateHospitalPayload, CreateHospitalResponse, ExistingCoreAccount, Hospital, HospitalDetail, HospitalFacilityPayload, PaginationMeta, ProvisionAdminResponse, SystemRelease, RetryProvisioningResponse, SeedingStatusResponse, SeedPhase, SimilarOrganization, TerminalHospital, UpdateAdminPayload, UpdateHospitalPayload, V3Target, LinkCorePayload } from '~/types/hospital'
export const useHospitalsStore = defineStore('hospitals', () => {
  const api = useHospitalsApi()

  const items = ref<Hospital[]>([])
  const meta = ref<PaginationMeta | null>(null)
  const current = ref<HospitalDetail | null>(null)
  const loading = ref(false)
  const error = ref('')
  const saving = ref(false)
  const retrying = ref(false)
  // true while a hospital is being deactivated/reactivated.
  const togglingStatus = ref(false)
  // Full response from the most recent create() call, kept around so the
  // caller can render provisioning outcome instead of only reading it once.
  const lastCreateResult = ref<CreateHospitalResponse | null>(null)
  // Same idea for the most recent retryProvisioning() call.
  const lastRetryResult = ref<RetryProvisioningResponse | null>(null)
  const seeding = ref(false)
  // Final polled status of the most recent seedReferenceData() ("Seed
  // Facility" button) run.
  const lastSeedResult = ref<SeedingStatusResponse | null>(null)
  // Live state of the run being polled, for the inline status line on the
  // seed card: queued with a worker alive, queued with NO worker (the
  // 2026-11 outage — runs sat in pending for a week), or running.
  const seedPhase = ref<SeedPhase | null>(null)
  const seedWaitingSeconds = ref<number | null>(null)
  // Seeding errors live apart from the page-wide `error` so they render on
  // the seed card instead of hijacking the alert at the top of the page.
  const seedError = ref('')
  // id of the admin currently being provisioned, if any (drives a per-row spinner).
  const provisioningAdminId = ref<number | null>(null)
  // Most recent provisionAdmin() result — carries the one-time temp password.
  const lastAdminProvisionResult = ref<ProvisionAdminResponse | null>(null)
  // Set when provisionAdmin() (or a password reset on an unprovisioned
  // admin) fails because that email/username already has a core-service
  // account — the operator's confirm-or-cancel prompt reads this. Cleared
  // on cancel, on a successful link, or when the dialog closes.
  const pendingCoreAccountLink = ref<{ userId: number; existing: ExistingCoreAccount } | null>(null)
  // true while linkAdmin() is in flight for the account above.
  const linkingAdmin = ref(false)
  // id of the admin currently being edited/saved, if any (drives the dialog's save spinner).
  const updatingAdminId = ref<number | null>(null)
  // Most recent updateAdmin() result, when it included a password reset —
  // carries the one-time credentials, same copy-once contract as provisionAdmin().
  // usableForCoreService: whether that password actually reached core-service
  // — and even then it's a ONE-TIME key there (forced reset on first login),
  // which the panel needs to say explicitly rather than imply otherwise.
  const lastAdminUpdateResult = ref<{ username: string; password: string; usableForCoreService: boolean } | null>(null)
  // true while a new admin is being created (drives the "Add admin" dialog's save spinner).
  const addingAdmin = ref(false)
  // true while a facility is being added (drives the "Add facility" dialog's save spinner).
  const addingFacility = ref(false)
  // id of the admin currently being removed, if any (drives the confirm dialog's spinner).
  const removingAdminId = ref<number | null>(null)
  // Field-level validation errors from the backend (422), keyed by field name.
  const fieldErrors = ref<Record<string, string[]>>({})
  // Organizations already provisioned in core-service, for the register-
  // hospital wizard's "use existing organization" picker.
  const coreOrganizations = ref<CoreOrganization[]>([])
  const loadingCoreOrganizations = ref(false)
  // The v3 systems a hospital can be provisioned into (production + any
  // extra configured on the server) — drives the wizard's "System" picker.
  const v3Targets = ref<V3Target[]>([])

  // "Terminal hospitals" tab: core-service tenants not registered here.
  const terminalItems = ref<TerminalHospital[]>([])
  const loadingTerminal = ref(false)
  const terminalError = ref('')
  // Stacks whose core-service didn't answer — the rest are still listed.
  const terminalUnavailable = ref<string[]>([])

  async function fetchTerminal() {
    loadingTerminal.value = true
    terminalError.value = ''
    terminalUnavailable.value = []
    try {
      const res = await api.listTerminal()
      terminalItems.value = res.data
      terminalUnavailable.value = (res.meta?.unavailable ?? []).map((u) => u.v3_target_label)
    } catch (err: any) {
      terminalError.value = err?.response?.data?.message || 'Failed to load terminal hospitals.'
    } finally {
      loadingTerminal.value = false
    }
  }

  // Bumped on every fetchList() so a slow, stale response (e.g. an earlier
  // search keystroke) can't overwrite the results of a newer request.
  let listRequestId = 0

  // With a release filter: systems that couldn't be asked (labels).
  const listUnavailable = ref<string[]>([])

  async function fetchList(page = 1, perPage = 25, search = '', target = '', release = '') {
    const requestId = ++listRequestId
    loading.value = true
    error.value = ''
    try {
      const res = await api.list({ page, per_page: perPage, search: search.trim() || undefined, target: target || undefined, release: release || undefined })
      if (requestId !== listRequestId) return
      items.value = res.data
      meta.value = res.meta
      listUnavailable.value = (res.meta?.unavailable ?? []).map((u) => u.v3_target_label)
    } catch (err: any) {
      if (requestId !== listRequestId) return
      error.value = err?.response?.data?.message || 'Failed to load hospitals.'
    } finally {
      if (requestId === listRequestId) loading.value = false
    }
  }

  async function fetchOne(id: string) {
    loading.value = true
    error.value = ''
    current.value = null
    try {
      current.value = await api.show(id)
    } catch (err: any) {
      error.value =
        err?.response?.status === 404
          ? 'Hospital not found.'
          : err?.response?.data?.message || 'Failed to load hospital.'
    } finally {
      loading.value = false
    }
  }

  async function fetchCoreOrganizations(target?: string) {
    loadingCoreOrganizations.value = true
    // Organizations belong to one system — never show another system's list
    // while this one loads (or if it fails).
    coreOrganizations.value = []
    try {
      coreOrganizations.value = await api.getCoreOrganizations(target)
    } catch (err: any) {
      error.value = err?.response?.data?.message || 'Failed to load organizations.'
    } finally {
      loadingCoreOrganizations.value = false
    }
  }

  // Releases of every system (see SystemRelease). Loaded once per page.
  const releases = ref<SystemRelease[]>([])
  async function fetchReleases() {
    try {
      releases.value = await api.getReleases()
    } catch {
      releases.value = []
    }
  }

  async function fetchV3Targets() {
    try {
      v3Targets.value = await api.getV3Targets()
    } catch {
      // Not fatal: without the list the wizard just offers the default system.
      v3Targets.value = []
    }
  }

  async function create(payload: CreateHospitalPayload) {
    saving.value = true
    error.value = ''
    fieldErrors.value = {}
    try {
      const res = await api.create(payload)
      lastCreateResult.value = res
      return { success: true as const, data: res }
    } catch (err: any) {
      // Not a failure yet: similar names exist and the user decides. The
      // caller shows them and calls create() again with confirm_similar.
      if (err?.response?.status === 409 && err.response.data?.code === 'SIMILAR_ORGANIZATION_EXISTS') {
        return { success: false as const, similar: (err.response.data.similar_organizations ?? []) as SimilarOrganization[] }
      }
      if (err?.response?.status === 422) {
        fieldErrors.value = err.response.data?.errors || {}
        error.value = err.response.data?.message || 'Please fix the highlighted fields.'
      } else {
        error.value = err?.response?.data?.message || 'Failed to create hospital.'
      }
      return { success: false as const }
    } finally {
      saving.value = false
    }
  }

  async function update(id: string, payload: UpdateHospitalPayload) {
    saving.value = true
    error.value = ''
    fieldErrors.value = {}
    try {
      const res = await api.update(id, payload)
      if (current.value?.id === id) Object.assign(current.value, res.data)
      const inList = items.value.find((h) => h.id === id)
      if (inList) Object.assign(inList, res.data)
      return { success: true as const, data: res }
    } catch (err: any) {
      if (err?.response?.status === 422) {
        fieldErrors.value = err.response.data?.errors || {}
        error.value = err.response.data?.message || 'Please fix the highlighted fields.'
      } else {
        error.value = err?.response?.data?.message || 'Failed to update hospital.'
      }
      return { success: false as const }
    } finally {
      saving.value = false
    }
  }

  async function retryProvisioning(id: string) {
    retrying.value = true
    error.value = ''
    try {
      const res = await api.retryProvisioning(id)
      lastRetryResult.value = res
      if (current.value && current.value.id === id) current.value.core_org_id = res.data.core_org_id
      return { success: true as const, data: res }
    } catch (err: any) {
      error.value =
        err?.response?.status === 409
          ? err.response.data?.message || 'Already provisioned.'
          : err?.response?.data?.message || 'Failed to retry provisioning.'
      return { success: false as const }
    } finally {
      retrying.value = false
    }
  }

  // Seeding a facility runs on the queue and commonly takes well past a
  // minute (core-service destinations/procedures, evaluation-service
  // procedure catalogue, inventory-service product catalogue, each a real
  // network call to a separate service) — polling here instead of awaiting
  // one request is what lets `seeding` stay accurate for however long the
  // run actually takes, rather than the button reporting "Failed" the
  // moment an arbitrary client timeout elapses on a run that's still going.
  // Polls start at 3s and back off ×1.5 to a 15s ceiling — a normal run
  // finishes in ~1.5 min, so early polls stay snappy while a long queue
  // wait doesn't hammer the API (113 polls in 10 min on run 789).
  const SEEDING_POLL_INTERVAL_MS = 3000
  const SEEDING_POLL_MAX_INTERVAL_MS = 15000
  const SEEDING_POLL_TIMEOUT_MS = 10 * 60 * 1000

  // A poll GET can fail for reasons that have nothing to do with the
  // seeding run itself — the 10s axios timeout on a busy moment, a dropped
  // connection, a transient 502 from the proxy. The run underneath keeps
  // going regardless (it executes on the queue worker, independent of
  // whoever is or isn't polling it), so one bad poll is not evidence of
  // failure. Confirmed live: runs 21 and 22 both show status=success,
  // finished within ~1s of being created, on attempts where the UI reported
  // "Failed to seed reference data." — that message was always thrown by
  // the try/catch below reacting to a poll request error, never by the API
  // actually returning status=failed (nothing reached the Laravel log on
  // either occasion). A single throw ending the whole loop turned every
  // transient network hiccup into a false failure on an operation that had
  // already succeeded or was still correctly in progress.
  const SEEDING_POLL_MAX_CONSECUTIVE_ERRORS = 3

  // The run id is kept in sessionStorage per hospital so a page refresh (or
  // coming back to the hospital) re-attaches to the run instead of losing it
  // — re-clicking used to queue another identical job each time.
  const seedRunKey = (orgId: string) => `seeding:run:${orgId}`

  function rememberSeedRun(orgId: string, runId: number) {
    if (typeof window === 'undefined') return
    try { sessionStorage.setItem(seedRunKey(orgId), String(runId)) } catch { /* storage unavailable */ }
  }

  function forgetSeedRun(orgId: string) {
    if (typeof window === 'undefined') return
    try { sessionStorage.removeItem(seedRunKey(orgId)) } catch { /* storage unavailable */ }
  }

  function storedSeedRun(orgId: string): number | null {
    if (typeof window === 'undefined') return null
    try {
      const raw = sessionStorage.getItem(seedRunKey(orgId))
      const runId = raw ? Number(raw) : NaN
      if (Number.isInteger(runId) && runId > 0) return runId
      if (raw) sessionStorage.removeItem(seedRunKey(orgId))
    } catch { /* storage unavailable */ }
    return null
  }

  // Bumped whenever polling starts or the page moves to another hospital;
  // a loop whose token is stale stops, so hospital A's run can never write
  // its result onto hospital B's page.
  let seedPollToken = 0

  function resetSeeding() {
    seedPollToken++
    seeding.value = false
    seedPhase.value = null
    seedWaitingSeconds.value = null
    seedError.value = ''
    lastSeedResult.value = null
  }

  async function pollSeedingRun(orgId: string, runId: number, token: number) {
    const deadline = Date.now() + SEEDING_POLL_TIMEOUT_MS
    let consecutiveErrors = 0
    let interval = SEEDING_POLL_INTERVAL_MS
    const wait = async () => {
      await new Promise((resolve) => setTimeout(resolve, interval))
      interval = Math.min(Math.round(interval * 1.5), SEEDING_POLL_MAX_INTERVAL_MS)
    }

    while (Date.now() < deadline) {
      if (token !== seedPollToken) return { success: false as const, cancelled: true as const }

      let status: SeedingStatusResponse
      try {
        status = await api.getSeedingStatus(orgId, runId)
        consecutiveErrors = 0
      } catch (pollErr: any) {
        // The run is gone (e.g. a stale id from an old session) — stop
        // tracking it rather than reporting a connectivity problem.
        if (pollErr?.response?.status === 404) {
          forgetSeedRun(orgId)
          return { success: false as const, cancelled: true as const }
        }
        consecutiveErrors++
        if (consecutiveErrors >= SEEDING_POLL_MAX_CONSECUTIVE_ERRORS) {
          // Several polls in a row failed to even reach the server — that's
          // a real connectivity problem worth surfacing, distinct from the
          // run's own outcome, which may still be fine.
          throw pollErr
        }
        await wait()
        continue
      }

      if (token !== seedPollToken) return { success: false as const, cancelled: true as const }

      if (status.status === 'success' || status.status === 'failed') {
        forgetSeedRun(orgId)
        seedPhase.value = null
        lastSeedResult.value = status
        if (status.status === 'failed') seedError.value = status.error || 'Seeding failed.'
        return { success: status.status === 'success', data: status }
      }

      seedWaitingSeconds.value = status.waiting_seconds ?? null
      seedPhase.value = status.status === 'running'
        ? 'running'
        // worker_alive is absent on an older API — treat that as "waiting".
        : status.worker_alive === false ? 'no-worker' : 'waiting'

      await wait()
    }

    seedError.value = seedPhase.value === 'no-worker'
      ? 'Seeding has not started: no queue worker is running. Ask ops to check the manage-queue service. The run will be marked failed automatically if no worker picks it up.'
      : 'Seeding is still in progress. Reopen this hospital later to see the result.'
    return { success: false as const }
  }

  async function trackSeedingRun(orgId: string, start: () => Promise<number | null>) {
    const token = ++seedPollToken
    seeding.value = true
    seedError.value = ''
    seedPhase.value = 'waiting'
    seedWaitingSeconds.value = null
    lastSeedResult.value = null
    try {
      const runId = await start()
      if (runId === null) return { success: false as const }
      rememberSeedRun(orgId, runId)
      return await pollSeedingRun(orgId, runId, token)
    } catch (err: any) {
      if (token === seedPollToken) {
        seedError.value = err?.response?.data?.message
          || 'Lost connection while checking seeding status. The run may still finish; reopen this hospital in a moment to check.'
      }
      return { success: false as const }
    } finally {
      if (token === seedPollToken) {
        seeding.value = false
        if (!lastSeedResult.value && !seedError.value) seedPhase.value = null
      }
    }
  }

  // "Seed Facility". If a run is already in flight for this hospital the API
  // returns that run (reused: true) and we simply attach to it.
  function seedReferenceData(id: string) {
    return trackSeedingRun(id, async () => (await api.seedReferenceData(id)).seeding_run_id)
  }

  // Re-attach to a run started earlier in this browser session (page
  // refresh, or navigating away and back). No-op when there is none.
  function resumeSeeding(id: string) {
    const runId = storedSeedRun(id)
    if (runId === null) return Promise.resolve({ success: false as const })
    return trackSeedingRun(id, async () => runId)
  }

  async function provisionAdmin(orgId: string, userId: number) {
    provisioningAdminId.value = userId
    error.value = ''
    pendingCoreAccountLink.value = null
    try {
      const res = await api.provisionAdmin(orgId, userId)
      lastAdminProvisionResult.value = res
      lastAdminUpdateResult.value = null // only one one-time-credentials panel shown at a time
      if (current.value) {
        const admin = current.value.admins.find((a) => a.id === userId)
        if (admin) admin.core_user_id = res.data.core_user_id
      }
      return { success: true as const, data: res }
    } catch (err: any) {
      const existing = err?.response?.data?.existing_core_account
      if (existing) {
        // Don't surface this as a plain error — the confirm-link dialog IS
        // the error handling for this specific failure.
        pendingCoreAccountLink.value = { userId, existing }
      } else {
        error.value = err?.response?.data?.message || 'Failed to provision admin.'
      }
      return { success: false as const }
    } finally {
      provisioningAdminId.value = null
    }
  }

  /** Confirm response to pendingCoreAccountLink: attach the admin to that account. */
  async function linkAdmin(orgId: string) {
    if (!pendingCoreAccountLink.value) return { success: false as const }
    const { userId, existing } = pendingCoreAccountLink.value
    linkingAdmin.value = true
    error.value = ''
    try {
      const res = await api.linkAdmin(orgId, userId, existing.id)
      if (current.value) {
        const admin = current.value.admins.find((a) => a.id === userId)
        if (admin) admin.core_user_id = res.data.core_user_id
      }
      pendingCoreAccountLink.value = null
      return { success: true as const, data: res }
    } catch (err: any) {
      error.value = err?.response?.data?.message || 'Failed to link admin.'
      return { success: false as const }
    } finally {
      linkingAdmin.value = false
    }
  }

  /** Cancel response to pendingCoreAccountLink: dismiss without linking. */
  function cancelCoreAccountLink() {
    pendingCoreAccountLink.value = null
  }

  async function updateAdmin(orgId: string, userId: number, payload: UpdateAdminPayload) {
    updatingAdminId.value = userId
    error.value = ''
    pendingCoreAccountLink.value = null
    try {
      const res = await api.updateAdmin(orgId, userId, payload)
      if (current.value) {
        const index = current.value.admins.findIndex((a) => a.id === userId)
        if (index !== -1) current.value.admins[index] = res.data
      }
      lastAdminProvisionResult.value = null // only one one-time-credentials panel shown at a time
      lastAdminUpdateResult.value = res.password
        ? { username: res.data.username, password: res.password, usableForCoreService: res.password_usable_for_core_service }
        : null
      // A password reset can succeed locally (hmis-manage's own password IS
      // updated — see the notification's doc comment) while still
      // discovering the admin already has a core-service account under this
      // email/username. Offer the link even though the overall call "succeeded".
      if (res.existing_core_account) {
        pendingCoreAccountLink.value = { userId, existing: res.existing_core_account }
      }
      return { success: true as const, notified: res.notified }
    } catch (err: any) {
      error.value = err?.response?.data?.message || 'Failed to update admin.'
      return { success: false as const, notified: false }
    } finally {
      updatingAdminId.value = null
    }
  }

  async function addFacility(orgId: string, payload: HospitalFacilityPayload) {
    addingFacility.value = true
    error.value = ''
    fieldErrors.value = {}
    try {
      const res = await api.addFacility(orgId, payload)
      if (current.value?.id === orgId) current.value.facilities.push(res.data)
      return { success: true as const, data: res }
    } catch (err: any) {
      if (err?.response?.status === 422) {
        fieldErrors.value = err.response.data?.errors || {}
        error.value = err.response.data?.message || 'Please fix the highlighted fields.'
      } else {
        error.value = err?.response?.data?.message || 'Failed to add facility.'
      }
      return { success: false as const }
    } finally {
      addingFacility.value = false
    }
  }

  // Connect this hospital to an organization/facility that already exist in v3.
  const linkingCore = ref(false)
  async function linkCore(orgId: string, payload: LinkCorePayload) {
    linkingCore.value = true
    error.value = ''
    try {
      const res = await api.linkCore(orgId, payload)
      await fetchOne(orgId)
      return { success: true as const, data: res }
    } catch (err: any) {
      const body = err?.response?.data
      error.value = body?.message || 'Failed to connect to core-service.'
      return { success: false as const, code: body?.code as string | undefined, coreFacilityName: body?.core_facility_name as string | undefined, message: error.value }
    } finally {
      linkingCore.value = false
    }
  }

  const provisioningFacilityId = ref<string | null>(null)
  async function provisionFacility(orgId: string, facilityId: string) {
    provisioningFacilityId.value = facilityId
    error.value = ''
    try {
      const res = await api.provisionFacility(orgId, facilityId)
      if (current.value) {
        const i = current.value.facilities.findIndex((f) => f.id === facilityId)
        if (i !== -1) current.value.facilities[i] = res.data
      }
      return { success: true as const, data: res }
    } catch (err: any) {
      error.value = err?.response?.data?.message || 'Failed to provision facility.'
      return { success: false as const }
    } finally {
      provisioningFacilityId.value = null
    }
  }

  async function addAdmin(orgId: string, payload: CreateAdminPayload) {
    addingAdmin.value = true
    error.value = ''
    try {
      const res = await api.addAdmin(orgId, payload)
      if (current.value) current.value.admins.push(res.data)
      return { success: true as const, data: res }
    } catch (err: any) {
      error.value = err?.response?.data?.message || 'Failed to add admin.'
      return { success: false as const }
    } finally {
      addingAdmin.value = false
    }
  }

  async function removeAdmin(orgId: string, userId: number) {
    removingAdminId.value = userId
    error.value = ''
    try {
      const res = await api.removeAdmin(orgId, userId)
      if (current.value) current.value.admins = current.value.admins.filter((a) => a.id !== userId)
      return { success: true as const, coreDeactivated: res.core_deactivated }
    } catch (err: any) {
      error.value = err?.response?.data?.message || 'Failed to remove admin.'
      return { success: false as const, coreDeactivated: false }
    } finally {
      removingAdminId.value = null
    }
  }

  // Hospitals are never deleted — deactivating archives them (status ARCHIVED)
  // so they can be reactivated later with everything intact.
  async function setActive(id: string, active: boolean) {
    togglingStatus.value = true
    error.value = ''
    try {
      const res = await api.update(id, { status: active ? 'ACTIVE' : 'ARCHIVED' })
      if (current.value?.id === id) Object.assign(current.value, res.data)
      const inList = items.value.find((h) => h.id === id)
      if (inList) Object.assign(inList, res.data)
      return { success: true as const }
    } catch (err: any) {
      const action = active ? 'reactivate' : 'deactivate'
      error.value =
        err?.response?.status === 403
          ? err.response.data?.message || `You do not have permission to ${action} this hospital.`
          : err?.response?.data?.message || `Failed to ${action} hospital.`
      return { success: false as const }
    } finally {
      togglingStatus.value = false
    }
  }

  return {
    items, meta, current, loading, error, saving, retrying, togglingStatus, fieldErrors,
    provisioningAdminId, lastAdminProvisionResult, updatingAdminId, lastAdminUpdateResult, addingAdmin, addingFacility, linkingCore, provisioningFacilityId, removingAdminId,
    pendingCoreAccountLink, linkingAdmin,
    lastCreateResult, lastRetryResult, seeding, lastSeedResult, seedPhase, seedWaitingSeconds, seedError,
    coreOrganizations, loadingCoreOrganizations, v3Targets, releases, fetchReleases,
    terminalItems, loadingTerminal, terminalError, terminalUnavailable, fetchTerminal,
    listUnavailable, fetchList, fetchOne, create, update, retryProvisioning, seedReferenceData, resumeSeeding, resetSeeding, provisionAdmin, linkAdmin, cancelCoreAccountLink, updateAdmin, addAdmin, addFacility, provisionFacility, linkCore, removeAdmin, setActive,
    fetchCoreOrganizations, fetchV3Targets,
  }
})
