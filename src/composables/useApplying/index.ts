import { shallowRef, ref } from 'vue'

import { PipelineCacheManager } from '@/composables/usePipelineCache'
import type { PipelineCacheItem, ProcessorType } from '@/types/pipelineCache'
import { delayWithJitter, resolveDelayRange } from '@/utils'

import { HelperContext } from '../useHelper'
import { RateLimitError } from './deliverError'
import { DependencyMissingError } from './handles'
import {
  Handler,
  JobStatus,
  jobStatusList,
  Task,
  TaskContext,
  TaskPipeline,
  TaskResult,
  TaskStatus,
  WorkflowData,
} from './type'

// 全局缓存管理器实例
let cacheManager: PipelineCacheManager | null = null

/**
 * 创建缓存实例
 */
export function getCacheManager(): PipelineCacheManager {
  if (!cacheManager) {
    cacheManager = new PipelineCacheManager()
  }
  return cacheManager
}

/**
 * 缓存Pipeline处理结果
 */
export async function cachePipelineResult(
  key: string,
  jobName: string,
  brandName: string,
  status: JobStatus,
  message: string,
  processorType?: ProcessorType,
): Promise<void> {
  const cacheManager = getCacheManager()
  await cacheManager.setCacheResult(key, jobName, brandName, status, message, processorType)
}

/**
 * 检查职位是否有有效缓存
 */
export function checkJobCache(key: string): PipelineCacheItem | null {
  const cacheManager = getCacheManager()

  if (cacheManager.isValidCache(key)) {
    const cached = cacheManager.getCachedResult(key)
    return cached
  }
  return null
}

export type DeliveryWorkflow<C extends HelperContext<C, T, S>, T, S> = Awaited<
  ReturnType<typeof useDeliveryWorkflow<C, T, S>>
>

function meginResults(res: void | TaskResult | Array<TaskResult | void>): TaskResult | void {
  if (!res) return
  if (Array.isArray(res)) {
    if (res.length === 0) return
    return res.reduce((acc: TaskResult, r) => {
      if (!r) return acc
      let mergedStatus = acc.status
      if (r.status) {
        const accStatusIndex = jobStatusList.indexOf(acc.status as any) ?? -1
        const rStatusIndex = jobStatusList.indexOf(r.status)
        if (rStatusIndex > accStatusIndex) {
          mergedStatus = r.status
        }
      }
      return {
        id: acc.id || r.id,
        isSkip: acc.isSkip || r.isSkip,
        reason: [acc.reason, r.reason].filter(Boolean).join('\n') || undefined,
        status: mergedStatus,
        msg: [acc.msg, r.msg].filter(Boolean).join('\n') || undefined,
        isCache: acc.isCache || r.isCache,
        aiScore: r.aiScore ?? acc.aiScore,
        delivered: r.delivered ?? acc.delivered,
        fallbackUsed: r.fallbackUsed ?? acc.fallbackUsed,
        draft: r.draft ?? acc.draft,
        updatedAt: r.updatedAt ?? acc.updatedAt,
      }
    }, {})
  }
  return res
}

