/**
 * 🛡️ [Scout Entitlements & Offline Ed25519 License Center]
 * services/scoutEntitlements.ts
 *
 * 集中式带单侦察兵版本权限表、稳定硬件机器码生成、Ed25519 离线公钥验签与本地持久化中心。
 * 仅内置 Ed25519 公钥，绝不包含私钥；支持有效期内提前续费自动累加剩余天数。
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ENABLE_COMMERCIAL_LIMIT } from '../config/commercialConfig';

export type ScoutTier =
  | 'TRIAL'
  | 'BASIC'
  | 'INTERMEDIATE'
  | 'ADVANCED'
  | 'VIP'
  | 'INSTITUTION';

export type ScoutReminderLevel = 'NONE' | 'WARNING' | 'URGENT' | 'EXPIRED';

export interface ScoutTierSpec {
  tier: ScoutTier;
  name: string;
  priceUsdt: number;
  priceLabel: string;
  defaultDurationDays: number;
  maxSimScouts: number;
  maxLiveScouts: number;
  maxHiddenReadOnlyScouts: number;
  antiLiqIncluded: boolean;
}

export const SCOUT_TIER_SPECS: Record<ScoutTier, ScoutTierSpec> = {
  TRIAL: {
    tier: 'TRIAL',
    name: '免费试用版',
    priceUsdt: 0,
    priceLabel: '免费试用7天',
    defaultDurationDays: 7,
    maxSimScouts: 8,
    maxLiveScouts: 0,
    maxHiddenReadOnlyScouts: 0,
    antiLiqIncluded: false,
  },
  BASIC: {
    tier: 'BASIC',
    name: '普通版',
    priceUsdt: 29,
    priceLabel: '29U',
    defaultDurationDays: 30,
    maxSimScouts: 8,
    maxLiveScouts: 2,
    maxHiddenReadOnlyScouts: 1,
    antiLiqIncluded: false,
  },
  INTERMEDIATE: {
    tier: 'INTERMEDIATE',
    name: '中级版',
    priceUsdt: 69,
    priceLabel: '69U',
    defaultDurationDays: 30,
    maxSimScouts: 12,
    maxLiveScouts: 5,
    maxHiddenReadOnlyScouts: 3,
    antiLiqIncluded: false,
  },
  ADVANCED: {
    tier: 'ADVANCED',
    name: '高级版',
    priceUsdt: 129,
    priceLabel: '129U',
    defaultDurationDays: 30,
    maxSimScouts: 20,
    maxLiveScouts: 12,
    maxHiddenReadOnlyScouts: 8,
    antiLiqIncluded: true,
  },
  VIP: {
    tier: 'VIP',
    name: '尊享版',
    priceUsdt: 299,
    priceLabel: '299U',
    defaultDurationDays: 30,
    maxSimScouts: 40,
    maxLiveScouts: 30,
    maxHiddenReadOnlyScouts: 999,
    antiLiqIncluded: true,
  },
  INSTITUTION: {
    tier: 'INSTITUTION',
    name: '机构版',
    priceUsdt: 699,
    priceLabel: '699U起',
    defaultDurationDays: 30,
    maxSimScouts: 999,
    maxLiveScouts: 999,
    maxHiddenReadOnlyScouts: 999,
    antiLiqIncluded: true,
  },
};

export interface ScoutEntitlementState {
  tier: ScoutTier;
  tierName: string;
  maxSimScouts: number;
  maxLiveScouts: number;
  maxHiddenReadOnlyScouts: number;
  antiLiqIncluded: boolean;
  antiLiqAddon: boolean;
  antiLiqEnabled: boolean;
  expiresAt: number;
  machineId: string;
  activatedAt: number;
  licenseId?: string;
}

export interface ScoutLicenseStatusResponse extends ScoutEntitlementState {
  isExpired: boolean;
  remainingMs: number;
  remainingDays: number;
  remainingHours: number;
  reminderLevel: ScoutReminderLevel;
  reminderStage: 0 | 1 | 2 | 3;
  reminderMessage: string;
  tiers: ScoutTierSpec[];
}

export interface ScoutLicensePayload {
  v?: number;
  licenseId?: string;
  tier: ScoutTier;
  machineId: string;
  expiresAt: number;
  issuedAt?: number;
  durationDays?: number;
  antiLiqAddon?: boolean;
  requestNo?: string;
  customerEmail?: string;
}

interface PersistedScoutLicenseFile {
  version: number;
  machineId: string;
  tier: ScoutTier;
  antiLiqAddon: boolean;
  trialStartedAt: number;
  activatedAt: number;
  expiresAt: number;
  stackedBonusMs: number;
  lastToken?: string;
  licenseId?: string;
  redeemedDigests: string[];
  updatedAt: number;
}

// 仅内置 Ed25519 公钥（SPKI PEM），严禁在客户端/服务端代码内嵌任何签名私钥
const DEFAULT_SCOUT_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAsIhGukTVau5KH+RzyocN4xSfeHTxI18GaHzIgU8bPJs=',
  '-----END PUBLIC KEY-----',
].join('\n');

const DAY_MS = 24 * 60 * 60 * 1000;
const LICENSE_FILE_PATH = path.join(process.cwd(), 'scout_license.json');
let cachedMachineId: string | null = null;

function getPublicKeyPem(): string {
  const envKey = process.env.SCOUT_LICENSE_PUBLIC_KEY_PEM;
  if (envKey && envKey.includes('BEGIN PUBLIC KEY')) {
    return envKey.replace(/\\n/g, '\n').trim();
  }
  return DEFAULT_SCOUT_PUBLIC_KEY_PEM;
}

function isValidTier(value: any): value is ScoutTier {
  return typeof value === 'string' && value in SCOUT_TIER_SPECS;
}

/**
 * 获取稳定的本机硬件机器码（基于操作系统与硬件指纹做 SHA-256 哈希，输出 M5-XXXX-XXXX-XXXX）
 */
