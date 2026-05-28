import { Address, BigInt, Bytes, BigDecimal } from '@graphprotocol/graph-ts'
import {
  assert,
  describe,
  test,
  beforeEach,
  clearStore
} from 'matchstick-as/assembly/index'
import {
  upsertSettlement,
  updateDailyStats,
  updateAddressSummary,
  isKnownEscrow,
  ZERO_BI,
  ZERO_BD
} from '../src/helpers'

const ESCROW = '0x0e3df9510de65469c4518d7843919c0b8c7a7757'
const NON_ESCROW = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
const FACILITATOR = '0x6d491609de68bdeca0d87483b88437cdf05284c8'

function bytes(hex: string): Bytes {
  return Bytes.fromHexString(hex)
}

function ts(): BigInt {
  // Fixed timestamp inside epoch day 20598 (2026-05-19 00:00:00 UTC)
  return BigInt.fromI32(1779580800)
}

describe('isKnownEscrow', () => {
  test('returns true for Coinbase Commerce AuthCaptureEscrow', () => {
    assert.assertTrue(isKnownEscrow(bytes(ESCROW)))
  })

  test('returns false for random address', () => {
    assert.assertTrue(!isKnownEscrow(bytes(NON_ESCROW)))
  })
})

describe('upsertSettlement (batch detection)', () => {
  beforeEach(() => {
    clearStore()
  })

  test('single-auth tx → authCount=1, isBatch=false, hasEscrowLeg=false', () => {
    let txHash = bytes('0xaaaa00000000000000000000000000000000000000000000000000000000aaaa')
    upsertSettlement(
      txHash,
      BigInt.fromI32(45000000),
      ts(),
      bytes(FACILITATOR),
      BigInt.fromI32(1_000_000), // 1 USDC
      bytes(NON_ESCROW)
    )

    let id = txHash.toHexString()
    assert.fieldEquals('X402Settlement', id, 'authCount', '1')
    assert.fieldEquals('X402Settlement', id, 'isBatch', 'false')
    assert.fieldEquals('X402Settlement', id, 'hasEscrowLeg', 'false')
    assert.fieldEquals('X402Settlement', id, 'totalVolume', '1000000')
  })

  test('two auths same tx → authCount=2, isBatch=true', () => {
    let txHash = bytes('0xbbbb00000000000000000000000000000000000000000000000000000000bbbb')
    upsertSettlement(txHash, BigInt.fromI32(45000000), ts(), bytes(FACILITATOR), BigInt.fromI32(1_000_000), bytes(NON_ESCROW))
    upsertSettlement(txHash, BigInt.fromI32(45000000), ts(), bytes(FACILITATOR), BigInt.fromI32(2_000_000), bytes(NON_ESCROW))

    let id = txHash.toHexString()
    assert.fieldEquals('X402Settlement', id, 'authCount', '2')
    assert.fieldEquals('X402Settlement', id, 'isBatch', 'true')
    assert.fieldEquals('X402Settlement', id, 'totalVolume', '3000000')
  })

  test('escrow leg flag flips true if any auth in tx is to escrow', () => {
    let txHash = bytes('0xcccc00000000000000000000000000000000000000000000000000000000cccc')
    upsertSettlement(txHash, BigInt.fromI32(45000000), ts(), bytes(FACILITATOR), BigInt.fromI32(1_000_000), bytes(NON_ESCROW))
    assert.fieldEquals('X402Settlement', txHash.toHexString(), 'hasEscrowLeg', 'false')
    upsertSettlement(txHash, BigInt.fromI32(45000000), ts(), bytes(FACILITATOR), BigInt.fromI32(1_000_000), bytes(ESCROW))
    assert.fieldEquals('X402Settlement', txHash.toHexString(), 'hasEscrowLeg', 'true')
  })

  test('20-auth batch (largest seen in amp-derived) tallies correctly', () => {
    let txHash = bytes('0xdddd00000000000000000000000000000000000000000000000000000000dddd')
    for (let i = 0; i < 20; i++) {
      upsertSettlement(
        txHash,
        BigInt.fromI32(45000000),
        ts(),
        bytes(FACILITATOR),
        BigInt.fromI32(1_000_000),
        bytes(NON_ESCROW)
      )
    }
    let id = txHash.toHexString()
    assert.fieldEquals('X402Settlement', id, 'authCount', '20')
    assert.fieldEquals('X402Settlement', id, 'isBatch', 'true')
    assert.fieldEquals('X402Settlement', id, 'totalVolume', '20000000')
  })
})

