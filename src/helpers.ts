import { BigInt, BigDecimal, Bytes, Address } from '@graphprotocol/graph-ts'
import {
  X402AddressSummary,
  X402DailyStats,
  X402Settlement,
  Facilitator
} from '../generated/schema'

// ── Chain config (generated via mustache from config/<network>.json) ─────────
export const CHAIN_ID = BigInt.fromI32(8453)
export const NETWORK = 'eip155:8453'
export const USDC_ADDRESS = Address.fromString('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')
export const USDC_SYMBOL = 'USDC'
export const USDC_DECIMALS = 6

// Transfer event topic: keccak256('Transfer(address,address,uint256)')
export const TRANSFER_TOPIC = Bytes.fromHexString(
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
)

// ── Known escrow recipients ─────────────────────────────────────────────────
// Coinbase Commerce's AuthCaptureEscrow on Base — receives EIP-3009 deposits
// from buyers and later "captures" funds out to per-merchant minimal-proxy
// settlement clones. Surfaced by cross-validating amp-derived/ in 2026-05.
// Source: data/amp-derived/architecture_findings.md
const ESCROW_AUTH_CAPTURE = Address.fromString('0x0e3df9510de65469c4518d7843919c0b8c7a7757')

export function isKnownEscrow(address: Bytes): boolean {
  return address.equals(ESCROW_AUTH_CAPTURE)
}

export const ZERO_BI = BigInt.fromI32(0)
export const ONE_BI = BigInt.fromI32(1)
export const ZERO_BD = BigDecimal.zero()
const SECONDS_PER_DAY = BigInt.fromI32(86400)

// Best practice: pair BigInt (raw) with BigDecimal (human-readable)
const USDC_DIVISOR = BigDecimal.fromString('1000000') // 10^6

export function toDecimal(amount: BigInt): BigDecimal {
  return amount.toBigDecimal().div(USDC_DIVISOR)
}

// ── Bytes ID helpers (best practice: Bytes IDs are 2x more efficient) ───────
export function addressToBytes(address: Address): Bytes {
  return Bytes.fromHexString(address.toHexString())
}

export function makeSummaryId(role: string, address: Bytes): Bytes {
  let prefix = Bytes.fromI32(role == 'PAYER' ? 0 : 1)
  return prefix.concat(address)
}

export function makeDayId(epochDay: BigInt): Bytes {
  return Bytes.fromI32(epochDay.toI32())
}

export function makePaymentId(txHash: Bytes, logIndex: BigInt): Bytes {
  return txHash.concatI32(logIndex.toI32())
}

// ── Facilitator aggregate update ────────────────────────────────────────────
export function updateFacilitatorAggregates(
  facilitator: Facilitator,
  amount: BigInt
): void {
  facilitator.totalSettlements = facilitator.totalSettlements.plus(ONE_BI)
  facilitator.totalVolume = facilitator.totalVolume.plus(amount)
  facilitator.totalVolumeDecimal = facilitator.totalVolumeDecimal.plus(toDecimal(amount))
  facilitator.save()
}

// ── Settlement aggregator (per-tx) ──────────────────────────────────────────
export function upsertSettlement(
  txHash: Bytes,
  blockNumber: BigInt,
  blockTimestamp: BigInt,
  facilitatorId: Bytes,
  amount: BigInt,
  recipient: Bytes
): X402Settlement {
  let settlement = X402Settlement.load(txHash)
  let wasBatchBefore = false
  if (settlement == null) {
    settlement = new X402Settlement(txHash)
    settlement.blockNumber = blockNumber
    settlement.blockTimestamp = blockTimestamp
    settlement.facilitator = facilitatorId
    settlement.authCount = 0
    settlement.totalVolume = ZERO_BI
    settlement.totalVolumeDecimal = ZERO_BD
    settlement.isBatch = false
    settlement.hasEscrowLeg = false
  } else {
    wasBatchBefore = settlement.isBatch
  }
  settlement.authCount = settlement.authCount + 1
  settlement.totalVolume = settlement.totalVolume.plus(amount)
  settlement.totalVolumeDecimal = settlement.totalVolumeDecimal.plus(toDecimal(amount))
  settlement.isBatch = settlement.authCount > 1
  if (isKnownEscrow(recipient)) {
    settlement.hasEscrowLeg = true
  }
  settlement.save()

  if (!wasBatchBefore && settlement.isBatch) {
    bumpBatchTxCounter(blockTimestamp)
  } else if (wasBatchBefore && settlement.isBatch) {
    bumpBatchedPayments(blockTimestamp, ONE_BI)
  }
  return settlement as X402Settlement
}

// ── Address summary (payer or recipient) ────────────────────────────────────
export function updateAddressSummary(
  address: Bytes,
  role: string,
  amount: BigInt,
  timestamp: BigInt
): void {
  let id = makeSummaryId(role, address)
  let summary = X402AddressSummary.load(id)
  let escrow = role == 'RECIPIENT' && isKnownEscrow(address)
  if (summary == null) {
    summary = new X402AddressSummary(id)
    summary.address = address
    summary.role = role
    summary.totalPayments = ZERO_BI
    summary.totalVolume = ZERO_BI
    summary.totalVolumeDecimal = ZERO_BD
    summary.firstPaymentTimestamp = timestamp
  }
  // Defensive init: when grafting from v0.1.x, these fields are null on
  // pre-existing entities. Set them on first v0.2.0+ touch.
  if (summary.isKnownEscrow === null) summary.isKnownEscrow = escrow
  if (summary.escrowDeposits === null) summary.escrowDeposits = ZERO_BI
  if (summary.escrowVolume === null) summary.escrowVolume = ZERO_BI
  summary.totalPayments = summary.totalPayments.plus(ONE_BI)
  summary.totalVolume = summary.totalVolume.plus(amount)
  summary.totalVolumeDecimal = summary.totalVolumeDecimal.plus(toDecimal(amount))
  summary.lastPaymentTimestamp = timestamp
  if (escrow) {
    summary.escrowDeposits = (summary.escrowDeposits as BigInt).plus(ONE_BI)
    summary.escrowVolume = (summary.escrowVolume as BigInt).plus(amount)
  }
  summary.save()
}