export function getMachineId(): string {
  if (cachedMachineId) return cachedMachineId;

  const parts: string[] = [];
  try {
    parts.push(`platform:${os.platform()}`);
    parts.push(`arch:${os.arch()}`);
    parts.push(`hostname:${os.hostname()}`);

    const cpus = os.cpus();
    if (Array.isArray(cpus) && cpus.length > 0) {
      parts.push(`cpu:${cpus[0].model || 'unknown'}:${cpus.length}`);
    }

    // 读取物理网卡 MAC（排除虚拟/回环接口并排序以保持稳定性）
    const nets = os.networkInterfaces();
    const macs: string[] = [];
    for (const ifName of Object.keys(nets)) {
      const addrs = nets[ifName] || [];
      for (const addr of addrs) {
        if (!addr.internal && addr.mac && addr.mac !== '00:00:00:00:00:00') {
          macs.push(addr.mac.toLowerCase());
        }
      }
    }
    if (macs.length > 0) {
      parts.push(`macs:${Array.from(new Set(macs)).sort().join(',')}`);
    }

    // Linux/桌面环境额外读取系统 machine-id（若存在）增强唯一性
    if (fs.existsSync('/etc/machine-id')) {
      const sysMid = fs.readFileSync('/etc/machine-id', 'utf-8').trim();
      if (sysMid) parts.push(`sysmid:${sysMid}`);
    }

    if (process.env.SCOUT_MACHINE_SALT) {
      parts.push(`salt:${process.env.SCOUT_MACHINE_SALT}`);
    }
  } catch (_) {
    parts.push(`fallback:${os.hostname()}:${os.platform()}`);
  }

  const digest = crypto.createHash('sha256').update(parts.join('|')).digest('hex').toUpperCase();
  cachedMachineId = `M5-${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}`;
  return cachedMachineId;
}

