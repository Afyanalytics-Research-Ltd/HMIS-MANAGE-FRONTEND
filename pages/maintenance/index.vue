<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useNuxtApp } from '#app'
import {
  useMaintenanceApi,
  type MaintenanceMode,
  type MaintenancePhase,
  type MaintenanceWindow,
} from '@/composables/useMaintenanceApi'

/**
 * System maintenance control.
 *
 * This screen replaces a developer editing maintenance.json on every frontend
 * server and redeploying. What is saved here is served to every HMIS frontend
 * by the public /api/v1/maintenance endpoint and acted on by open tabs within
 * a minute — so a full window takes the hospital system offline for everyone
 * but a bypassing superadmin. The end time shown under the minutes in the
 * dialog exists to make that unambiguous before anything is saved.
 *
 * Every time is East Africa Time. The control plane's clock drives the
 * countdown, so a wrong device clock cannot mislead the operator.
 */
definePageMeta({ title: 'System Maintenance' })

const api = useMaintenanceApi()
const { $showToast } = useNuxtApp()

const ZONE = 'Africa/Nairobi'
const MINUTE = 60_000

const loading = ref(false)
const saving = ref(false)
const acting = ref(false)
const current = ref<MaintenanceWindow | null>(null)
const history = ref<MaintenanceWindow[]>([])

/** Device clock corrected to the control plane's, as the HMIS frontend does. */
const serverOffsetMs = ref(0)
const now = ref(Date.now())
let clockTimer: ReturnType<typeof setInterval> | undefined
let pollTimer: ReturnType<typeof setInterval> | undefined

// ── Time helpers. The operator types EAT; the API speaks ISO with +03:00. ──

/** 'YYYY-MM-DDTHH:mm' from a <input type="datetime-local">, read as EAT. */
const localToIso = (local: string) => `${local.slice(0, 16)}:00+03:00`

/** The inverse: an instant rendered as the datetime-local value for EAT. */
function isoToLocal(iso: string | Date): string {
  const d = iso instanceof Date ? iso : new Date(iso)
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d).reduce<Record<string, string>>((a, x) => (a[x.type] = x.value, a), {})
  return `${p.year}-${p.month}-${p.day}T${p.hour === '24' ? '00' : p.hour}:${p.minute}`
}

const fmtDateTime = (iso: string | null) =>
  iso
    ? new Intl.DateTimeFormat('en-GB', {
        timeZone: ZONE, weekday: 'short', day: 'numeric', month: 'short',
        hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(new Date(iso)).replace(',', '')
    : '—'

const fmtTime = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : '—'

function humanDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / MINUTE))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h && m) return `${h}h ${m}m`
  if (h) return `${h}h`
  return `${m}m`
}

// ── Live phase, recomputed every second (mirrors the HMIS state machine) ───

function phaseOf(w: MaintenanceWindow | null, at: number): MaintenancePhase {
  if (!w || w.cancelledAt) return 'normal'
  const start = Date.parse(w.start)
  const end = Date.parse(w.end)
  const noticeEnd = end + w.noticeAfterMinutes * MINUTE
  if (at < start) return 'notice'
  if (at < end) return 'lock'
  if (at < noticeEnd) return 'completed'
  return 'normal'
}

const phase = computed(() => phaseOf(current.value, now.value))
const isRunning = computed(() => phase.value === 'lock')
const isScheduled = computed(() => phase.value === 'notice')

const status = computed(() => {
  const w = current.value
  if (!w || phase.value === 'normal') {
    return { label: 'Normal operation', color: 'success', icon: 'mdi-check-circle-outline' }
  }
  if (phase.value === 'notice') {
    return { label: 'Scheduled — users are being warned', color: 'info', icon: 'mdi-clock-outline' }
  }
  if (phase.value === 'completed') {
    return { label: 'Finished — showing the completion notice', color: 'success', icon: 'mdi-check-decagram-outline' }
  }
  return w.mode === 'full'
    ? { label: 'IN PROGRESS — system locked', color: 'error', icon: 'mdi-lock-outline' }
    : { label: 'IN PROGRESS — partial (banner only)', color: 'warning', icon: 'mdi-alert-outline' }
})

