import type { Ref } from 'vue'
import { ref, toValue } from 'vue'

const rootVue = ref()

/**
 * 轮询查找 Vue 实例，并统一管理轮询和超时定时器，避免等待结束后遗留定时器。
 */
function waitForValue<T>(
  read: () => T | undefined | null,
  intervalMs: number,
  errorMessage: string,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let interval: ReturnType<typeof setInterval> | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      clearInterval(interval)
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      reject(signal?.reason)
    }
    const check = () => {
      const value = read()
      if (value) {
        cleanup()
        resolve(value)
      }
    }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    interval = setInterval(check, intervalMs)
    timeout = setTimeout(() => {
      cleanup()
      reject(new Error(errorMessage))
    }, 20000)
    check()
  })
}

function waitForVueInstance(
  selectors: string,
  intervalMs: number,
  errorMessage: string,
  signal?: AbortSignal,
) {
  return waitForValue(
    () => document.querySelector<any>(selectors)?.__vue__,
    intervalMs,
    errorMessage,
    signal,
  )
}

export function waitForPageElement(selectors: string, signal: AbortSignal) {
  return waitForValue(
    () => document.querySelector<HTMLElement>(selectors),
    100,
    '未找到职位页面',
    signal,
  )
}

export async function getRootVue(): Promise<any> {
  if (rootVue.value !== undefined) {
    return rootVue.value
  }

  await waitForVueInstance('#wrap', 300, '未找到vue根组件')
  if (rootVue.value === undefined) {
    const wrap = document.querySelector<any>('#wrap')
    if (wrap?.__vue__) rootVue.value = wrap.__vue__
  }
  return rootVue.value
}

export function useHookVueData<T = any>(
  selectors: string,
  key: string,
  data: Ref<T>,
  update?: (val: T) => void,
) {
  return async (signal?: AbortSignal) => {
    const jobVue = await waitForVueInstance(selectors, 100, '未找到对应元素', signal)
    signal?.throwIfAborted()

    data.value = jobVue[key]
    update?.(toValue(jobVue[key] as T))
    // eslint-disable-next-line no-restricted-properties
    const originalDescriptor = Object.getOwnPropertyDescriptor(jobVue, key)
    const originalSet = jobVue.__lookupSetter__?.(key)
    // 保留原 getter，避免拦截 setter 后页面读取同一字段变成 undefined。
    const originalGet = jobVue.__lookupGetter__?.(key)
    let currentValue = jobVue[key] as T
    // eslint-disable-next-line accessor-pairs
    Object.defineProperty(jobVue, key, {
      configurable: true,
      enumerable: originalDescriptor?.enumerable ?? true,
      get() {
        return originalGet ? originalGet.call(this) : currentValue
      },
      set(val: T) {
        data.value = val
        update?.(val)
        if (originalSet) originalSet.call(this, val)
        else currentValue = val
      },
    })

    // 返回可调用清理函数，恢复 hook 前的属性描述符；无原描述符时删除新增属性。
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      signal?.removeEventListener('abort', cleanup)
      if (originalDescriptor) {
        // 数据属性在 hook 期间没有原 setter，恢复时保留页面最后一次赋值。
        const descriptor =
          'value' in originalDescriptor
            ? { ...originalDescriptor, value: currentValue }
            : originalDescriptor
        Object.defineProperty(jobVue, key, descriptor)
      } else delete jobVue[key]
    }
    signal?.addEventListener('abort', cleanup, { once: true })
    return cleanup
  }
}

export function useHookVueFn(selectors: string, key: string | string[]) {
  return async (signal?: AbortSignal) => {
    const jobVue = await waitForVueInstance(selectors, 100, '未找到对应元素', signal)
    signal?.throwIfAborted()
    if (Array.isArray(key)) {
      for (const k of key) {
        if (jobVue[k]) {
          return jobVue[k]
        }
      }
    } else {
      return jobVue[key]
    }
  }
}