describe('daily batch counter consistency', () => {
  beforeEach(() => {
    clearStore()
  })

  test('batchedPayments = sum of auths in batch txs (this is the critical invariant)', () => {
    // Three transactions on the same day:
    //   tx1: 1 auth   (not a batch)
    //   tx2: 3 auths  (batch — contributes 3 to batchedPayments, 1 to batchSettlements)
    //   tx3: 5 auths  (batch — contributes 5 to batchedPayments, 1 to batchSettlements)
    // Expected: batchSettlements=2, batchedPayments=8
    let t = ts()
    let recipient = bytes(NON_ESCROW)

    let tx1 = bytes('0x1111000000000000000000000000000000000000000000000000000000001111')
    upsertSettlement(tx1, BigInt.fromI32(45000000), t, bytes(FACILITATOR), BigInt.fromI32(1_000_000), recipient)
    updateDailyStats(t, BigInt.fromI32(1_000_000), true, recipient)

    let tx2 = bytes('0x2222000000000000000000000000000000000000000000000000000000002222')
    for (let i = 0; i < 3; i++) {
      upsertSettlement(tx2, BigInt.fromI32(45000000), t, bytes(FACILITATOR), BigInt.fromI32(1_000_000), recipient)
      updateDailyStats(t, BigInt.fromI32(1_000_000), true, recipient)
    }

    let tx3 = bytes('0x3333000000000000000000000000000000000000000000000000000000003333')
    for (let i = 0; i < 5; i++) {
      upsertSettlement(tx3, BigInt.fromI32(45000000), t, bytes(FACILITATOR), BigInt.fromI32(1_000_000), recipient)
      updateDailyStats(t, BigInt.fromI32(1_000_000), true, recipient)
    }

    // Daily stats id = Bytes.fromI32(epochDay). Epoch day for 2026-05-19 ≈ 20598.
    let dayId = Bytes.fromI32(BigInt.fromI32(1779580800).div(BigInt.fromI32(86400)).toI32())
    assert.fieldEquals('X402DailyStats', dayId.toHexString(), 'batchSettlements', '2')
    assert.fieldEquals('X402DailyStats', dayId.toHexString(), 'batchedPayments', '8')
    assert.fieldEquals('X402DailyStats', dayId.toHexString(), 'totalPayments', '9')
  })

  test('escrow deposits and volume accumulate on daily stats', () => {
    let t = ts()
    let escrow = bytes(ESCROW)
    let nonEscrow = bytes(NON_ESCROW)

    updateDailyStats(t, BigInt.fromI32(5_000_000), true, escrow)       // $5 to escrow
    updateDailyStats(t, BigInt.fromI32(10_000_000), true, nonEscrow)   // $10 elsewhere
    updateDailyStats(t, BigInt.fromI32(2_000_000), true, escrow)       // $2 to escrow

    let dayId = Bytes.fromI32(BigInt.fromI32(1779580800).div(BigInt.fromI32(86400)).toI32())
    assert.fieldEquals('X402DailyStats', dayId.toHexString(), 'escrowDeposits', '2')
    assert.fieldEquals('X402DailyStats', dayId.toHexString(), 'escrowVolume', '7000000')
    assert.fieldEquals('X402DailyStats', dayId.toHexString(), 'totalPayments', '3')
    assert.fieldEquals('X402DailyStats', dayId.toHexString(), 'totalVolume', '17000000')
  })
})

describe('per-address escrow flagging', () => {
  beforeEach(() => {
    clearStore()
  })

  test('RECIPIENT summary on escrow marks isKnownEscrow and bumps escrow counters', () => {
    let t = ts()
    updateAddressSummary(bytes(ESCROW), 'RECIPIENT', BigInt.fromI32(10_000_000), t)
    updateAddressSummary(bytes(ESCROW), 'RECIPIENT', BigInt.fromI32(5_000_000), t)

    // Recipient role prefix is 1 (Bytes.fromI32(1) = '0x01000000' little-endian).
    let prefix = Bytes.fromI32(1)
    let id = prefix.concat(bytes(ESCROW))
    assert.fieldEquals('X402AddressSummary', id.toHexString(), 'isKnownEscrow', 'true')
    assert.fieldEquals('X402AddressSummary', id.toHexString(), 'escrowDeposits', '2')
    assert.fieldEquals('X402AddressSummary', id.toHexString(), 'escrowVolume', '15000000')
    assert.fieldEquals('X402AddressSummary', id.toHexString(), 'totalPayments', '2')
  })

  test('PAYER summary on escrow address (e.g. a refund) does NOT mark isKnownEscrow', () => {
    let t = ts()
    updateAddressSummary(bytes(ESCROW), 'PAYER', BigInt.fromI32(1_000_000), t)

    let prefix = Bytes.fromI32(0)
    let id = prefix.concat(bytes(ESCROW))
    assert.fieldEquals('X402AddressSummary', id.toHexString(), 'isKnownEscrow', 'false')
    assert.fieldEquals('X402AddressSummary', id.toHexString(), 'escrowDeposits', '0')
  })

  test('RECIPIENT summary on non-escrow address has isKnownEscrow=false and zero escrow counters', () => {
    let t = ts()
    updateAddressSummary(bytes(NON_ESCROW), 'RECIPIENT', BigInt.fromI32(1_000_000), t)

    let prefix = Bytes.fromI32(1)
    let id = prefix.concat(bytes(NON_ESCROW))
    assert.fieldEquals('X402AddressSummary', id.toHexString(), 'isKnownEscrow', 'false')
    assert.fieldEquals('X402AddressSummary', id.toHexString(), 'escrowDeposits', '0')
    assert.fieldEquals('X402AddressSummary', id.toHexString(), 'escrowVolume', '0')
  })
})
