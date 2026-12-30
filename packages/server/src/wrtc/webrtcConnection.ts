import type { RTCIceCandidateInit, RTCPeerConnection } from '@webrtc-node/webrtc'
import type Channel from '../geckos/channel.js'
import { ChannelId } from '../deps.js'
import { EVENTS } from '../deps.js'
import EventEmitter from 'events'

export default class WebRTCConnection extends EventEmitter {
  state: 'open' | 'closed' = 'open'
  public channel!: Channel
  public additionalCandidates: RTCIceCandidateInit[] = []

  constructor(
    public id: string,
    public peerConnection: RTCPeerConnection,
    public connections: Map<ChannelId, WebRTCConnection>,
    public userData: any
  ) {
    super()
  }

  async close(state = 'closed') {
    if (this.state === 'closed') return
    this.state = 'closed'
    this.connections.delete(this.id)
    this.peerConnection.close()
    this.channel.eventEmitter.emit(EVENTS.DISCONNECT, state)
    this.removeAllListeners()
    this.channel.eventEmitter.removeAllListeners()
  }
}