/** Time to the next thing that changes for users, counted on the server clock. */
const countdown = computed(() => {
  const w = current.value
  if (!w) return null
  const start = Date.parse(w.start)
  const end = Date.parse(w.end)
  const noticeEnd = end + w.noticeAfterMinutes * MINUTE
  if (now.value < start) return { verb: 'Locks in', text: humanDuration(start - now.value) }
  if (now.value < end) return { verb: 'Lifts in', text: humanDuration(end - now.value) }
  if (now.value < noticeEnd) return { verb: 'Notice clears in', text: humanDuration(noticeEnd - now.value) }
  return null
})

// ── Loading ───────────────────────────────────────────────────────────────

/**
 * @param background true for the 30s refresh, which must stay quiet: it has no
 *   user behind it, so a toast per failure becomes a toast storm.
 */
async function load(background = false) {
  if (!background) loading.value = true
  try {
    const state = await api.state()
    current.value = state.current
    history.value = state.history
    serverOffsetMs.value = Date.parse(state.serverNow) - Date.now()
    now.value = Date.now() + serverOffsetMs.value
  } catch (e: any) {
    const status = e?.response?.status
    // The session is gone (or this account lost the role). Re-polling a dead
    // token just fills the console with 401s and cannot recover on its own —
    // the app's own auth handling deals with the session.
    if (background && (status === 401 || status === 403)) {
      clearInterval(pollTimer)
      pollTimer = undefined
      return
    }
    if (!background) $showToast(e?.response?.data?.message || 'Could not load the maintenance state.')
  } finally {
    if (!background) loading.value = false
  }
}

onMounted(() => {
  load()
  clockTimer = setInterval(() => { now.value = Date.now() + serverOffsetMs.value }, 1000)
  // Another admin may have changed things; keep this screen honest.
  pollTimer = setInterval(() => load(true), 30_000)
})
onBeforeUnmount(() => { clearInterval(clockTimer); clearInterval(pollTimer) })

// ── The dialog ────────────────────────────────────────────────────────────

/** Longest window the dialog accepts: a week. */
const MAX_MINUTES = 7 * 24 * 60

/**
 * What users read when no message is typed: the HMIS's own text for each mode
 * (MaintenanceLockout.vue and MaintenanceStatusBar.vue). Shown as the placeholder.
 */
const STATIC_MESSAGE = {
  full: 'The system is undergoing technical maintenance and is not accessible during this window. We apologize for any inconvenience and thank you for your patience.',
  partial: 'Some features may be slow or briefly unavailable.',
} as const

const dialog = ref(false)
/** The window being edited; null while a new one is being made. */
const editing = ref<MaintenanceWindow | null>(null)
const editingId = computed(() => editing.value?.id ?? null)
/** A running window keeps its start. */
const editingRunning = computed(() => !!editing.value && phaseOf(editing.value, now.value) === 'lock')
const formError = ref('')
/** How long users see "upgrade complete"; 30 for a new window, kept as it is when one is edited. */
const noticeAfterMinutes = ref(30)
/** The earliest start a new window may be given, read when the dialog opens. */
const minStart = ref('')

const form = reactive({
  mode: 'full' as MaintenanceMode,
  startNow: true,
  startAt: '',
  durationMinutes: 120 as number | string,
  message: '',
  allowSuperadminBypass: true,
})

const dialogTitle = computed(() =>
  editingId.value === null
    ? (form.startNow ? 'Activate maintenance now' : 'Schedule a maintenance window')
    : (editingRunning.value ? 'Change the running window' : 'Edit the scheduled window'),
)

const startIso = computed(() => {
  if (editingId.value === null && form.startNow) return new Date(now.value).toISOString()
  if (editing.value && editingRunning.value) return editing.value.start
  return form.startAt ? localToIso(form.startAt) : ''
})

/** The minutes typed, or 0 when that is not a whole number of minutes in range. */
const minutes = computed(() => {
  const m = Number(form.durationMinutes)
  return form.durationMinutes !== '' && Number.isInteger(m) && m >= 1 && m <= MAX_MINUTES ? m : 0
})

/** The end follows from the start and the minutes. */
const endIso = computed(() =>
  startIso.value && minutes.value ? new Date(Date.parse(startIso.value) + minutes.value * MINUTE).toISOString() : '',
)

const startError = computed(() => {
  if (editing.value ? editingRunning.value : form.startNow) return ''
  if (!form.startAt) return 'Pick when it starts.'
  return Date.parse(localToIso(form.startAt)) < now.value ? 'That time has already passed.' : ''
})

