<script setup lang="ts">
/**
 * Condivisione archivi coppia/famiglia Zero-Knowledge (ECDH P-256, PKT-25.9):
 * - Elenco e accettazione/rifiuto inviti ricevuti
 * - Creazione nuovo archivio condiviso
 * - Invito membro con verifica preventiva Safety Fingerprint (`SHA-256(publicKey)`)
 * - Rimozione membro con rotazione atomica `key_version + 1` (*forward secrecy*)
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useFormat } from '@/i18n'
import type { ReceivedVaultInvite, VaultMembersResponse } from '@/services/auth/api'
import { computeSafetyFingerprint, normalizeUsername } from '@/services/authCrypto'
import { useAuthStore, UnverifiedMemberKeysError } from '@/stores/auth'
import { useSyncStore } from '@/stores/sync'
import { useUiStore } from '@/stores/ui'
import { mapAccountError } from '@/utils/authUi'

const { t, locale } = useFormat()
const router = useRouter()
const auth = useAuthStore()
const sync = useSyncStore()
const ui = useUiStore()

const busy = ref(false)
const unlockPassword = ref('')
const showUnlockPass = ref(false)
const unlockError = ref('')
const pendingInvites = ref<ReceivedVaultInvite[]>([])
const loadingInvites = ref(false)
const invitesError = ref('')

const newVaultName = ref('')
const createError = ref('')

const selectedSharedId = ref('')
const membersData = ref<VaultMembersResponse | null>(null)
const memberFingerprints = ref<Record<string, string>>({})
const loadingMembers = ref(false)
const membersError = ref('')

const inviteUsername = ref('')
const inviteError = ref('')
const verifiedCandidate = ref<{
  userId: string
  username: string
  publicKey: string
  fingerprint: string
} | null>(null)

const sharedVaults = computed(() => auth.accountVaults.filter((v) => v.kind === 'shared'))
const activeSharedVault = computed(
  () => sharedVaults.value.find((v) => v.id === selectedSharedId.value) ?? sharedVaults.value[0] ?? null,
)
const isSelectedOwner = computed(() => activeSharedVault.value?.role === 'owner')

watch(
  sharedVaults,
  (list) => {
    if (!list.length) {
      selectedSharedId.value = ''
      membersData.value = null
      return
    }
    if (!list.some((v) => v.id === selectedSharedId.value)) {
      const preferred = list.find((v) => v.id === auth.activeVaultId) ?? list[0]!
      selectedSharedId.value = preferred.id
    }
  },
  { immediate: true },
)

watch(selectedSharedId, (id) => {
  verifiedCandidate.value = null
  inviteError.value = ''
  if (id && auth.isAuthenticated) {
    void loadMembers(id)
  }
})

watch(inviteUsername, () => {
  verifiedCandidate.value = null
  inviteError.value = ''
})

async function refreshPendingInvites() {
  if (!auth.isAuthenticated) return
  loadingInvites.value = true
  invitesError.value = ''
  try {
    pendingInvites.value = await auth.listPendingVaultInvites()
  } catch (e) {
    invitesError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    loadingInvites.value = false
  }
}

async function loadMembers(vaultId = selectedSharedId.value) {
  if (!vaultId || !auth.isAuthenticated) return
  loadingMembers.value = true
  membersError.value = ''
  try {
    const res = await auth.listVaultMembers(vaultId)
    membersData.value = res
    const fps: Record<string, string> = {}
    for (const m of res.members) {
      try {
        fps[m.userId] = await computeSafetyFingerprint(m.publicKey)
      } catch {
        fps[m.userId] = ''
      }
    }
    memberFingerprints.value = fps
  } catch (e) {
    membersError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    loadingMembers.value = false
  }
}

onMounted(async () => {
  if (!auth.isAuthenticated) return
  await auth.refreshVaults().catch(() => {})
  void refreshPendingInvites()
  if (selectedSharedId.value) {
    void loadMembers(selectedSharedId.value)
  }
})

onBeforeUnmount(() => {
  unlockPassword.value = ''
})

async function handleUnlockMasterKey() {
  if (!unlockPassword.value || busy.value) return
  busy.value = true
  unlockError.value = ''
  try {
    await auth.unlockMasterKey(unlockPassword.value)
    unlockPassword.value = ''
    showUnlockPass.value = false
    invitesError.value = ''
    createError.value = ''
    membersError.value = ''
    inviteError.value = ''
    ui.toast(t('vaults.unlockSuccessToast'))
    if (sync.pendingChoice) {
      void router.push('/impostazioni/sincronizzazione')
    }
  } catch (e) {
    unlockError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleCreateSharedVault() {
  const cleanName = newVaultName.value.trim()
  if (!cleanName || busy.value) return
  busy.value = true
  createError.value = ''
  try {
    const created = await auth.createSharedVault(cleanName)
    newVaultName.value = ''
    selectedSharedId.value = created.id
    await auth.switchVault(created.id, locale.value)
    await loadMembers(created.id)
    ui.toast(t('vaults.createdToast', { name: created.name }))
  } catch (e) {
    createError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleAcceptInvite(inv: ReceivedVaultInvite) {
  if (busy.value) return
  busy.value = true
  invitesError.value = ''
  try {
    const accepted = await auth.acceptVaultInvite(inv)
    pendingInvites.value = pendingInvites.value.filter((i) => i.id !== inv.id)
    selectedSharedId.value = accepted.id
    await auth.switchVault(accepted.id, locale.value)
    await loadMembers(accepted.id)
    ui.toast(t('vaults.inviteAcceptedToast', { name: accepted.name }))
  } catch (e) {
    invitesError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleDeclineInvite(inv: ReceivedVaultInvite) {
  if (busy.value) return
  busy.value = true
  invitesError.value = ''
  try {
    await auth.declineVaultInvite(inv.vaultId, inv.id)
    pendingInvites.value = pendingInvites.value.filter((i) => i.id !== inv.id)
    ui.toast(t('vaults.inviteDeclinedToast'))
  } catch (e) {
    invitesError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleVerifyRecipient() {
  const clean = normalizeUsername(inviteUsername.value)
  if (!clean || busy.value) return
  busy.value = true
  inviteError.value = ''
  verifiedCandidate.value = null
  try {
    verifiedCandidate.value = await auth.getShareFingerprintForUser(clean)
  } catch (e) {
    inviteError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleSendInvite() {
  if (!verifiedCandidate.value || !activeSharedVault.value || busy.value) return
  busy.value = true
  inviteError.value = ''
  try {
    const targetUsername = verifiedCandidate.value.username
    await auth.inviteUserToVault(activeSharedVault.value.id, verifiedCandidate.value)
    verifiedCandidate.value = null
    inviteUsername.value = ''
    await loadMembers(activeSharedVault.value.id)
    ui.toast(t('vaults.inviteSentToast', { user: `@${targetUsername}` }))
  } catch (e) {
    inviteError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleRevokeOutgoingInvite(inviteId: string) {
  if (!activeSharedVault.value || busy.value) return
  busy.value = true
  membersError.value = ''
  try {
    await auth.revokeVaultInvite(activeSharedVault.value.id, inviteId)
    await loadMembers(activeSharedVault.value.id)
    ui.toast(t('vaults.inviteRevokedToast'))
  } catch (e) {
    membersError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleRemoveMember(userId: string, username: string) {
  if (!activeSharedVault.value || busy.value) return
  const ok = await ui.confirm({
    title: t('vaults.removeMemberConfirmTitle'),
    message: t('vaults.removeMemberConfirmText', { user: `@${username}` }),
    confirmLabel: t('vaults.removeMemberButton'),
  })
  if (!ok) return
  busy.value = true
  membersError.value = ''
  try {
    const vaultId = activeSharedVault.value.id
    try {
      await auth.removeMemberAndRotateVaultKey(vaultId, userId)
    } catch (e) {
      if (!(e instanceof UnverifiedMemberKeysError)) throw e
      const list = e.members.map((m) => `@${m.username}: ${m.fingerprint}`).join(' · ')
      const verified = await ui.confirm({
        title: t('vaults.verifyMembersTitle'),
        message: t('vaults.verifyMembersText', { list }),
        confirmLabel: t('vaults.verifyMembersButton'),
      })
      if (!verified) return
      const confirmed = Object.fromEntries(e.members.map((m) => [m.userId, m.fingerprint]))
      await auth.removeMemberAndRotateVaultKey(vaultId, userId, confirmed)
    }
    await loadMembers(activeSharedVault.value.id)
    ui.toast(t('vaults.memberRemovedToast', { user: `@${username}` }))
  } catch (e) {
    membersError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleOpenSelectedVault() {
  if (!activeSharedVault.value || busy.value) return
  busy.value = true
  membersError.value = ''
  try {
    await auth.switchVault(activeSharedVault.value.id, locale.value)
    if (sync.pendingChoice) {
      void router.push('/impostazioni/sincronizzazione')
    } else if (!sync.enabled && sync.available && !auth.hasMasterKey) {
      ui.toast(t('vaults.unlockRequiredForSync'))
    }
  } catch (e) {
    membersError.value = t(`sync.problem.${sync.problemOf(e)}`)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="space-y-3 border-t border-line-soft pt-3">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <p class="text-xs font-medium text-ink-2">{{ t('vaults.sharingTitle') }}</p>
        <p class="text-xs text-ink-4">{{ t('vaults.sharingHint') }}</p>
      </div>
      <button
        type="button"
        class="min-h-9 shrink-0 rounded-lg border border-line-strong px-3 text-xs font-medium text-ink-2 hover:bg-surface-2"
        :disabled="loadingInvites"
        @click="refreshPendingInvites"
      >
        {{ t('vaults.refreshInvites') }}
      </button>
    </div>

    <!-- Sblocco chiavi di condivisione dopo reload (Master Password solo in RAM) -->
    <form
      v-if="!auth.hasMasterKey"
      method="post"
      class="space-y-2 rounded-lg border border-caution-line bg-caution-soft px-3 py-2.5 text-xs"
      @submit.prevent="handleUnlockMasterKey"
    >
      <input
        type="text"
        name="username"
        autocomplete="username"
        :value="auth.accountUser?.username ?? ''"
        readonly
        class="sr-only"
        tabindex="-1"
        aria-hidden="true"
      />
      <p class="font-semibold text-caution-strong">{{ t('vaults.unlockTitle') }}</p>
      <p class="text-caution-strong">{{ t('vaults.unlockHint') }}</p>
      <div class="flex flex-wrap items-end gap-2">
        <div class="relative min-w-44 flex-1">
          <input
            v-model="unlockPassword"
            name="password"
            :type="showUnlockPass ? 'text' : 'password'"
            autocomplete="current-password"
            class="field bg-surface pr-10"
            :placeholder="t('vaults.unlockPlaceholder')"
            :aria-label="t('vaults.unlockPlaceholder')"
          />
          <button
            type="button"
            class="absolute inset-y-0 right-1 flex min-w-9 items-center justify-center text-ink-4 hover:text-ink-2"
            :aria-label="showUnlockPass ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
            @click="showUnlockPass = !showUnlockPass"
          >
            <i class="fa-solid" :class="showUnlockPass ? 'fa-eye-slash' : 'fa-eye'" aria-hidden="true"></i>
          </button>
        </div>
        <button type="submit" class="btn-primary min-h-10 shrink-0 text-xs" :disabled="busy || !unlockPassword">
          {{ t('vaults.unlockButton') }}
        </button>
      </div>
      <p v-if="unlockError" class="text-xs text-negative" role="alert">{{ unlockError }}</p>
    </form>

    <!-- Inviti ricevuti in attesa -->
    <div v-if="pendingInvites.length || invitesError" class="space-y-2">
      <p v-if="invitesError" class="text-xs text-negative" role="alert">{{ invitesError }}</p>
      <ul v-if="pendingInvites.length" class="space-y-2">
        <li
          v-for="inv in pendingInvites"
          :key="inv.id"
          class="space-y-2 rounded-lg border border-accent-line bg-accent-soft px-3 py-2.5 text-xs"
        >
          <div class="space-y-0.5">
            <p class="font-semibold text-ink">{{ inv.vaultName }}</p>
            <p class="text-ink-3">
              {{ t('vaults.invitedBy', { user: `@${inv.invitedByUsername}` }) }}
            </p>
          </div>
          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              class="btn-primary min-h-9 text-xs"
              :disabled="busy"
              @click="handleAcceptInvite(inv)"
            >
              {{ t('vaults.acceptInvite') }}
            </button>
            <button
              type="button"
              class="min-h-9 rounded-lg border border-line-strong bg-surface px-3 text-xs font-medium text-ink-2 hover:bg-surface-2"
              :disabled="busy"
              @click="handleDeclineInvite(inv)"
            >
              {{ t('vaults.declineInvite') }}
            </button>
          </div>
        </li>
      </ul>
    </div>

    <!-- Crea nuovo archivio condiviso -->
    <form class="flex flex-wrap items-end gap-2" @submit.prevent="handleCreateSharedVault">
      <label class="min-w-40 flex-1">
        <span class="field-label">{{ t('vaults.newNameLabel') }}</span>
        <input
          v-model="newVaultName"
          type="text"
          maxlength="80"
          class="field"
          :placeholder="t('vaults.newNamePlaceholder')"
        />
      </label>
      <button type="submit" class="btn-primary min-h-10" :disabled="busy || !newVaultName.trim()">
        {{ t('vaults.createButton') }}
      </button>
    </form>
    <p v-if="createError" class="text-xs text-negative" role="alert">{{ createError }}</p>

    <!-- Gestione archivi condivisi -->
    <div v-if="activeSharedVault" class="space-y-3 rounded-lg border border-line px-3 py-2.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <select
            v-if="sharedVaults.length > 1"
            v-model="selectedSharedId"
            :aria-label="t('vaults.selectSharedLabel')"
            class="field py-1.5 text-xs"
          >
            <option v-for="v in sharedVaults" :key="v.id" :value="v.id">
              {{ v.name }}
            </option>
          </select>
          <p v-else class="truncate text-xs font-semibold text-ink">
            {{ activeSharedVault.name }}
          </p>
          <span
            v-if="membersData"
            class="shrink-0 rounded-full bg-surface-3 px-2 py-0.5 font-mono text-[11px] text-ink-3"
          >
            v{{ membersData.vault.keyVersion }}
          </span>
        </div>

        <button
          v-if="auth.activeVaultId !== activeSharedVault.id"
          type="button"
          class="min-h-8 shrink-0 rounded-lg border border-line-strong px-2.5 text-xs font-medium text-accent hover:bg-surface-2"
          :disabled="busy"
          @click="handleOpenSelectedVault"
        >
          {{ t('vaults.switchButton') }}
        </button>
        <span v-else class="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
          {{ t('vaults.activeBadge') }}
        </span>
      </div>

      <p v-if="loadingMembers" class="text-xs text-ink-4">{{ t('app.loading') }}</p>
      <p v-if="membersError" class="text-xs text-negative" role="alert">{{ membersError }}</p>

      <ul v-if="membersData?.members.length" class="space-y-1.5">
        <li
          v-for="m in membersData.members"
          :key="m.userId"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-2 px-2.5 py-2 text-xs"
        >
          <div class="space-y-0.5">
            <p class="font-medium text-ink">
              @{{ m.username }}
              <span class="ml-1.5 rounded-full bg-surface px-2 py-0.5 text-[11px] text-ink-3">
                {{ m.role === 'owner' ? t('vaults.roleOwner') : t('vaults.roleEditor') }}
              </span>
            </p>
            <p v-if="memberFingerprints[m.userId]" class="font-mono text-[11px] text-ink-4">
              {{ t('vaults.fingerprintShort') }}: {{ memberFingerprints[m.userId] }}
            </p>
          </div>
          <button
            v-if="isSelectedOwner && m.role !== 'owner'"
            type="button"
            class="min-h-8 rounded-lg border border-line-strong px-2.5 text-xs font-medium text-negative-strong hover:bg-surface"
            :disabled="busy"
            @click="handleRemoveMember(m.userId, m.username)"
          >
            {{ t('vaults.removeMemberButton') }}
          </button>
        </li>
      </ul>

      <!-- Inviti in attesa inviati -->
      <div v-if="isSelectedOwner && membersData?.pendingInvites.length" class="space-y-1.5">
        <p class="text-[11px] font-medium text-ink-3">{{ t('vaults.outgoingInvitesTitle') }}</p>
        <ul class="space-y-1">
          <li
            v-for="outInv in membersData.pendingInvites"
            :key="outInv.id"
            class="flex items-center justify-between gap-2 rounded-lg bg-surface-2 px-2.5 py-1.5 text-xs"
          >
            <span class="text-ink-2">@{{ outInv.invitedUsername }}</span>
            <button
              type="button"
              class="min-h-7 rounded border border-line-strong px-2 text-[11px] font-medium text-negative-strong hover:bg-surface"
              :disabled="busy"
              @click="handleRevokeOutgoingInvite(outInv.id)"
            >
              {{ t('account.manage.inviteRevoke') }}
            </button>
          </li>
        </ul>
      </div>

      <!-- Invita membro con verifica Safety Fingerprint -->
      <div v-if="isSelectedOwner" class="space-y-2 border-t border-line-soft pt-2.5">
        <div class="flex flex-wrap items-end gap-2">
          <label class="min-w-36 flex-1">
            <span class="field-label">{{ t('vaults.inviteUsernameLabel') }}</span>
            <input
              v-model="inviteUsername"
              type="text"
              autocomplete="off"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              class="field"
              :placeholder="t('account.login.usernamePlaceholder')"
            />
          </label>
          <button
            type="button"
            class="min-h-10 shrink-0 rounded-lg border border-line-strong px-3 text-xs font-medium text-ink-2 hover:bg-surface-2"
            :disabled="busy || !normalizeUsername(inviteUsername)"
            @click="handleVerifyRecipient"
          >
            {{ t('vaults.verifyKeyButton') }}
          </button>
        </div>

        <div
          v-if="verifiedCandidate"
          class="space-y-2 rounded-lg border border-accent-line bg-accent-soft px-3 py-2 text-xs"
        >
          <p class="font-medium text-ink">
            {{ t('vaults.fingerprintConfirmTitle', { user: `@${verifiedCandidate.username}` }) }}
          </p>
          <code class="block select-all rounded bg-surface px-2.5 py-1.5 text-center font-mono text-sm font-semibold text-accent">
            {{ verifiedCandidate.fingerprint }}
          </code>
          <p class="text-ink-3">{{ t('vaults.fingerprintConfirmHint') }}</p>
          <button type="button" class="btn-primary min-h-9 w-full text-xs" :disabled="busy" @click="handleSendInvite">
            {{ t('vaults.sendInviteButton') }}
          </button>
        </div>

        <p v-if="inviteError" class="text-xs text-negative" role="alert">{{ inviteError }}</p>
      </div>
    </div>
  </div>
</template>
