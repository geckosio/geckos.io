import { jest } from '@jest/globals'
import ServerChannel from '../../packages/server/lib/geckos/channel.js'

const setup = (amount, options = {}) => {
  const readAmount = jest.fn(() => amount)
  const dc = {
    readyState: 'open',
    get bufferedAmount() {
      return readAmount()
    },
    send: jest.fn()
  }
  const channel = new ServerChannel({ id: 'test' }, dc, options, {})
  const drop = jest.fn()
  channel.onDrop(drop)
  return { channel, dc, drop, readAmount }
}

test('drops above the threshold and resumes at the threshold', async () => {
  const { channel, dc, drop, readAmount } = setup(513, { bufferedAmountThreshold: 512 })
  const data = new Uint8Array([42])
  channel.raw.emit(data)
  expect(drop).toHaveBeenCalledWith(expect.objectContaining({ reason: 'DROPPED_FROM_BUFFERING', data }))
  readAmount.mockReturnValue(512)
  channel.raw.emit(data)
  await Promise.resolve()
  expect(dc.send).toHaveBeenCalledTimes(1)
  expect(drop).toHaveBeenCalledTimes(1)
})

test('allows a 16 KiB burst by default and drops above it', async () => {
  const { channel, dc, drop, readAmount } = setup(16384)
  channel.emit('position', 1)
  await Promise.resolve()
  expect(dc.send).toHaveBeenCalledTimes(1)
  readAmount.mockReturnValue(16385)
  channel.emit('position', 2)
  expect(drop).toHaveBeenCalledTimes(1)
})

test.each([0, -1, NaN, Infinity])('uses a zero-byte threshold for %s', bufferedAmountThreshold => {
  const { channel, drop } = setup(1, { bufferedAmountThreshold })
  channel.emit('position', 1)
  expect(drop).toHaveBeenCalledTimes(1)
})

test('bypasses the check when automatic buffering is disabled', async () => {
  const { channel, dc, drop, readAmount } = setup(1024, { autoManageBuffering: false })
  channel.emit('position', 1)
  await Promise.resolve()
  expect(readAmount).not.toHaveBeenCalled()
  expect(dc.send).toHaveBeenCalledTimes(1)
  expect(drop).not.toHaveBeenCalled()
})

test('reliable messages bypass the threshold', async () => {
  const { channel, dc, drop } = setup(1024, { bufferedAmountThreshold: 512 })
  jest.useFakeTimers()
  try {
    channel.emit('position', 1, { reliable: true, runs: 2 })
    await Promise.resolve()
    expect(dc.send).toHaveBeenCalledTimes(1)
    expect(drop).not.toHaveBeenCalled()
  } finally {
    jest.useRealTimers()
  }
})