const durationError = computed(() => (minutes.value ? '' : 'Enter the number of minutes.'))

/** Only a running window can end in the past: its start is already behind it. */
const endError = computed(() =>
  editingRunning.value && endIso.value && Date.parse(endIso.value) <= now.value
    ? 'That end has already passed. Use End maintenance now.'
    : '',
)

const canSave = computed(() => !!startIso.value && !!endIso.value && !startError.value && !durationError.value && !endError.value)

function openCreate(startNow: boolean) {
  editing.value = null
  formError.value = ''
  noticeAfterMinutes.value = 30
  minStart.value = isoToLocal(new Date(now.value))
  Object.assign(form, {
    mode: 'full',
    startNow,
    startAt: isoToLocal(new Date(now.value + 60 * MINUTE)),
    durationMinutes: 120,
    message: '',
    allowSuperadminBypass: true,
  })
  dialog.value = true
}

function openEdit(w: MaintenanceWindow) {
  editing.value = w
  formError.value = ''
  noticeAfterMinutes.value = w.noticeAfterMinutes
  minStart.value = isoToLocal(new Date(now.value))
  Object.assign(form, {
    mode: w.mode,
    startNow: false,
    startAt: isoToLocal(w.start),
    durationMinutes: Math.round((Date.parse(w.end) - Date.parse(w.start)) / MINUTE),
    message: w.message ?? '',
    allowSuperadminBypass: w.allowSuperadminBypass,
  })
  dialog.value = true
}

async function save() {
  formError.value = ''
  if (!canSave.value) {
    formError.value = startError.value || durationError.value || endError.value || 'Set when the window starts and how long it lasts.'
    return
  }

  saving.value = true
  try {
    // Both times as UTC instants (Z). The console used to send +03:00 for a typed start and Z for the end, and an
    // older Manage stores a time's own digits without converting them.
    const payload = {
      mode: form.mode,
      starts_at: new Date(startIso.value).toISOString(),
      ends_at: new Date(endIso.value).toISOString(),
      notice_after_minutes: noticeAfterMinutes.value,
      message: form.message.trim() || null,
      allow_superadmin_bypass: form.allowSuperadminBypass,
    }

    if (editingId.value === null) {
      await api.create(payload)
      $showToast(form.startNow ? 'Maintenance is now active.' : 'Maintenance window scheduled.')
    } else {
      // A running window keeps its start; sending it back would be refused.
      const { starts_at, ...rest } = payload
      await api.update(editingId.value, editingRunning.value ? rest : payload)
      $showToast('Maintenance window updated.')
    }
    dialog.value = false
    await load()
  } catch (e: any) {
    formError.value = e?.response?.data?.message
      || Object.values(e?.response?.data?.errors ?? {}).flat()[0]
      || 'Could not save the window.'
  } finally {
    saving.value = false
  }
}

// ── End / cancel ──────────────────────────────────────────────────────────

const confirm = reactive({ open: false, kind: '' as 'end' | 'cancel' | '', target: null as MaintenanceWindow | null })

function askEnd(w: MaintenanceWindow | null = current.value) {
  if (!w) return
  confirm.kind = 'end'; confirm.target = w; confirm.open = true
}
function askCancel(w: MaintenanceWindow | null = current.value) {
  if (!w) return
  confirm.kind = 'cancel'; confirm.target = w; confirm.open = true
}

async function runConfirmed() {
  const w = confirm.target
  if (!w) return
  acting.value = true
  try {
    if (confirm.kind === 'end') {
      await api.endNow(w.id)
      $showToast('Maintenance ended. Users are seeing the completion notice.')
    } else {
      await api.cancel(w.id)
      $showToast('Maintenance window cancelled.')
    }
    confirm.open = false
    await load()
  } catch (e: any) {
    $showToast(e?.response?.data?.message || 'That did not work.')
  } finally {
    acting.value = false
  }
}

// ── History table ─────────────────────────────────────────────────────────

const headers = [
  { title: 'Window', key: 'start', sortable: false },
  { title: 'Mode', key: 'mode', sortable: false },
  { title: 'Length', key: 'length', sortable: false },
  { title: 'Outcome', key: 'outcome', sortable: false },
  { title: '', key: 'actions', sortable: false, align: 'end' as const },
]