// ── Daily stats ──────────────────────────────────────────────────────────────
export function updateDailyStats(
  timestamp: BigInt,
  amount: BigInt,
  isEip3009: bool,
  recipient: Bytes
): void {
  let epochDay = timestamp.div(SECONDS_PER_DAY)
  let dayId = makeDayId(epochDay)

  let stats = X402DailyStats.load(dayId)
  if (stats == null) {
    stats = newDailyStats(dayId, epochDay)
  }
  // Defensive init for grafted v0.1.x daily-stats rows.
  if (stats.batchSettlements === null) stats.batchSettlements = ZERO_BI
  if (stats.batchedPayments === null) stats.batchedPayments = ZERO_BI
  if (stats.escrowDeposits === null) stats.escrowDeposits = ZERO_BI
  if (stats.escrowVolume === null) stats.escrowVolume = ZERO_BI
  if (stats.escrowVolumeDecimal === null) stats.escrowVolumeDecimal = ZERO_BD

  stats.totalPayments = stats.totalPayments.plus(ONE_BI)
  stats.totalVolume = stats.totalVolume.plus(amount)
  stats.totalVolumeDecimal = stats.totalVolumeDecimal.plus(toDecimal(amount))
  if (isEip3009) {
    stats.eip3009Payments = stats.eip3009Payments.plus(ONE_BI)
  } else {
    stats.permit2Payments = stats.permit2Payments.plus(ONE_BI)
  }
  if (isKnownEscrow(recipient)) {
    stats.escrowDeposits = (stats.escrowDeposits as BigInt).plus(ONE_BI)
    stats.escrowVolume = (stats.escrowVolume as BigInt).plus(amount)
    stats.escrowVolumeDecimal = (stats.escrowVolumeDecimal as BigDecimal).plus(toDecimal(amount))
  }
  stats.save()
}

export function bumpBatchedPayments(timestamp: BigInt, count: BigInt): void {
  let epochDay = timestamp.div(SECONDS_PER_DAY)
  let dayId = makeDayId(epochDay)
  let stats = X402DailyStats.load(dayId)
  if (stats == null) {
    stats = newDailyStats(dayId, epochDay)
  }
  if (stats.batchedPayments === null) stats.batchedPayments = ZERO_BI
  stats.batchedPayments = (stats.batchedPayments as BigInt).plus(count)
  stats.save()
}

function bumpBatchTxCounter(timestamp: BigInt): void {
  let epochDay = timestamp.div(SECONDS_PER_DAY)
  let dayId = makeDayId(epochDay)
  let stats = X402DailyStats.load(dayId)
  if (stats == null) {
    stats = newDailyStats(dayId, epochDay)
  }
  if (stats.batchSettlements === null) stats.batchSettlements = ZERO_BI
  if (stats.batchedPayments === null) stats.batchedPayments = ZERO_BI
  stats.batchSettlements = (stats.batchSettlements as BigInt).plus(ONE_BI)
  stats.batchedPayments = (stats.batchedPayments as BigInt).plus(BigInt.fromI32(2))
  stats.save()
}

export function bumpTransferCounters(
  timestamp: BigInt,
  transferCount: BigInt,
  transferVolume: BigInt
): void {
  let epochDay = timestamp.div(SECONDS_PER_DAY)
  let dayId = makeDayId(epochDay)
  let stats = X402DailyStats.load(dayId)
  if (stats == null) {
    stats = newDailyStats(dayId, epochDay)
  }
  stats.transferEvents = stats.transferEvents.plus(transferCount)
  stats.transferVolume = stats.transferVolume.plus(transferVolume)
  stats.transferVolumeDecimal = stats.transferVolumeDecimal.plus(toDecimal(transferVolume))
  stats.save()
}

function newDailyStats(dayId: Bytes, epochDay: BigInt): X402DailyStats {
  let stats = new X402DailyStats(dayId)
  stats.date = epochDayToDateString(epochDay)
  stats.totalPayments = ZERO_BI
  stats.totalVolume = ZERO_BI
  stats.totalVolumeDecimal = ZERO_BD
  stats.eip3009Payments = ZERO_BI
  stats.permit2Payments = ZERO_BI
  stats.batchSettlements = ZERO_BI
  stats.batchedPayments = ZERO_BI
  stats.escrowDeposits = ZERO_BI
  stats.escrowVolume = ZERO_BI
  stats.escrowVolumeDecimal = ZERO_BD
  stats.transferEvents = ZERO_BI
  stats.transferVolume = ZERO_BI
  stats.transferVolumeDecimal = ZERO_BD
  return stats
}

function epochDayToDateString(epochDay: BigInt): string {
  let z = epochDay.toI32() + 719468
  let era = (z >= 0 ? z : z - 146096) / 146097
  let doe = z - era * 146097
  let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365
  let y = yoe + era * 400
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
  let mp = (5 * doy + 2) / 153
  let d = doy - (153 * mp + 2) / 5 + 1
  let m = mp + (mp < 10 ? 3 : -9)
  if (m <= 2) y = y + 1

  let yStr = y.toString()
  let mStr = m < 10 ? '0' + m.toString() : m.toString()
  let dStr = d < 10 ? '0' + d.toString() : d.toString()
  return yStr + '-' + mStr + '-' + dStr
}
