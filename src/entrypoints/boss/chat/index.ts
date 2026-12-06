import mqtt from 'mqtt'

import { getUuid } from '@/utils'

import { ProtoBufferMessage } from './geek-chat-core'

interface WtResponse {
  code?: number
  zpData?: {
    wt2?: string
  }
}

export class GeekChatClientManager {
  private client?: mqtt.MqttClient
  msgBuilder!: ProtoBufferMessage

  private connecting?: Promise<void>
  private lifetime?: AbortController
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private retryDelay = 1000
  private disposed = false

  private cancelReconnect() {
    if (this.reconnectTimer === undefined) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
  }

  private scheduleReconnect() {
    if (this.disposed || this.reconnectTimer !== undefined) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      // 仅恢复连接，不重发任何业务消息。
      void this.connect().catch(() => {})
    }, this.retryDelay)
    this.retryDelay = Math.min(this.retryDelay * 2, 30_000)
  }

  private retireConnection() {
    const client = this.client
    const lifetime = this.lifetime
    // 先解除当前连接身份，旧客户端迟到的 close/error 不得影响新连接。
    this.client = undefined
    this.lifetime = undefined
    lifetime?.abort(new Error('BOSS 聊天连接已关闭'))
    client?.end(true)
  }

  private connectionLost(client: mqtt.MqttClient) {
    if (this.client !== client) return
    this.retireConnection()
    this.scheduleReconnect()
  }

  /**
   * 并发调用共享一次握手；每次恢复重新获取会话凭证，不复用失效 MQTT 客户端。
   * 聊天连接失败不阻断页面挂载或岗位筛选。
   */
  async connect(): Promise<void> {
    if (this.disposed) throw new Error('BOSS 聊天通道已关闭')
    if (this.connecting) return this.connecting
    if (this.client?.connected && !this.client.disconnecting) return

    this.cancelReconnect()
    this.retireConnection()
    const lifetime = new AbortController()
    this.lifetime = lifetime
    const timer = setTimeout(() => lifetime.abort(new Error('BOSS 聊天连接超时')), 15_000)
    let onAbort!: () => void
    // 即使凭证请求迟迟不返回，也要有界结束本次连接；旧请求返回后会检查已取消的 signal。
    const canceled = new Promise<never>((_, reject) => {
      onAbort = () => {
        clearTimeout(timer)
        reject(lifetime.signal.reason)
      }
      lifetime.signal.addEventListener('abort', onAbort, { once: true })
    })
    this.connecting = Promise.race([this.initConnection(lifetime.signal), canceled])
    try {
      await this.connecting
      this.retryDelay = 1000
    } catch (error) {
      this.retireConnection()
      this.scheduleReconnect()
      throw error
    } finally {
      clearTimeout(timer)
      lifetime.signal.removeEventListener('abort', onAbort)
      this.connecting = undefined
    }
  }

  private async initConnection(signal: AbortSignal): Promise<void> {
    const response = await fetch('https://www.zhipin.com/wapi/zppassport/get/wt', { signal }).catch(
      () => {
        signal.throwIfAborted()
        throw new Error('获取聊天会话失败，请检查登录状态或网络')
      },
    )
    if (!response.ok) {
      throw new Error(`获取聊天会话失败：服务返回 HTTP ${response.status}`)
    }
    const res = (await response.json().catch(() => {
      signal.throwIfAborted()
      throw new Error('获取聊天会话失败：无法解析会话响应')
    })) as WtResponse
    // 即使旧请求迟到，离开页面/超时后的连接也不能复活。
    signal.throwIfAborted()
    if (res.code !== 0) {
      throw new Error('获取聊天会话失败：当前登录状态不可用')
    }
    const wt = res.zpData?.wt2
    if (!wt) {
      throw new Error('获取聊天会话失败：服务未返回 wt 参数')
    }
    const token = window._PAGE?.token
    if (!token) {
      throw new Error('获取聊天会话失败：未获取到当前用户 token')
    }

    this.msgBuilder = new ProtoBufferMessage({
      userId: Number(window._PAGE?.uid ?? window._PAGE?.userId),
      token,
      platform: 'web',
      friendSource: 0,
      supportPush: true,
      wt,
    })
    let client: mqtt.MqttClient
    try {
      client = mqtt.connect('wss://ws6.zhipin.com/chatws', {
        clientId: `ws-${getUuid(16, 16)}`,
        username: `${token}|0`,
        password: wt,
        keepalive: 25,
        clean: true,
        reconnectPeriod: 0,
        queueQoSZero: false,
        connectTimeout: 10_000,
        protocolVersion: 4,
        createWebsocket: (url: string) => new WebSocket(url, [wt]),
      })
    } catch {
      throw new Error('BOSS 聊天连接初始化失败')
    }
    this.client = client

    // 不输出 MQTT 错误包、凭证或消息内容；断线后的旧会话不再被复用。
    client.on('close', () => this.connectionLost(client))
    client.on('offline', () => this.connectionLost(client))
    client.on('error', () => this.connectionLost(client))
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        client.off('connect', onConnect)
        signal.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve()
      }
      const onAbort = () => finish(signal.reason)
      const onConnect = () => finish()
      signal.addEventListener('abort', onAbort, { once: true })
      client.once('connect', onConnect)
      if (signal.aborted) onAbort()
      else if (client.connected) onConnect()
    })
    signal.throwIfAborted()
  }

  /**
   * PUBACK 只确认传输层接收；只有对应 clientMid 的有效业务回执才能确认发送成功。
   * 未确认时关闭旧会话，避免 MQTT 自动补发；由调用方停止批次并提示人工核对。
   */
  async send(payload: Uint8Array, clientMid: number): Promise<void> {
    const client = this.client
    const signal = this.lifetime?.signal
    const builder = this.msgBuilder
    if (!client?.connected || client.disconnecting || !signal || signal.aborted) {
      this.scheduleReconnect()
      throw new Error('BOSS 聊天未连接，消息未发送')
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        client.off('message', onMessage)
        if (error) {
          this.connectionLost(client)
          reject(error)
        } else resolve()
      }
      const onAbort = () =>
        finish(new Error('BOSS 聊天连接已关闭，发送结果未确认，请勿直接重复发送'))
      const onMessage = (topic: string, body: Uint8Array) => {
        if (topic !== 'chat') return
        try {
          const protocol = builder.ChatProtocol.toObject(builder.ChatProtocol.decode(body), {
            longs: String,
          })
          if (
            protocol.type === 5 &&
            protocol.messageSync?.some(
              (sync: { clientMid: string; serverMid: string }) =>
                sync.clientMid === String(clientMid) && /^[1-9]\d*$/.test(sync.serverMid),
            )
          ) {
            finish()
          }
        } catch {
          // 其他或无法解析的入站数据不能作为业务回执，不记录消息内容。
        }
      }
      const timer = setTimeout(
        () => finish(new Error('等待 BOSS 消息业务回执超时，发送结果未确认，请勿直接重复发送')),
        15_000,
      )
      signal.addEventListener('abort', onAbort, { once: true })
      client.on('message', onMessage)
      try {
        // retain 必须为 false，避免旧消息留在 topic 上供后续会话重放。
        // MQTT 的浏览器实现支持 Uint8Array，类型声明仍将二进制载荷写为 Buffer。
        client.publish('chat', payload as Buffer, { qos: 1, retain: false }, (error) => {
          if (error) finish(new Error('BOSS 消息发布失败，发送结果未确认，请勿直接重复发送'))
        })
      } catch {
        finish(new Error('BOSS 消息发布失败，发送结果未确认，请勿直接重复发送'))
      }
    })
  }

  /** 路由释放后永久关闭此管理器，取消握手、重连定时器及未完成的回执等待。 */
  async disconnect(): Promise<void> {
    this.disposed = true
    this.cancelReconnect()
    this.retireConnection()
  }
}