export async function useDeliveryWorkflow<C extends HelperContext<C, T, S>, T, S>(
  items: Array<Task<C, T, S> | TaskPipeline<C, T, S> | (() => Task<C, T, S>)>,
  helper: C,
) {
  const status = ref<'pending' | 'running' | 'stop' | 'error'>('pending')
  const current = ref(0)
  const total = computed(() => helper.jobList.value.length)
  const errorMessage = ref<string | null>(null)
  const pipeline = shallowRef<Task<C, T, S>[]>([])
  const nodes = shallowRef<
    Array<{
      id: string
      label: string
      status: TaskStatus
      deps: string[]
      error?: any
    }>
  >([])
  const stateMaps = ref(new Map<string, any>())
  const resolvedHandlers = new Map<string, Handler<C, T, S>>()
  // 连续失败时采用指数退避并在达到阈值后停止，避免无意义地重复请求。
  let consecutiveErrors = 0
  let cooldownUntil = 0
  const filterTaskIds = new Set([
    '已沟通',
    '重复沟通-相同公司',
    '重复沟通-相同HR',
    '岗位名',
    '公司名',
    '薪资范围',
    '公司规模',
    '猎头过滤',
    '活跃度过滤',
    'Hr职位',
    '工作地址',
    '好友状态',
    '工作内容',
    '金牌面试官',
    '高德地图',
    'AI筛选',
  ])
  // 在 rebuild 完成前先占用启动权，避免连续点击在异步间隙创建并行批次。
  let isStarting = false

  const rebuild = async () => {
    const _ctx: TaskContext<C, T, S> = { helper, now: new Date() }
    const taskMap = new Map<string, Task<C, T, S>>()
    const _resolvedHandlers = new Map<string, any>()
    const errors = new Map<string, any>()

    const rawTasks = items.flatMap((i) => (typeof i === 'function' ? { ...i() } : { ...i }))
    const requiredIds = new Set<string>()
    for (const task of rawTasks) {
      try {
        taskMap.set(task.id, task)
        const result = await task.task(_ctx)
        if (!result) continue

        requiredIds.add(task.id)
        task.deps.forEach((d) => requiredIds.add(d))

        if (typeof result === 'function') {
          _resolvedHandlers.set(task.id, result)
        } else {
          _resolvedHandlers.set(task.id, result.fn)
          if (result.before) task.before.push(...result.before)
          if (result.after) task.after.push(...result.after)
        }
      } catch (e) {
        errors.set(task.id, e)
      }
    }

    const _pipeline: Task<C, T, S>[] = []
    const visited = new Set<string>()
    const stack = new Set<string>()
    const sort = (id: string) => {
      if (stack.has(id)) throw new Error(`Cycle: ${id}`)
      if (visited.has(id)) return
      const t = taskMap.get(id)
      if (!t || !requiredIds.has(id)) return
      stack.add(id)
      t.deps.forEach(sort)
      stack.delete(id)
      visited.add(id)
      _pipeline.push(t)
    }
    Array.from(requiredIds).forEach(sort)

    pipeline.value = _pipeline
    resolvedHandlers.clear()
    _resolvedHandlers.forEach((v, k) => resolvedHandlers.set(k, v))

    nodes.value = rawTasks.map((t) => {
      const isLastDefinition = taskMap.get(t.id)?.task === t.task
      const isResolved = _resolvedHandlers.has(t.id)
      const error = errors.get(t.id)
      let nStatus: TaskStatus = 'disabled'
      if (error) nStatus = 'failed'
      else if (!isLastDefinition) nStatus = 'shadowed'
      else if (isResolved) nStatus = 'active'
      else if (requiredIds.has(t.id)) nStatus = 'dependency_only'

      return {
        id: t.id,
        label: t.label || t.id,
        status: nStatus,
        deps: t.deps,
        error,
      }
    })
  }

  const executeTask = async (
    task: Task<C, T, S>,
    data: WorkflowData<T, S>,
    onHandlerResult: (result: TaskResult) => void,
  ) => {
    let res: TaskResult | void = undefined
    const isStop = () => status.value === 'stop'
    const handler = resolvedHandlers.get(task.id)
    if (!handler || isStop()) return

    const fns = [...task.before, handler, ...task.after]
    for (const fn of fns) {
      const run = () => fn({ helper, now: new Date() }, data)
      let result: TaskResult | void
      try {
        result = meginResults(await run())
      } catch (e) {
        if (!(e instanceof DependencyMissingError)) throw e
        const dep = resolvedHandlers.get(e.taskId)
        if (!dep) throw e
        await dep({ helper, now: new Date() }, data)
        result = meginResults(await run())
      }
      if (result) {
        // 无返回值的 after hook 不得覆盖已确认的主要任务结果。
        res = result
        if (fn === handler) onHandlerResult(result)
      }
      // 投递请求已成功时必须完成去重 after hook，即使用户恰好点击了停止。
      const mustFinishDelivery = task.id === '岗位投递' && res?.delivered === true
      if (res?.isSkip || res?.status === 'error' || (isStop() && !mustFinishDelivery)) break
    }
    return res
  }

  const execute = async (data: WorkflowData<T, S>) => {
    const isStop = () => status.value === 'stop'
    try {
      let skipPipeline = false
      let published = false
      const key = data.jobData.key
      const wasPublished = () => published || data.state.delivery?.jobPublished === true
      for (const t of pipeline.value) {
        const greetingWasSent =
          data.state.delivery?.greetingSent === true ||
          data.state.delivery?.greetingConfirmed === true
        let res: void | TaskResult = undefined
        try {
          if (isStop()) break
          helper.jobResultMaps.set(key, {
            ...(wasPublished() ? helper.jobResultMaps.get(key) : {}),
            id: t.id,
            status: wasPublished() ? 'success' : t.state || 'running',
            msg: wasPublished()
              ? `投递成功；${t.stateMsg || '后续处理中'}`
              : t.stateMsg || '运行中',
            updatedAt: new Date().toISOString(),
          })
          // 到达岗位投递节点即代表通过筛选；投递失败仍应保留 eligible 统计。
          if (t.id === '岗位投递') {
            void helper.statistics.recordEvent('eligible', data.jobData.key)
          }
          let publicationWrite: Promise<boolean> | undefined
          res = await executeTask(t, data, (result) => {
            if (
              t.id !== '岗位投递' ||
              result.delivered !== true ||
              result.status !== 'success' ||
              published
            ) {
              return
            }
            // 真实投递一经确认即计入成功；后续去重存储、招呼或图片失败不能抹掉此事实。
            published = true
            helper.jobResultMaps.set(key, {
              ...result,
              status: 'success',
              updatedAt: new Date().toISOString(),
            })
            publicationWrite = helper.statistics.recordEvent('publish_success', key)
            // 去重 after hook 即使在计数写入异常时也必须完成。
            void publicationWrite.catch(() => {})
          })
          await publicationWrite
          if (res != null) {
            res.msg ??= t.label ?? t.id
            res.status ??= res.isSkip ? 'warn' : undefined
            if (res.isSkip || res.status === 'error') {
              if (isStop()) {
                errorMessage.value = `${res.reason ?? res.msg ?? '后续处理未确认'}；已停止后续岗位，请人工核对`
              }
              skipPipeline = true
              break
            }
          }
          if (isStop()) break
        } catch (e) {
          res = {
            isSkip: true,
            status: 'error',
            reason: `任务${t.label ?? t.id}执行失败: ${e instanceof Error ? e.message : e}`,
            msg: `报错/${t.label ?? t.id}`,
          }
          logger.error(`任务${t.label ?? t.id}执行失败`, e)
          const errorText = e instanceof Error ? e.message : String(e)
          void helper.statistics.recordEvent(
            e instanceof RateLimitError || errorText.includes('操作过于频繁')
              ? 'rate_limited'
              : 'error',
            `${data.jobData.key}:${t.id}`,
          )
          helper.logs.info(`${data.jobData.jobName} · ${t.label ?? t.id}`, errorText.slice(0, 240))
          consecutiveErrors += 1
          const cooldownMs = Math.min(60_000, 5_000 * 2 ** Math.max(0, consecutiveErrors - 1))
          cooldownUntil = Date.now() + cooldownMs
          helper.logs.info(
            `${data.jobData.jobName} · 连续错误`,
            `已进入${Math.ceil(cooldownMs / 1000)}秒冷却（第${consecutiveErrors}次）`,
          )
          // 登录失效、限流和验证码提示都立即停止后续任务，避免重复请求。
          if (
            e instanceof RateLimitError ||
            errorText.includes('操作过于频繁') ||
            /登录|token|验证码/i.test(errorText) ||
            (t.id === '岗位投递' && wasPublished())
          ) {
            status.value = 'stop'
          }
          if (consecutiveErrors >= 3) {
            status.value = 'stop'
            helper.logs.info(
              `${data.jobData.jobName} · 连续错误`,
              '连续错误达到3次，已停止后续岗位',
            )
          }
          if (isStop()) {
            errorMessage.value = `${errorText}；已停止后续岗位，请人工核对`
          }
          skipPipeline = true
          break
        } finally {
          if (res != null) {
            const followupFailed = wasPublished() && (res.isSkip || res.status === 'error')
            helper.jobResultMaps.set(key, {
              ...(helper.jobResultMaps.get(key) ?? {}),
              ...res,
              ...(wasPublished()
                ? {
                    status: 'success',
                    delivered: true,
                    isSkip: false,
                    msg: followupFailed
                      ? `投递成功；后续处理失败（${t.label ?? t.id}）`
                      : `投递成功；${res.msg ?? '后续处理中'}`,
                  }
                : {}),
              updatedAt: new Date().toISOString(),
            })
            if (res.status) {
              helper.statistics.todayData.tasks[t.id] ??= {}
              helper.statistics.todayData.tasks[t.id][res.status] ??= 0
              helper.statistics.todayData.tasks[t.id][res.status] += 1
            }
            const resultMessage = res.reason ?? res.msg
            if (res.isSkip && resultMessage) {
              helper.logs.info(
                `${data.jobData.jobName} · ${t.label ?? t.id}`,
                resultMessage.slice(0, 240),
              )
              if (filterTaskIds.has(t.id)) {
                void helper.statistics.recordEvent(
                  t.id.startsWith('重复沟通')
                    ? 'duplicate'
                    : t.id === '活跃度过滤'
                      ? 'activity_filter'
                      : 'filtered',
                  `${data.jobData.key}:${t.id}`,
                )
              }
            }
          }
          if (
            t.id === '打招呼' &&
            !greetingWasSent &&
            (data.state.delivery?.greetingSent === true ||
              data.state.delivery?.greetingConfirmed === true)
          ) {
            // 即使追加图片失败，已确认的文本招呼仍应计数；草稿与未确认发送不计数。
            void helper.statistics.recordEvent('greeting_success', `${key}:${t.id}`)
          }
        }
      }
      if (!skipPipeline && !isStop()) {
        consecutiveErrors = 0
        const existingResult = helper.jobResultMaps.get(key)
        const completed = ['投递成功']
        if (data.state.delivery?.greetingSent) completed.push('招呼已发送')
        else if (existingResult?.draft) completed.push('招呼草稿已生成（未发送）')
        if (data.state.delivery?.resumeImageSent) completed.push('图片简历已发送')
        helper.jobResultMaps.set(key, {
          ...existingResult,
          status: 'success',
          msg: completed.join('；'),
          updatedAt: new Date().toISOString(),
        })
        helper.logs.info(data.jobData.jobName, '投递流程完成')
      } else if (!skipPipeline && wasPublished()) {
        helper.jobResultMaps.set(key, {
          ...helper.jobResultMaps.get(key),
          status: 'success',
          delivered: true,
          isSkip: false,
          msg: '投递成功；后续处理已停止',
          updatedAt: new Date().toISOString(),
        })
      }
      return { published }
    } catch (e) {
      consecutiveErrors += 1
      const cooldownMs = Math.min(60_000, 5_000 * 2 ** Math.max(0, consecutiveErrors - 1))
      cooldownUntil = Date.now() + cooldownMs
      helper.logs.info(
        `${data.jobData.jobName} · 连续错误`,
        `已进入${Math.ceil(cooldownMs / 1000)}秒冷却（第${consecutiveErrors}次）`,
      )
      status.value = 'error'
      throw e
    }
  }

  const executeAll = async (rawDataMap: Map<string, T>) => {
    if (isStarting || status.value === 'running') {
      logger.warn('投递任务已在运行，忽略重复启动')
      return
    }
    isStarting = true

    let stepMsg = ''
    errorMessage.value = null
    // 只统计本次工作流实际完成“岗位投递”的成功次数，避免异步统计写入滞后影响长等待和每日上限。
    let startingSuccess = 0
    let sessionPublished = 0
    let publishedSinceLongPause = 0
    const pauseConfig = helper.conf.formData.batchPause
    const pauseEnabled = pauseConfig.enable === true
    const randomInteger = (min: number, max: number) =>
      Math.floor(min + Math.random() * (Math.max(min, max) - min + 1))
    const nextPauseAfter = () =>
      randomInteger(Math.max(1, pauseConfig.afterMin), Math.max(1, pauseConfig.afterMax))
    let pauseTarget = pauseEnabled ? nextPauseAfter() : Number.POSITIVE_INFINITY
    const successfulToday = () =>
      Math.max(helper.statistics.todayData.success, startingSuccess + sessionPublished)

    try {
      status.value = 'running'
      await helper.statistics.updateStatistics()
      startingSuccess = helper.statistics.todayData.success
      await rebuild()
      const isStop = () => status.value === 'stop'
      if (isStop()) {
        stepMsg = '投递已停止'
        return
      }
      while (status.value === 'running') {
        if (helper.jobList.value.length === 0) {
          stepMsg = '没有职位可投递'
          break
        }
        helper.jobList.value.forEach((job) => {
          const v = helper.jobResultMaps.get(job.key)
          if (!v) {
            helper.jobResultMaps.set(job.key, { status: 'wait', msg: '等待中' })
            return
          } else if (v.status === 'success' || v.status === 'warn') {
            return
          }
          v.status = 'wait'
          v.msg = '等待中'
          helper.jobResultMaps.set(job.key, v)
        })

        await delayWithJitter(
          resolveDelayRange(
            helper.conf.formData.delayRanges?.starts,
            helper.conf.formData.delayDeliveryStarts,
          ),
          isStop,
        )

        // 页面翻页时会替换响应式列表；本页使用快照，避免遍历期间跳过或重复职位。
        const currentPage = [...helper.jobList.value]
        for (const [index, jobData] of currentPage.entries()) {
          current.value = index + 1
          if (isStop()) break
          if (cooldownUntil > Date.now()) {
            await delayWithJitter((cooldownUntil - Date.now()) / 1000, isStop, 0)
          }
          if (successfulToday() >= helper.conf.formData.deliveryLimit.value) {
            stepMsg = '达到本地设置的每日投递上限'
            status.value = 'stop'
            break
          }
          const jobStatus = helper.jobResultMaps.get(jobData.key)?.status
          if (jobStatus === 'success' || jobStatus === 'warn') {
            continue
          }
          const rawData = rawDataMap.get(jobData.key)
          if (!rawData) {
            helper.jobResultMaps.set(jobData.key, {
              status: 'error',
              msg: '职位原始数据已过期，请刷新页面后重试',
            })
            continue
          }
          const data = {
            jobData,
            rawData,
            state: stateMaps.value.get(jobData.key) || {},
          }
          helper.jobMaps.set(jobData.key, data)
          helper.currentJob.value = jobData.key
          const execution = await execute(data)
          stateMaps.value.set(jobData.key, data.state)
          let longPauseTriggered = false
          if (execution?.published) {
            sessionPublished += 1
            publishedSinceLongPause += 1
            if (successfulToday() >= helper.conf.formData.deliveryLimit.value) {
              stepMsg = '达到本地设置的每日投递上限'
              status.value = 'stop'
            } else if (pauseEnabled && publishedSinceLongPause >= pauseTarget && !isStop()) {
              longPauseTriggered = true
              helper.logs.info(
                `${jobData.jobName} · 批次长等待`,
                `已完成${publishedSinceLongPause}次实际投递，随机等待${pauseConfig.waitMinSeconds}-${pauseConfig.waitMaxSeconds}秒`,
              )
              await delayWithJitter(
                [pauseConfig.waitMinSeconds, pauseConfig.waitMaxSeconds],
                isStop,
                0,
              )
              publishedSinceLongPause = 0
              pauseTarget = nextPauseAfter()
            }
          }
          if (!longPauseTriggered && !isStop()) {
            await delayWithJitter(
              resolveDelayRange(
                helper.conf.formData.delayRanges?.interval,
                helper.conf.formData.delayDeliveryInterval,
              ),
              isStop,
            )
          }
        }
        if (isStop()) break
        const hasMore = await helper.loadMoreJob(
          delayWithJitter(
            resolveDelayRange(
              helper.conf.formData.delayRanges?.pageNext,
              helper.conf.formData.delayDeliveryPageNext,
            ),
            isStop,
          ),
        )
        if (!hasMore) {
          status.value = 'stop'
          stepMsg = '投递结束, 无法继续下一页'
          break
        }
      }
    } catch (e) {
      logger.error(e)
      stepMsg = `未知错误: ${e}`
    } finally {
      isStarting = false
      if (errorMessage.value) stepMsg = errorMessage.value
      if (!stepMsg) {
        stepMsg = '投递结束'
        status.value = 'pending'
      } else if (status.value !== 'stop') {
        status.value = 'error'
        errorMessage.value = stepMsg
      }
      helper.notification(stepMsg)
    }
  }

  const stop = () => (status.value = 'stop')
  const reset = () => {
    status.value = 'pending'
    helper.jobList.value.forEach((job) => {
      const v = helper.jobResultMaps.get(job.key)
      if (!v || v.status === 'success') {
        return
      }
      v.msg = '等待中'
      v.status = 'wait'
    })
  }

  return {
    items,
    status,
    current,
    total,
    errorMessage,
    pipeline,
    nodes,
    ctx: helper,
    stateMaps,
    rebuild,
    execute,
    executeAll,
    stop,
    reset,
  }
}
