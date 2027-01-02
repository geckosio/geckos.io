import { ChannelId, ServerOptions } from '../deps.js'
import { RTCPeerConnection, nonstandard } from '@webrtc-node/webrtc'
import type { IncomingMessage, OutgoingMessage } from 'http'
import CreateDataChannel from '../geckos/channel.js'
import WebRTCConnection from './webrtcConnection.js'
import { isIP } from 'node:net'
import { makeRandomId } from '../deps.js'

export default class ConnectionsManagerServer {
  connections: Map<ChannelId, WebRTCConnection> = new Map()

  private listener?: nonstandard.IceUdpMuxListener

  constructor(public options: ServerOptions) {}

  closeListener() {
    this.listener?.close()
    this.listener = undefined
  }

  private configureSocket(pc: RTCPeerConnection, portRange: ServerOptions['portRange']) {
    const { multiplex = true, bindAddress } = this.options
    if (!multiplex || bindAddress === undefined) {
      nonstandard.configurePeerConnection(pc, { enableIceUdpMux: multiplex, portRange, bindAddress })
      return true
    }

    if (!isIP(bindAddress)) throw new TypeError('Invalid bindAddress')
    if (!this.listener) {
      const min = portRange?.min ?? 0
      const max = portRange?.max ?? 0
      if (portRange && (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > 65535 || min > max)) {
        throw new RangeError('Invalid UDP port range')
      }
      for (let port = min; port <= max; port++) {
        try {
          this.listener = new nonstandard.IceUdpMuxListener(port, bindAddress)
          break
        } catch {
          if (port === max) return false
        }
      }
    }
    if (!this.listener) return false
    nonstandard.configurePeerConnection(pc, { enableIceUdpMux: true, iceUdpMuxPort: this.listener.port() })
    return true
  }

  private createId(): string {
    let id = makeRandomId(24)

    while (this.connections.has(id)) id = makeRandomId(24)

    return id
  }

  getConnection(id: ChannelId): WebRTCConnection | undefined {
    return this.connections.get(id)
  }

  getConnections() {
    return this.connections
  }

  private async getUserData(authorization: string | undefined, request: IncomingMessage, response: OutgoingMessage) {
    // check authorization and get userData
    let userData = {}
    if (this.options?.authorization) {
      if (typeof this.options.authorization !== 'function') {
        console.log('[warning] Authorization is not a function!?')
        return { _statusCode: 500 }
      }

      const res = await this.options.authorization(authorization, request, response)
      if (typeof res === 'boolean' && res) userData = {}
      else if (typeof res === 'boolean' && !res) return { _statusCode: 401 }
      else if (typeof res === 'number' && res >= 100 && res < 600) return { _statusCode: res }
      else userData = res
    }

    return userData
  }

  async createConnection(authorization: string | undefined, request: IncomingMessage, response: OutgoingMessage) {
    // get userData
    const userData: any = await this.getUserData(authorization, request, response)
    if (userData._statusCode) return { userData, status: userData._statusCode }

    // Reserve capacity before yielding to the offer. Some systems can bind the
    // same port twice on different address families, leaving an unreachable peer.
    const { portRange: range, multiplex = true } = this.options
    const portRange = range && { min: Math.max(1025, range.min), max: Math.min(65535, range.max) }
    if (!multiplex && portRange && this.connections.size >= portRange.max - portRange.min + 1) {
      return { userData, status: 503 }
    }
    const newId = this.createId()

    const {
      ordered = false,
      label = 'geckos.io',
      iceServers = [],
      iceTransportPolicy = 'all',
      maxPacketLifeTime,
      maxRetransmits = maxPacketLifeTime == null ? 0 : undefined
    } = this.options
    const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy })
    try {
      if (!this.configureSocket(pc, portRange)) {
        pc.close()
        return { userData, status: 503 }
      }
      const connection = new WebRTCConnection(newId, pc, this.connections, userData)
      const dc = pc.createDataChannel(label, { ordered, maxPacketLifeTime, maxRetransmits })
      connection.channel = new CreateDataChannel(connection, dc, this.options, userData)
      pc.onconnectionstatechange = () => {
        const state = pc.connectionState
        if (state === 'disconnected' || state === 'failed' || state === 'closed') {
          void this.deleteConnection(connection, state)
        }
      }
      // A local offer can resolve before ICE binds its socket. Keep trickling
      // candidates but don't hand out an unreachable connection on bind failure.
      const bound = new Promise<boolean>(resolve => {
        pc.onicecandidate = ({ candidate }) => {
          if (candidate?.candidate) connection.additionalCandidates.push(candidate.toJSON())
          resolve(true)
        }
        pc.onicecandidateerror = event => {
          if (event.errorCode === 701 && !event.url) resolve(false)
        }
      })
      this.connections.set(newId, connection)
      await pc.setLocalDescription()
      const localDescription = pc.localDescription
      if (!localDescription) throw new Error('Missing local offer')
      if (!(await bound)) {
        await connection.close('failed')
        return { userData, status: 503 }
      }
      return { connection: { id: newId, localDescription }, userData, status: 200 }
    } catch (error) {
      this.connections.delete(newId)
      pc.close()
      throw error
    }
  }

  async deleteConnection(connection: WebRTCConnection, state: string) {
    await connection.close(state)
  }
}