/** What a line may do, by where its window is in its life. */
const rowPhase = (w: MaintenanceWindow) => (w.cancelledAt ? 'normal' : phaseOf(w, now.value))
const canEdit = (w: MaintenanceWindow) => ['notice', 'lock'].includes(rowPhase(w))

const viewing = ref<MaintenanceWindow | null>(null)
const viewOpen = computed({ get: () => !!viewing.value, set: (v) => { if (!v) viewing.value = null } })

function outcomeOf(w: MaintenanceWindow) {
  if (w.cancelledAt) return { label: 'Cancelled', color: 'grey' }
  const at = now.value
  const p = phaseOf(w, at)
  if (p === 'lock') return { label: 'Running', color: 'error' }
  if (p === 'notice') return { label: 'Scheduled', color: 'info' }
  return { label: 'Completed', color: 'success' }
}
</script>

<template>
  <div>
    <div class="d-flex flex-wrap align-center justify-space-between mb-6 ga-3">
      <div>
        <h2 class="text-h4 font-weight-semibold">System Maintenance</h2>
        <p class="textSecondary mb-0">
          Take the hospital system offline for planned work, or warn users while it stays up.
          Changes reach every open session within a minute — no deploy needed.
        </p>
      </div>
    </div>

    <!-- ── Status ─────────────────────────────────────────────────────── -->
    <v-card rounded="lg" elevation="10" class="mb-6">
      <v-card-text class="pa-6">
        <div class="d-flex flex-wrap align-center ga-3 mb-4">
          <v-chip :color="status.color" variant="tonal" label size="large" :prepend-icon="status.icon">
            {{ status.label }}
          </v-chip>
          <v-chip v-if="countdown" color="grey" variant="tonal" label size="large">
            {{ countdown.verb }} {{ countdown.text }}
          </v-chip>
          <v-progress-circular v-if="loading" indeterminate size="20" width="2" color="primary" />
        </div>

        <div v-if="current && phase !== 'normal'" class="mb-4">
          <div class="text-body-1 font-weight-medium">
            {{ fmtDateTime(current.start) }} → {{ fmtTime(current.end) }} EAT
            <span class="textSecondary">({{ humanDuration(Date.parse(current.end) - Date.parse(current.start)) }})</span>
          </div>
          <p v-if="current.message" class="textSecondary mb-1 mt-1">“{{ current.message }}”</p>
          <p class="textSecondary text-body-2 mb-0">
            <template v-if="current.mode === 'full'">
              Full lockout.
              <template v-if="current.allowSuperadminBypass">Superadmins can still get in.</template>
              <template v-else>Nobody can get in, superadmins included.</template>
            </template>
            <template v-else>Partial — everyone keeps working behind a warning banner.</template>
          </p>
        </div>

        <p v-else class="textSecondary mb-4">
          No maintenance window is scheduled. The HMIS is running normally.
        </p>

        <div class="d-flex flex-wrap ga-3">
          <template v-if="isRunning">
            <v-btn color="success" variant="flat" prepend-icon="mdi-check" @click="askEnd()">
              End maintenance now
            </v-btn>
            <v-btn color="primary" variant="tonal" prepend-icon="mdi-clock-plus-outline" @click="current && openEdit(current)">
              Extend or change
            </v-btn>
          </template>

          <template v-else-if="isScheduled">
            <v-btn color="primary" variant="tonal" prepend-icon="mdi-pencil" @click="current && openEdit(current)">
              Edit the window
            </v-btn>
            <v-btn color="error" variant="text" prepend-icon="mdi-cancel" @click="askCancel()">
              Cancel it
            </v-btn>
          </template>

          <v-btn v-else-if="phase === 'completed'" variant="text" prepend-icon="mdi-close" :loading="acting" @click="askCancel()">
            Clear the completion notice
          </v-btn>

          <v-btn v-if="!isRunning" color="error" variant="flat" prepend-icon="mdi-power" @click="openCreate(true)">
            Activate maintenance now
          </v-btn>
          <v-btn color="primary" variant="tonal" prepend-icon="mdi-calendar-clock" @click="openCreate(false)">
            Schedule a window
          </v-btn>
        </div>
      </v-card-text>
    </v-card>

    <!-- ── History ────────────────────────────────────────────────────── -->
    <v-card rounded="lg" elevation="10">
      <v-card-title class="text-h6 pt-5 px-5">Windows</v-card-title>
      <v-data-table :headers="headers" :items="history" :loading="loading" density="comfortable">
        <template #item.start="{ item }">
          <div class="font-weight-medium">{{ fmtDateTime(item.start) }}</div>
          <span class="text-caption textSecondary">to {{ fmtTime(item.end) }} EAT</span>
        </template>
        <template #item.mode="{ item }">
          <v-chip size="small" :color="item.mode === 'full' ? 'error' : 'warning'" variant="tonal" label>
            {{ item.mode === 'full' ? 'Full lockout' : 'Partial' }}
          </v-chip>
        </template>
        <template #item.length="{ item }">
          {{ humanDuration(Date.parse(item.end) - Date.parse(item.start)) }}
        </template>
        <template #item.outcome="{ item }">
          <v-chip size="small" :color="outcomeOf(item).color" variant="tonal" label>
            {{ outcomeOf(item).label }}
          </v-chip>
        </template>
        <template #item.actions="{ item }">
          <div class="d-flex justify-end ga-1">
            <v-btn icon="mdi-eye-outline" size="small" variant="text" title="View" aria-label="View" @click="viewing = item" />
            <v-btn v-if="canEdit(item)" icon="mdi-pencil-outline" size="small" variant="text" title="Edit" aria-label="Edit" @click="openEdit(item)" />
            <v-btn
              v-if="rowPhase(item) === 'lock'"
              icon="mdi-stop-circle-outline" size="small" variant="text" color="success"
              title="End now" aria-label="End now" @click="askEnd(item)"
            />
            <v-btn
              v-if="rowPhase(item) === 'notice' || rowPhase(item) === 'completed'"
              icon="mdi-cancel" size="small" variant="text" color="error"
              :title="rowPhase(item) === 'completed' ? 'Clear the completion notice' : 'Cancel'"
              :aria-label="rowPhase(item) === 'completed' ? 'Clear the completion notice' : 'Cancel'"
              @click="askCancel(item)"
            />
          </div>
        </template>
        <template #no-data>
          <div class="pa-10 text-center">
            <v-avatar color="primary" variant="tonal" size="64" class="mb-3">
              <v-icon icon="mdi-wrench-outline" size="34" />
            </v-avatar>
            <h3 class="text-h6 mb-1">No maintenance yet</h3>
            <p class="textSecondary">Windows you schedule will be listed here.</p>
          </div>
        </template>
      </v-data-table>
    </v-card>

    <!-- ── Create / edit ──────────────────────────────────────────────── -->
    <v-dialog v-model="dialog" max-width="620" scrollable>
      <v-card rounded="lg">
        <v-card-title class="text-h6 pt-5 px-5">{{ dialogTitle }}</v-card-title>
        <v-card-text class="px-5">
          <!-- Mode -->
          <div class="text-subtitle-2 mb-2">What happens to users</div>
          <v-btn-toggle v-model="form.mode" mandatory divided variant="outlined" class="mb-5 w-100">
            <v-btn value="full" class="flex-grow-1" prepend-icon="mdi-lock-outline">Full lockout</v-btn>
            <v-btn value="partial" class="flex-grow-1" prepend-icon="mdi-alert-outline">Partial (banner only)</v-btn>
          </v-btn-toggle>

          <!-- Start -->
          <div class="text-subtitle-2 mb-2">Starts</div>
          <v-radio-group v-if="!editing" v-model="form.startNow" inline density="compact" hide-details class="mb-2">
            <v-radio :value="true" label="Now" />
            <v-radio :value="false" label="At a set time" />
          </v-radio-group>
          <v-text-field
            v-if="editing ? !editingRunning : !form.startNow"
            v-model="form.startAt"
            type="datetime-local"
            :min="minStart"
            variant="outlined"
            density="compact"
            hint="East Africa Time"
            persistent-hint
            :error-messages="startError"
            class="mb-4"
          />
          <p v-else-if="editing && editingRunning" class="textSecondary text-body-2 mb-4">
            Started {{ fmtDateTime(editing.start) }} EAT — a running window's start cannot be moved.
          </p>

          <!-- Duration: minutes in, the end time comes out -->
          <v-text-field
            v-model.number="form.durationMinutes"
            type="number" min="1" :max="MAX_MINUTES"
            label="Lasts"
            suffix="minutes"
            variant="outlined" density="compact"
            :hint="endIso ? `Ends ${fmtDateTime(endIso)} EAT` : ''"
            persistent-hint
            :error-messages="durationError || endError"
            class="mb-4"
          />

          <v-textarea
            v-model="form.message"
            label="Message to users (optional)"
            :placeholder="STATIC_MESSAGE[form.mode]" persistent-placeholder
            variant="outlined" density="compact" rows="3" counter="500" maxlength="500"
          />
          <v-checkbox
            v-if="form.mode === 'full'"
            v-model="form.allowSuperadminBypass"
            density="compact" hide-details
            label="Let superadmins keep working during the lockout"
          />
          <p v-if="form.mode === 'full' && !form.allowSuperadminBypass" class="text-body-2 text-error mb-0 mt-1">
            Nobody will be able to reach the HMIS, including you.
          </p>

          <v-alert v-if="formError" type="error" variant="tonal" density="compact" class="mt-4">
            {{ formError }}
          </v-alert>
        </v-card-text>
        <v-card-actions class="px-5 pb-5">
          <v-spacer />
          <v-btn variant="text" :disabled="saving" @click="dialog = false">Cancel</v-btn>
          <v-btn
            :color="form.mode === 'full' ? 'error' : 'warning'"
            variant="flat" :loading="saving" :disabled="!canSave" @click="save"
          >
            {{ editingId === null ? (form.startNow ? 'Activate now' : 'Schedule') : 'Save changes' }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- ── View ───────────────────────────────────────────────────────── -->
    <v-dialog v-model="viewOpen" max-width="480">
      <v-card v-if="viewing" rounded="lg">
        <v-card-title class="text-h6 pt-5 px-5 d-flex align-center ga-3">
          Maintenance window
          <v-chip size="small" :color="outcomeOf(viewing).color" variant="tonal" label>{{ outcomeOf(viewing).label }}</v-chip>
        </v-card-title>
        <v-card-text class="px-5 text-body-2">
          <div class="mb-3">
            <div class="font-weight-medium text-body-1">
              {{ fmtDateTime(viewing.start) }} → {{ fmtTime(viewing.end) }} EAT
              <span class="textSecondary">({{ humanDuration(Date.parse(viewing.end) - Date.parse(viewing.start)) }})</span>
            </div>
          </div>
          <div class="mb-2">
            <template v-if="viewing.mode === 'full'">
              Full lockout.
              <template v-if="viewing.allowSuperadminBypass">Superadmins can still get in.</template>
              <template v-else>Nobody can get in, superadmins included.</template>
            </template>
            <template v-else>Partial: everyone keeps working behind a warning banner.</template>
          </div>
          <div class="mb-2">Message: {{ viewing.message ? `“${viewing.message}”` : 'the standard text' }}</div>
          <div class="mb-2">“Upgrade complete” notice: {{ viewing.noticeAfterMinutes }} minutes after it ends.</div>
          <div v-if="viewing.cancelledAt" class="mb-2">Cancelled {{ fmtDateTime(viewing.cancelledAt) }} EAT.</div>
          <div class="textSecondary">Created {{ fmtDateTime(viewing.createdAt) }} EAT</div>
        </v-card-text>
        <v-card-actions class="px-5 pb-5">
          <v-spacer />
          <v-btn variant="text" @click="viewing = null">Close</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- ── Confirm end / cancel ───────────────────────────────────────── -->
    <v-dialog v-model="confirm.open" max-width="460">
      <v-card rounded="lg">
        <v-card-title class="text-h6 pt-5 px-5">
          {{ confirm.kind === 'end' ? 'End maintenance now?' : 'Cancel this window?' }}
        </v-card-title>
        <v-card-text class="px-5 textSecondary">
          <template v-if="confirm.kind === 'end'">
            The HMIS comes back for everyone within a minute, and users see a
            “system upgrade complete” notice for {{ confirm.target?.noticeAfterMinutes ?? 30 }} minutes.
          </template>
          <template v-else>
            The window disappears. Users stop seeing the advance notice straight away.
          </template>
        </v-card-text>
        <v-card-actions class="px-5 pb-5">
          <v-spacer />
          <v-btn variant="text" :disabled="acting" @click="confirm.open = false">Keep it</v-btn>
          <v-btn
            :color="confirm.kind === 'end' ? 'success' : 'error'"
            variant="flat" :loading="acting" @click="runConfirmed"
          >
            {{ confirm.kind === 'end' ? 'End now' : 'Cancel window' }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.ga-3 { gap: 12px; }
</style>
