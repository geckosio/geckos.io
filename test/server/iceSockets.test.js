import ConnectionsManager from '../../packages/server/lib/wrtc/connectionsManager.js'
import { createServer } from 'node:http'
import { createSocket } from 'node:dgram'
import geckos from '../../packages/server/lib/index.js'
import { once } from 'node:events'

const bindAddress = '127.0.0.1'

async function freePort() {
  const socket = createSocket('udp4')
  socket.bind(0, bindAddress)
  await once(socket, 'listening')
  const { port } = socket.address()
  socket.close()
  await once(socket, 'close')
  return port
}

test.each([true, false])('reserves a single loopback port with multiplex=%s', async multiplex => {
  const port = await freePort()
  const options = { bindAddress, multiplex, portRange: { min: port, max: port } }
  const manager = new ConnectionsManager(options)
  try {
    const results = await Promise.all([manager.createConnection(), manager.createConnection()])
    expect(results.map(result => result.status)).toEqual(multiplex ? [200, 200] : [200, 503])
    expect(manager.connections.size).toBe(multiplex ? 2 : 1)
    for (const connection of manager.connections.values()) {
      const pc = connection.peerConnection
      while (pc.iceGatheringState !== 'complete') await once(pc, 'icegatheringstatechange')
      const hosts = connection.additionalCandidates.filter(c => c.candidate.includes(' typ host'))
      expect(hosts.map(c => c.candidate.split(' ').slice(4, 6))).toEqual([[bindAddress, String(port)]])
    }
  } finally {
    for (const connection of manager.connections.values()) await connection.close()
    manager.closeListener()
  }
  expect(manager.connections.size).toBe(0)
})

test.each([true, false])('a busy UDP port rejects the offer and frees the slot with multiplex=%s', async multiplex => {
  const socket = createSocket('udp4')
  socket.bind(0, bindAddress)
  await once(socket, 'listening')
  const { port } = socket.address()
  const manager = new ConnectionsManager({ bindAddress, multiplex, portRange: { min: port, max: port } })
  try {
    try {
      const busy = await manager.createConnection()
      expect(busy.status).toBe(503)
      expect(manager.connections.size).toBe(0)
    } finally {
      await new Promise(resolve => socket.close(resolve))
    }

    const retry = await manager.createConnection()
    expect(retry.status).toBe(200)
    const connection = manager.getConnection(retry.connection.id)
    let disconnects = 0
    connection.channel.onDisconnect(() => disconnects++)
    await Promise.all([connection.close(), connection.close()])
    expect(disconnects).toBe(1)
    expect(manager.connections.size).toBe(0)
  } finally {
    for (const connection of manager.connections.values()) await connection.close()
    manager.closeListener()
  }
})

test('a lifetime limit does not set a retransmit count', async () => {
  const manager = new ConnectionsManager({ bindAddress, maxPacketLifeTime: 25, ordered: true })
  try {
    const { connection } = await manager.createConnection()
    const { dataChannel } = manager.getConnection(connection.id).channel
    expect(dataChannel.maxPacketLifeTime).toBe(25)
    expect(dataChannel.maxRetransmits).toBeNull()
    expect(dataChannel.ordered).toBe(true)
  } finally {
    for (const connection of manager.connections.values()) await connection.close()
    manager.closeListener()
  }
})

test('HTTP signaling returns 503 for a busy port and accepts a retry after release', async () => {
  const socket = createSocket('udp4')
  socket.bind(0, bindAddress)
  await once(socket, 'listening')
  const { port } = socket.address()
  const io = geckos({ bindAddress, portRange: { min: port, max: port }, multiplex: false })
  const server = createServer()
  io.addServer(server)
  server.listen(0, bindAddress)
  await once(server, 'listening')
  const url = `http://${bindAddress}:${server.address().port}/.wrtc/v2/connections`
  const post = endpoint => fetch(endpoint, { method: 'POST', headers: { Connection: 'close' } })
  try {
    try {
      const busy = await post(url)
      expect(busy.status).toBe(503)
      expect(await busy.text()).toBe('503: Service Unavailable')
    } finally {
      await new Promise(resolve => socket.close(resolve))
    }
    const retry = await post(url)
    expect(retry.status).toBe(200)
    const { id, localDescription } = await retry.json()
    expect(localDescription.type).toBe('offer')
    expect((await post(`${url}/${id}/close`)).status).toBe(200)
    expect(io.connectionsManager.connections.size).toBe(0)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
