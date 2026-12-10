/**
 * 🎁 [Scout Exchange Referral Configuration Service]
 * services/scoutReferralConfig.ts
 *
 * 欧易 OKX / 币安 Binance 官方返佣邀请链接与邀请码可配置中心：
 * - 读取优先级：本地 scout_referral_config.json > 环境变量 > 安全空值占位（默认 enabled: false）
 * - 支持运行时热更新并自动持久化至 scout_referral_config.json，无需重启服务
 */

import fs from 'fs';
import path from 'path';

export interface ExchangeReferralItem {
  enabled: boolean;        // 是否启用（未填链接和邀请码时默认 false）
  inviteUrl: string;       // 专属注册链接（默认 ""）
  inviteCode: string;      // 专属邀请码（默认 ""）
  benefitText: string;     // 展示给用户的福利文案
}

export interface ScoutReferralConfig {
  okx: ExchangeReferralItem;
  binance: ExchangeReferralItem;
  updatedAt: string;
}

const REFERRAL_CONFIG_FILE = path.join(process.cwd(), 'scout_referral_config.json');

const DEFAULT_OKX_BENEFIT = '新号注册享高比例手续费返现 + 软件折扣/加赠使用时长';
const DEFAULT_BINANCE_BENEFIT = '新号注册享官方合约手续费返佣 + 高级版续期福利';

function sanitizeHttpUrl(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  return '';
}

function sanitizeText(raw: unknown, maxLen = 200): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLen);
}

function normalizeExchangeItem(
  raw: Partial<ExchangeReferralItem> | undefined,
  defaultBenefit: string
): ExchangeReferralItem {
  const inviteUrl = sanitizeHttpUrl(raw?.inviteUrl);
  const inviteCode = sanitizeText(raw?.inviteCode, 64);
  const benefitText = sanitizeText(raw?.benefitText, 240) || defaultBenefit;
  const hasPayload = Boolean(inviteUrl || inviteCode);

  let enabled = false;
  if (typeof raw?.enabled === 'boolean') {
    enabled = raw.enabled && hasPayload;
  } else {
    enabled = hasPayload;
  }

  return {
    enabled,
    inviteUrl,
    inviteCode,
    benefitText,
  };
}

function buildFallbackFromEnv(): ScoutReferralConfig {
  const okxUrl = sanitizeHttpUrl(process.env.SCOUT_OKX_INVITE_URL);
  const okxCode = sanitizeText(process.env.SCOUT_OKX_INVITE_CODE, 64);
  const okxBenefit = sanitizeText(process.env.SCOUT_OKX_BENEFIT_TEXT, 240) || DEFAULT_OKX_BENEFIT;

  const bnUrl = sanitizeHttpUrl(process.env.SCOUT_BINANCE_INVITE_URL);
  const bnCode = sanitizeText(process.env.SCOUT_BINANCE_INVITE_CODE, 64);
  const bnBenefit =
    sanitizeText(process.env.SCOUT_BINANCE_BENEFIT_TEXT, 240) || DEFAULT_BINANCE_BENEFIT;

  return {
    okx: {
      enabled: Boolean(okxUrl || okxCode),
      inviteUrl: okxUrl,
      inviteCode: okxCode,
      benefitText: okxBenefit,
    },
    binance: {
      enabled: Boolean(bnUrl || bnCode),
      inviteUrl: bnUrl,
      inviteCode: bnCode,
      benefitText: bnBenefit,
    },
    updatedAt: new Date(0).toISOString(),
  };
}

export function getReferralConfig(): ScoutReferralConfig {
  const envFallback = buildFallbackFromEnv();

  try {
    if (!fs.existsSync(REFERRAL_CONFIG_FILE)) {
      return envFallback;
    }

    const raw = fs.readFileSync(REFERRAL_CONFIG_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<ScoutReferralConfig>;
    if (!parsed || typeof parsed !== 'object') {
      return envFallback;
    }

    return {
      okx: parsed.okx
        ? normalizeExchangeItem(parsed.okx, DEFAULT_OKX_BENEFIT)
        : envFallback.okx,
      binance: parsed.binance
        ? normalizeExchangeItem(parsed.binance, DEFAULT_BINANCE_BENEFIT)
        : envFallback.binance,
      updatedAt:
        typeof parsed.updatedAt === 'string' && parsed.updatedAt
          ? parsed.updatedAt
          : new Date().toISOString(),
    };
  } catch {
    return envFallback;
  }
}

export interface PartialScoutReferralUpdate {
  okx?: Partial<ExchangeReferralItem>;
  binance?: Partial<ExchangeReferralItem>;
}

function mergeExchangePatch(
  current: ExchangeReferralItem,
  patch: Partial<ExchangeReferralItem> | undefined,
  defaultBenefit: string
): ExchangeReferralItem {
  if (!patch || typeof patch !== 'object') {
    return current;
  }

  const nextInviteUrl =
    patch.inviteUrl !== undefined ? sanitizeHttpUrl(patch.inviteUrl) : current.inviteUrl;
  const nextInviteCode =
    patch.inviteCode !== undefined ? sanitizeText(patch.inviteCode, 64) : current.inviteCode;
  const nextBenefitText =
    patch.benefitText !== undefined
      ? sanitizeText(patch.benefitText, 240) || defaultBenefit
      : current.benefitText || defaultBenefit;

  const hasContent = Boolean(nextInviteUrl || nextInviteCode);

  let nextEnabled: boolean;
  if (patch.enabled === false) {
    nextEnabled = false;
  } else if (patch.enabled === true) {
    nextEnabled = hasContent;
  } else {
    // 若 inviteUrl 或 inviteCode 非空则自动启用；两者皆空则保持 false
    nextEnabled = hasContent;
  }

  return {
    enabled: nextEnabled,
    inviteUrl: nextInviteUrl,
    inviteCode: nextInviteCode,
    benefitText: nextBenefitText,
  };
}

export function updateReferralConfig(
  partialConfig: PartialScoutReferralUpdate
): ScoutReferralConfig {
  const current = getReferralConfig();
  const next: ScoutReferralConfig = {
    okx: mergeExchangePatch(current.okx, partialConfig?.okx, DEFAULT_OKX_BENEFIT),
    binance: mergeExchangePatch(current.binance, partialConfig?.binance, DEFAULT_BINANCE_BENEFIT),
    updatedAt: new Date().toISOString(),
  };

  try {
    const tmpPath = `${REFERRAL_CONFIG_FILE}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), 'utf-8');
    fs.renameSync(tmpPath, REFERRAL_CONFIG_FILE);
  } catch (err) {
    console.error('[ScoutReferralConfig] 写入 scout_referral_config.json 失败:', err);
  }

  return next;
}
