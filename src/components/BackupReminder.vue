<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { useBackupStore } from '@/stores/backup'

const { t } = useI18n()
const backup = useBackupStore()
const route = useRoute()
/**
 * Nascosto dove lo stato del backup si vede già: sull'indice delle Impostazioni (riga «Dati e backup» con il pallino,
 * e su PC il riquadro a destra) e nella pagina `/impostazioni/dati`. Lì l'avviso sarebbe doppio e sembrerebbe ignorare
 * il clic; nelle altre pagine delle Impostazioni (es. Tag) resta, come nel resto dell'app.
 */
const shown = computed(
  () =>
    backup.reminderDue &&
    route.name !== 'settings' &&
    !(route.name === 'settings-section' && route.params.section === 'dati'),
)

const message = computed(() => {
  if (!backup.lastBackupAt) return t('settings.reminderNever')
  const days = backup.daysOverdue
  const device = backup.fromThisDevice ? t('settings.thisDevice') : backup.lastBackupDevice
  return device ? t('settings.reminderStaleFrom', { days, device }) : t('settings.reminderStale', { days })
})
</script>

<template>
  <div v-if="shown" role="status" class="mb-4 rounded-xl border border-caution-line-strong bg-caution-soft p-3 text-sm text-caution-stronger md:mb-4">
    <p>
      <i class="fa-solid fa-triangle-exclamation mr-1"></i>
      {{ message }}
    </p>
    <div class="mt-2 flex gap-2">
      <RouterLink
        :to="{ name: 'settings-section', params: { section: 'dati' }, hash: '#backup' }"
        class="inline-flex min-h-10 items-center rounded-lg bg-caution-fill px-4 text-sm font-medium text-on-color hover:bg-caution-bright"
      >
        {{ t('settings.reminderAction') }}
      </RouterLink>
      <button type="button" class="min-h-10 rounded-lg px-3 text-sm font-medium text-caution-strong hover:bg-caution-soft-2" @click="backup.snooze()">
        {{ t('settings.reminderLater') }}
      </button>
    </div>
  </div>
</template>