function parseRawLicenseToken(rawToken: string): {
  payloadB64: string;
  payloadBytes: Buffer;
  payload: ScoutLicensePayload;
  signatureBytes: Buffer;
  tokenDigest: string;
} {
  const trimmed = String(rawToken || '').trim();
  if (!trimmed) {
    throw new Error('授权码不能为空');
  }

  let payloadB64 = '';
  let sigB64 = '';

  if (trimmed.startsWith('{')) {
    let obj: any;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      throw new Error('授权码 JSON 格式无效');
    }
    if (typeof obj?.payload === 'string' && typeof obj?.signature === 'string') {
      payloadB64 = obj.payload.trim();
      sigB64 = obj.signature.trim();
    } else if (typeof obj?.data === 'string' && typeof obj?.sig === 'string') {
      payloadB64 = obj.data.trim();
      sigB64 = obj.sig.trim();
    } else {
      throw new Error('授权码缺少 payload 或 signature 字段');
    }
  } else {
    const parts = trimmed.split('.');
    if (parts.length === 3 && (parts[0] === 'S5' || parts[0] === 'SCOUT5')) {
      payloadB64 = parts[1];
      sigB64 = parts[2];
    } else if (parts.length === 2) {
      payloadB64 = parts[0];
      sigB64 = parts[1];
    } else {
      throw new Error('授权码格式无效，应为 S5.<payload>.<signature>');
    }
  }

  if (!payloadB64 || !sigB64) {
    throw new Error('授权码内容不完整');
  }

  const payloadBytes = Buffer.from(payloadB64, 'base64url');
  const signatureBytes = Buffer.from(sigB64, 'base64url');
  if (payloadBytes.length === 0 || signatureBytes.length !== 64) {
    throw new Error('授权码签名长度或编码无效');
  }

  let payload: ScoutLicensePayload;
  try {
    payload = JSON.parse(payloadBytes.toString('utf-8'));
  } catch {
    throw new Error('授权码载荷解析失败');
  }

  const tokenDigest = crypto
    .createHash('sha256')
    .update(`${payloadB64}.${sigB64}`)
    .digest('hex');

  return { payloadB64, payloadBytes, payload, signatureBytes, tokenDigest };
}

/**
 * 离线 Ed25519 公钥验签核心函数：
 * 验证数字签名、本机机器码、有效期、档位及 antiLiqAddon 标识。
 */
export function verifyOfflineScoutLicense(
  rawToken: string,
  expectedMachineId: string = getMachineId(),
  options?: { ignoreExpiry?: boolean }
): {
  valid: boolean;
  error?: string;
  payload?: ScoutLicensePayload;
  tokenDigest?: string;
} {
  try {
    const { payloadBytes, payload, signatureBytes, tokenDigest } = parseRawLicenseToken(rawToken);
    const publicKey = crypto.createPublicKey(getPublicKeyPem());

    const isVerified = crypto.verify(null, payloadBytes, publicKey, signatureBytes);
    if (!isVerified) {
      return { valid: false, error: '授权码数字签名验证失败，可能已被篡改或公钥不匹配' };
    }

    if (!payload || typeof payload !== 'object') {
      return { valid: false, error: '授权码载荷结构异常' };
    }

    if (!isValidTier(payload.tier)) {
      return { valid: false, error: `无效的授权档位: ${String((payload as any).tier)}` };
    }

    const tokenMachine = String(payload.machineId || '').trim().toUpperCase();
    const localMachine = String(expectedMachineId || '').trim().toUpperCase();
    if (!tokenMachine || tokenMachine !== localMachine) {
      return {
        valid: false,
        error: `机器码不匹配（授权码绑定: ${tokenMachine || '未知'}，当前设备: ${localMachine}）`,
      };
    }

    const expiresAt = Number(payload.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
      return { valid: false, error: '授权码缺少有效到期时间' };
    }

    if (!options?.ignoreExpiry && expiresAt <= Date.now()) {
      return { valid: false, error: '该授权码已超过有效期，请申请新授权码' };
    }

    if (payload.durationDays !== undefined) {
      const days = Number(payload.durationDays);
      if (!Number.isFinite(days) || days <= 0 || days > 3650) {
        return { valid: false, error: '授权码天数配置异常' };
      }
    }

    return {
      valid: true,
      payload: {
        ...payload,
        machineId: tokenMachine,
        expiresAt,
        antiLiqAddon: Boolean(payload.antiLiqAddon),
      },
      tokenDigest,
    };
  } catch (err: any) {
    return {
      valid: false,
      error: err?.message || '授权码解析或验签异常',
    };
  }
}

