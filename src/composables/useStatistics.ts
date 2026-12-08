import { watchThrottled } from '@vueuse/core'
import { reactive, ref } from 'vue'

import { counter } from '@/message'
import type { Statistics } from '@/types/formData'
import { getCurDay } from '@/utils'
import deepmerge, { jsonClone } from '@/utils/deepmerge'
import { logger } from '@/utils/logger'
import { v2StorageKey } from '@/utils/namespace'

export const todayKey = v2StorageKey('statistics-today')
export const statisticsKey = v2StorageKey('statistics-history')
export const statisticsEventsKey = v2StorageKey('statistics-events')
const schemaVersion = 2
type StatisticsEvent =
  | 'seen'
  | 'eligible'
  | 'filtered'
  | 'duplicate'
  | 'activity_filter'
  | 'publish_success'
  | 'greeting_success'
  | 'error'
  | 'rate_limited'

// 同一页面可能同时创建多个 useStatistics 实例，模块级缓存保证事件归并幂等。
const eventCache = new Map<string, Set<string>>()
const eventLoaders = new Map<string, Promise<Set<string>>>()
const eventWriteLocks = new Map<string, Promise<void>>()

export const useStatistics = () => {
  const date = getCurDay()

  const todayData = reactive<Statistics>({
    version: schemaVersion,
    date,
    success: 0,
    total: 0,
    repeat: 0,
    activityFilter: 0,
    filtered: 0,
    eligible: 0,
    greetingSuccess: 0,
    errors: 0,
    rateLimited: 0,
    tasks: {},
  })

  const statisticsData = ref<Statistics[]>([])
  let initialized: Promise<void> | undefined
  let loaded = false

  function loadEvents(): Promise<Set<string>> {
    let loader = eventLoaders.get(date)
    if (!loader) {
      loader = counter
        .storageGet<string[]>(v2EventKey(date), [])
        .then((items) => {
          const set = new Set(Array.isArray(items) ? items : [])
          eventCache.set(date, set)
          return set
        })
        .catch((error) => {
          eventLoaders.delete(date)
          throw error
        })
      eventLoaders.set(date, loader)
    }
    return loader
  }

  function initialize() {
    if (!initialized) {
      initialized = loadStatistics().catch((error) => {
        initialized = undefined
        throw error
      })
    }
    return initialized
  }

  async function getStatistics(): Promise<string> {
    await updateStatistics()
    return JSON.stringify(jsonClone({ t: todayData, s: statisticsData.value }))
  }

  async function setStatistics(data: string) {
    await initialize()
    const parsed = JSON.parse(data)
    const t = normalize(parsed.t)
    const s = Array.isArray(parsed.s) ? parsed.s.map(normalize) : []
    deepmerge(todayData, t, { clone: false })
    statisticsData.value = s
    await counter.storageSet(todayKey, t)
    await counter.storageSet(statisticsKey, s)
  }

  watchThrottled(
    todayData,
    (v) => {
      if (loaded) void counter.storageSet(todayKey, jsonClone(v))
    },
    { throttle: 200 },
  )

  /** 同一页面的加载/读改写串行执行，避免尚未写完的事件被刷新覆盖。 */
  async function withEventLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = eventWriteLocks.get(date) ?? Promise.resolve()
    let release: () => void = () => undefined
    const lock = new Promise<void>((resolve) => {
      release = resolve
    })
    const queued = previous.then(() => lock)
    eventWriteLocks.set(date, queued)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (eventWriteLocks.get(date) === queued) eventWriteLocks.delete(date)
    }
  }

  async function updateStatistics() {
    await initialize()
    // 标签页可能早已打开：每次明确刷新（尤其是新批次启动）都重新读取共享存储，
    // 而不是把本页面的首次初始化值当作当日投递上限的依据。
    await withEventLock(async () => {
      const latest = normalize(await counter.storageGet(todayKey, jsonClone(todayData)))
      if (latest.date === date) {
        for (const field of [
          'success',
          'total',
          'repeat',
          'activityFilter',
          'filtered',
          'eligible',
          'greetingSuccess',
          'errors',
          'rateLimited',
        ] as const) {
          todayData[field] = Math.max(todayData[field] ?? 0, latest[field] ?? 0)
        }
        for (const [task, counts] of Object.entries(latest.tasks)) {
          const current = (todayData.tasks[task] ??= {})
          for (const [status, count] of Object.entries(counts)) {
            current[status] = Math.max(current[status] ?? 0, count)
          }
        }
      }
      const events = await loadEvents()
      const latestEvents = await counter.storageGet<string[]>(v2EventKey(date), [])
      for (const id of Array.isArray(latestEvents) ? latestEvents : []) {
        events.add(id)
      }
      const confirmed = [...events].filter((id) => id.startsWith('publish_success:')).length
      todayData.success = Math.max(todayData.success, confirmed)
    })
  }

  async function loadStatistics() {
    const storedStatistics = await counter.storageGet<Statistics[]>(statisticsKey, [])
    statisticsData.value = Array.isArray(storedStatistics) ? storedStatistics.map(normalize) : []

    const normalized = normalize(await counter.storageGet(todayKey, jsonClone(todayData)))
    logger.debug('统计数据:', date, normalized)
    if (normalized.date === date) {
      deepmerge(todayData, normalized, { clone: false })
    } else {
      const newStatistics = [
        normalized,
        ...statisticsData.value.filter((x) => x.date !== normalized.date),
      ]
      await counter.storageSet(statisticsKey, newStatistics)
      statisticsData.value = newStatistics
    }
    // 旧版的多个独立计数对象可能覆盖今日汇总；已确认投递的事件是可核实的最低数量。
    const events = await loadEvents()
    const confirmed = [...events].filter((id) => id.startsWith('publish_success:')).length
    todayData.success = Math.max(todayData.success, confirmed)
    await counter.storageSet(todayKey, jsonClone(todayData))
    loaded = true
  }

  /**
   * 记录一个可重放且幂等的岗位事件。
   * 事件键只包含阶段和岗位 key，不写入岗位描述、Cookie 或模型响应。
   */
  async function recordEvent(event: StatisticsEvent, jobKey: string): Promise<boolean> {
    await initialize()
    return withEventLock(async () => {
      const set = eventCache.get(date) ?? (await loadEvents())
      const id = `${event}:${jobKey}`
      if (set.has(id)) return false
      set.add(id)
      if (set.size > 5000) {
        // 不淘汰已确认投递记录，否则旧版汇总丢失后无法安全恢复每日上限。
        const first = [...set].find((value) => !value.startsWith('publish_success:'))
        if (first) set.delete(first)
      }
      try {
        await counter.storageSet(v2EventKey(date), Array.from(set))
      } catch (error) {
        set.delete(id)
        throw error
      }

      switch (event) {
        case 'seen':
          todayData.total += 1
          break
        case 'eligible':
          todayData.eligible = (todayData.eligible ?? 0) + 1
          break
        case 'filtered':
          todayData.filtered = (todayData.filtered ?? 0) + 1
          break
        case 'duplicate':
          todayData.repeat += 1
          break
        case 'activity_filter':
          todayData.activityFilter += 1
          todayData.filtered = (todayData.filtered ?? 0) + 1
          break
        case 'publish_success':
          todayData.success += 1
          break
        case 'greeting_success':
          todayData.greetingSuccess = (todayData.greetingSuccess ?? 0) + 1
          break
        case 'error':
          todayData.errors = (todayData.errors ?? 0) + 1
          break
        case 'rate_limited':
          todayData.rateLimited = (todayData.rateLimited ?? 0) + 1
          break
      }
      await counter.storageSet(todayKey, jsonClone(todayData))
      return true
    })
  }

  /** 兼容旧版本统计结构并确保数字字段可安全参与计算。 */
  function normalize(input: Partial<Statistics> | undefined): Statistics {
    return {
      version: schemaVersion,
      date: input?.date || date,
      success: Number(input?.success) || 0,
      total: Number(input?.total) || 0,
      repeat: Number(input?.repeat) || 0,
      activityFilter: Number(input?.activityFilter) || 0,
      filtered: Number(input?.filtered) || 0,
      eligible: Number(input?.eligible) || 0,
      greetingSuccess: Number(input?.greetingSuccess) || 0,
      errors: Number(input?.errors) || 0,
      rateLimited: Number(input?.rateLimited) || 0,
      tasks: input?.tasks && typeof input.tasks === 'object' ? input.tasks : {},
    }
  }

  return {
    todayData,
    statisticsData,
    updateStatistics,
    getStatistics,
    setStatistics,
    recordEvent,
  }
}

function v2EventKey(date: string): string {
  return `${statisticsEventsKey}-${date}`
}