function saveLicenseFileSafe(data: PersistedScoutLicenseFile): void {
  try {
    const tmpPath = `${LICENSE_FILE_PATH}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmpPath, LICENSE_FILE_PATH);
  } catch (err) {
    console.error('[ScoutEntitlements] 保存 scout_license.json 失败:', err);
  }
}

function createInitialTrialRecord(machineId: string): PersistedScoutLicenseFile {
  const now = Date.now();
  return {
    version: 1,
    machineId,
    tier: 'TRIAL',
    antiLiqAddon: false,
    trialStartedAt: now,
    activatedAt: now,
    expiresAt: now + SCOUT_TIER_SPECS.TRIAL.defaultDurationDays * DAY_MS,
    stackedBonusMs: 0,
    redeemedDigests: [],
    updatedAt: now,
  };
}

function loadOrInitializeLicenseRecord(): PersistedScoutLicenseFile {
  const machineId = getMachineId();

  if (!fs.existsSync(LICENSE_FILE_PATH)) {
    const initial = createInitialTrialRecord(machineId);
    saveLicenseFileSafe(initial);
    return initial;
  }

  try {
    const raw = fs.readFileSync(LICENSE_FILE_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<PersistedScoutLicenseFile>;

    if (!parsed || typeof parsed !== 'object' || !isValidTier(parsed.tier)) {
      const reset = createInitialTrialRecord(machineId);
      saveLicenseFileSafe(reset);
      return reset;
    }

    // 校验机器码一致；若被复制到另一台设备，禁止继承原付费授权
    if (String(parsed.machineId || '').toUpperCase() !== machineId) {
      const reset = createInitialTrialRecord(machineId);
      saveLicenseFileSafe(reset);
      return reset;
    }

    // 付费档位启动时进行离线签名复核，防止本地 JSON 被手工篡改提权
    if (parsed.tier !== 'TRIAL') {
      if (!parsed.lastToken) {
        return {
          ...createInitialTrialRecord(machineId),
          expiresAt: Date.now() - 1000,
          trialStartedAt: Number(parsed.trialStartedAt) || Date.now() - 8 * DAY_MS,
        };
      }
      const check = verifyOfflineScoutLicense(parsed.lastToken, machineId, { ignoreExpiry: true });
      if (!check.valid || !check.payload) {
        return {
          version: 1,
          machineId,
          tier: isValidTier(parsed.tier) ? parsed.tier : 'TRIAL',
          antiLiqAddon: false,
          trialStartedAt: Number(parsed.trialStartedAt) || Date.now(),
          activatedAt: Number(parsed.activatedAt) || Date.now(),
          expiresAt: Math.min(Number(parsed.expiresAt) || 0, Date.now()),
          stackedBonusMs: 0,
          lastToken: parsed.lastToken,
          licenseId: parsed.licenseId,
          redeemedDigests: Array.isArray(parsed.redeemedDigests) ? parsed.redeemedDigests.slice(-50) : [],
          updatedAt: Date.now(),
        };
      }

      const stackedBonusMs = Math.min(Math.max(0, Number(parsed.stackedBonusMs) || 0), 3650 * DAY_MS);
      const verifiedCeiling = check.payload.expiresAt + stackedBonusMs;
      return {
        version: 1,
        machineId,
        tier: check.payload.tier,
        antiLiqAddon: Boolean(check.payload.antiLiqAddon),
        trialStartedAt: Number(parsed.trialStartedAt) || Date.now(),
        activatedAt: Number(parsed.activatedAt) || Date.now(),
        expiresAt: Math.min(Number(parsed.expiresAt) || verifiedCeiling, verifiedCeiling),
        stackedBonusMs,
        lastToken: parsed.lastToken,
        licenseId: check.payload.licenseId || parsed.licenseId,
        redeemedDigests: Array.isArray(parsed.redeemedDigests) ? parsed.redeemedDigests.slice(-50) : [],
        updatedAt: Number(parsed.updatedAt) || Date.now(),
      };
    }

    // 试用期防篡改封顶校验（最多不超过 trialStartedAt + 7 天）
    const trialStart = Number(parsed.trialStartedAt) || Number(parsed.activatedAt) || Date.now();
    const maxTrialExpiry = trialStart + SCOUT_TIER_SPECS.TRIAL.defaultDurationDays * DAY_MS;
    return {
      version: 1,
      machineId,
      tier: 'TRIAL',
      antiLiqAddon: false,
      trialStartedAt: trialStart,
      activatedAt: Number(parsed.activatedAt) || trialStart,
      expiresAt: Math.min(Number(parsed.expiresAt) || maxTrialExpiry, maxTrialExpiry),
      stackedBonusMs: 0,
      redeemedDigests: Array.isArray(parsed.redeemedDigests) ? parsed.redeemedDigests.slice(-50) : [],
      updatedAt: Number(parsed.updatedAt) || Date.now(),
    };
  } catch {
    const reset = createInitialTrialRecord(machineId);
    saveLicenseFileSafe(reset);
    return reset;
  }
}

function buildStatusFromRecord(record: PersistedScoutLicenseFile): ScoutLicenseStatusResponse {
  const now = Date.now();
  const spec = SCOUT_TIER_SPECS[record.tier] || SCOUT_TIER_SPECS.TRIAL;
  const remainingMs = Math.max(0, record.expiresAt - now);
  const isExpired = remainingMs <= 0;
  const remainingDays = isExpired ? 0 : Math.ceil(remainingMs / DAY_MS);
  const remainingHours = isExpired ? 0 : Math.ceil(remainingMs / (60 * 60 * 1000));

  let reminderLevel: ScoutReminderLevel = 'NONE';
  let reminderStage: 0 | 1 | 2 | 3 = 0;
  let reminderMessage = `当前【${spec.name}】授权正常，剩余 ${remainingDays} 天`;

  if (isExpired) {
    reminderLevel = 'EXPIRED';
    reminderStage = 3;
    reminderMessage = `【${spec.name}】授权已到期，请提交续费申请并激活新授权码`;
  } else if (remainingDays <= 3) {
    reminderLevel = 'URGENT';
    reminderStage = 2;
    reminderMessage = `紧急提醒：当前【${spec.name}】授权仅剩 ${remainingDays} 天（约 ${remainingHours} 小时），提前续费将自动累加剩余天数`;
  } else if (remainingDays <= 7) {
    reminderLevel = 'WARNING';
    reminderStage = 1;
    reminderMessage = `续费预警：当前【${spec.name}】授权将在 ${remainingDays} 天后到期，提前续费可无缝累加剩余天数`;
  }

  const antiLiqAddon = Boolean(record.antiLiqAddon);
  const antiLiqEnabled = spec.antiLiqIncluded || antiLiqAddon;

  return {
    tier: spec.tier,
    tierName: spec.name,
    maxSimScouts: spec.maxSimScouts,
    maxLiveScouts: spec.maxLiveScouts,
    maxHiddenReadOnlyScouts: spec.maxHiddenReadOnlyScouts,
    antiLiqIncluded: spec.antiLiqIncluded,
    antiLiqAddon,
    antiLiqEnabled,
    expiresAt: record.expiresAt,
    machineId: record.machineId,
    activatedAt: record.activatedAt,
    licenseId: record.licenseId,
    isExpired,
    remainingMs,
    remainingDays,
    remainingHours,
    reminderLevel,
    reminderStage,
    reminderMessage,
    tiers: Object.values(SCOUT_TIER_SPECS),
  };
}

export function getScoutLicenseStatus(): ScoutLicenseStatusResponse {
  const record = loadOrInitializeLicenseRecord();
  const baseStatus = buildStatusFromRecord(record);

  if (!ENABLE_COMMERCIAL_LIMIT) {
    // 开关关闭（开发/内测阶段）：放行全部通道、模拟/实盘槽位与防爆仓联动，保留底层真实授权记录以便随时切回
    return {
      ...baseStatus,
      tierName: baseStatus.tier === 'TRIAL' ? `${baseStatus.tierName} (内测全功能放行)` : baseStatus.tierName,
      maxSimScouts: Math.max(baseStatus.maxSimScouts, 999),
      maxLiveScouts: Math.max(baseStatus.maxLiveScouts, 999),
      maxHiddenReadOnlyScouts: Math.max(baseStatus.maxHiddenReadOnlyScouts, 999),
      antiLiqIncluded: true,
      antiLiqEnabled: true,
      isExpired: false,
      reminderLevel: 'NONE',
      reminderStage: 0,
      reminderMessage: '当前处于内测全功能放行模式（1~8 路侦察兵小号只读 API、实盘席位与防爆仓护航均已开放）',
    };
  }

  return baseStatus;
}

/**
 * 激活离线授权码：
 * 1. 验证 Ed25519 公钥签名、机器码、有效期、档位与 antiLiqAddon；
 * 2. 防重放（同一授权码不可重复累加）；
 * 3. 若当前付费授权仍在有效期内，提前续费时自动累加剩余天数；
 * 4. 持久化至 scout_license.json 并返回最新权限状态。
 */
export function activateScoutLicense(rawLicenseCode: string): {
  success: boolean;
  error?: string;
  stackedDaysAdded?: number;
  status?: ScoutLicenseStatusResponse;
} {
  const record = loadOrInitializeLicenseRecord();
  const verification = verifyOfflineScoutLicense(rawLicenseCode, record.machineId);
  if (!verification.valid || !verification.payload || !verification.tokenDigest) {
    return {
      success: false,
      error: verification.error || '授权码验签失败',
    };
  }

  const payload = verification.payload;
  const tokenDigest = verification.tokenDigest;

  if (record.redeemedDigests.includes(tokenDigest)) {
    return {
      success: false,
      error: '该授权码已激活过，不可重复激活累加天数',
    };
  }

  const now = Date.now();
  const spec = SCOUT_TIER_SPECS[payload.tier];
  const baseExpiresAt = payload.durationDays
    ? now + payload.durationDays * DAY_MS
    : payload.expiresAt;

  // 有效期内提前续费时自动累加当前付费授权的剩余毫秒数
  const activePaidRemainingMs =
    record.tier !== 'TRIAL' && record.expiresAt > now
      ? Math.max(0, record.expiresAt - now)
      : 0;

  // 若新授权码为同档位或升级且原订阅附加了防爆仓，若新码显式携带则以新码为准，否则同/升档在剩余期可保留或按新码设置
  const nextAntiLiqAddon = Boolean(payload.antiLiqAddon);
  const nextExpiresAt = Math.max(payload.expiresAt, baseExpiresAt) + activePaidRemainingMs;
  const stackedBonusMs = Math.max(0, nextExpiresAt - payload.expiresAt);
  const stackedDaysAdded = Math.floor(activePaidRemainingMs / DAY_MS);

  const updated: PersistedScoutLicenseFile = {
    version: 1,
    machineId: record.machineId,
    tier: spec.tier,
    antiLiqAddon: spec.antiLiqIncluded ? false : nextAntiLiqAddon,
    trialStartedAt: record.trialStartedAt,
    activatedAt: now,
    expiresAt: nextExpiresAt,
    stackedBonusMs,
    lastToken: String(rawLicenseCode).trim(),
    licenseId: payload.licenseId || `LIC-${tokenDigest.slice(0, 8).toUpperCase()}`,
    redeemedDigests: [...record.redeemedDigests, tokenDigest].slice(-50),
    updatedAt: now,
  };

  saveLicenseFileSafe(updated);
  return {
    success: true,
    stackedDaysAdded,
    status: buildStatusFromRecord(updated),
  };
}
