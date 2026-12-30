import React, { useEffect, useState } from 'react';
import { EditableNumberInput } from '../common/EditableNumberInput';
import {
  AlertTriangle,
  ArrowRight,
  Crown,
  RotateCcw,
  Save,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { ENABLE_COMMERCIAL_LIMIT } from '../../config/commercialConfig';
import {
  formatScoutDisplayLabel,
  ScoutAccountConfig,
} from '../../src/copySignal/copySignalTypes';
import { SystemSettings } from '../../types';
import { getBoundLeadTraderDisplay, ScoutProExtraConfig } from '../ScoutConfigPanel';
import { ScoutLicenseStatusData, ScoutTier } from '../TierAndActivationModal';
import {
  formatMainControlSummary,
  formatOpenParamsSummary,
  MainAccountControlConfig,
  sanitizeScoutOpenParams,
  ScoutLeverageMode,
  ScoutOpenParamsConfig,
  ScoutOpenSizingMode,
} from './scoutOpenParamsStorage';
import { ScoutTermTooltip } from './ScoutTermTooltip';
import {
  LeadTraderProfileLink,
  resolveScoutBoundTraderProfileUrl,
} from './LeadTraderProfileLink';

export interface ScoutOpenParamsModalProps {
  isOpen: boolean;
  mode: 'PARAMS_EDIT' | 'LIVE_CONFIRM';
  scout: ScoutAccountConfig | null;
  extra: ScoutProExtraConfig | null;
  globalDefaults: ScoutOpenParamsConfig;
  mainControl: MainAccountControlConfig;
  systemSettings?: SystemSettings;
  licenseStatus: ScoutLicenseStatusData | null;
  antiLiqUnlocked: boolean;
  isSubmitting: boolean;
  onClose: () => void;
  onSaveParams: (scout: ScoutAccountConfig, customParams: ScoutOpenParamsConfig | null) => void;
  onConfirmStartLive: (
    scout: ScoutAccountConfig,
    customParams: ScoutOpenParamsConfig | null
  ) => Promise<boolean> | boolean | void;
  onGoToInfraZone: () => void;
  onOpenTierModal: (tier?: ScoutTier, antiLiqAddon?: boolean) => void;
}

export const ScoutOpenParamsModal: React.FC<ScoutOpenParamsModalProps> = ({
  isOpen,
  mode,
  scout,
  extra,
  globalDefaults,
  mainControl,
  systemSettings,
  licenseStatus,
  antiLiqUnlocked,
  isSubmitting,
  onClose,
  onSaveParams,
  onConfirmStartLive,
  onGoToInfraZone,
  onOpenTierModal,
}) => {
  const [draft, setDraft] = useState<ScoutOpenParamsConfig>(() => ({ ...globalDefaults }));
  const [isCustomMode, setIsCustomMode] = useState<boolean>(false);
  const [resetNotice, setResetNotice] = useState<boolean>(false);

  useEffect(() => {
    if (!isOpen || !scout) return;
    const hasCustom = Boolean(extra?.customOpenParams);
    const initial = hasCustom
      ? sanitizeScoutOpenParams(extra?.customOpenParams, globalDefaults)
      : { ...globalDefaults };
    setDraft(initial);
    setIsCustomMode(hasCustom);
    setResetNotice(false);
  }, [isOpen, scout, extra?.customOpenParams, globalDefaults]);

  if (!isOpen || !scout || !extra) return null;

  const { leadTraderName, leadTraderId } = getBoundLeadTraderDisplay(scout, extra);
  const sourceExchange: 'OKX' | 'BINANCE' =
    extra.boundTrader?.exchange || extra.uiExchange || (scout.exchange === 'OKX' ? 'OKX' : 'BINANCE');

  const targetExecExchange: 'BINANCE' | 'OKX' =
    scout.targetExchange === 'BINANCE' || scout.targetExchange === 'OKX'
      ? scout.targetExchange
      : systemSettings?.activeExchange === 'OKX'
        ? 'OKX'
        : 'BINANCE';

  const hasBinanceExecApi = Boolean(
    systemSettings?.binanceApiKey?.trim() && systemSettings?.binanceApiSecret?.trim()
  );
  const hasOkxExecApi = Boolean(
    systemSettings?.okxApiKey?.trim() &&
      systemSettings?.okxApiSecret?.trim() &&
      systemSettings?.okxPassphrase?.trim()
  );
  const hasTargetExecApi =
    targetExecExchange === 'OKX' ? hasOkxExecApi : hasBinanceExecApi;
  const targetExecExchangeLabel =
    targetExecExchange === 'OKX' ? '欧易 OKX' : '币安 Binance';

  const antiLiqActive = Boolean(
    (!ENABLE_COMMERCIAL_LIMIT || antiLiqUnlocked) && extra.antiLiqTakeoverEnabled
  );
  const maxLiveScouts = !ENABLE_COMMERCIAL_LIMIT ? 999 : (licenseStatus?.maxLiveScouts ?? 0);
  const licenseBlocked =
    ENABLE_COMMERCIAL_LIMIT &&
    mode === 'LIVE_CONFIRM' &&
    (Boolean(licenseStatus?.isExpired) || maxLiveScouts <= 0);
  const canStartLive = mode === 'LIVE_CONFIRM' && hasTargetExecApi && !licenseBlocked && !isSubmitting;

  const updateDraft = (patch: Partial<ScoutOpenParamsConfig>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setIsCustomMode(true);
    setResetNotice(false);
  };

  const handleResetToGlobal = () => {
    setDraft({ ...globalDefaults });
    setIsCustomMode(false);
    setResetNotice(true);
  };

  const handleSaveOnly = () => {
    const clean = sanitizeScoutOpenParams(draft, globalDefaults);
    onSaveParams(scout, isCustomMode ? clean : null);
    onClose();
  };

  const handleConfirmLive = async () => {
    if (!canStartLive) return;
    const clean = sanitizeScoutOpenParams(draft, globalDefaults);
    const ok = await onConfirmStartLive(scout, isCustomMode ? clean : null);
    if (ok !== false) {
      onClose();
    }
  };

  return (
    <div
      className="fixed inset-0 z-[10060] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 animate-in fade-in duration-150"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-full max-w-2xl bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-5 py-3.5 bg-slate-950 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className={`px-2 py-0.5 rounded-md text-[11px] font-black border ${
                  mode === 'LIVE_CONFIRM'
                    ? 'bg-rose-500/20 border-rose-500/45 text-rose-300'
                    : 'bg-indigo-500/20 border-indigo-400/45 text-indigo-200'
                }`}
              >
                {mode === 'LIVE_CONFIRM' ? '💰 实盘跟单确认与参数微调' : '⚙️ 单人独立开仓参数'}
              </span>
              <h3 className="text-sm sm:text-base font-black text-white flex items-center gap-1.5 min-w-0 flex-wrap">
                <span className="shrink-0">{formatScoutDisplayLabel(scout)} ·</span>
                <LeadTraderProfileLink
                  label={leadTraderName || (leadTraderId ? `ID:${leadTraderId}` : '已绑定信号源')}
                  url={resolveScoutBoundTraderProfileUrl(scout, extra)}
                  className="text-cyan-200 max-w-[260px]"
                  iconSize={12}
                />
              </h3>
              <span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300 font-mono font-bold">
                {sourceExchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-1">
              {isCustomMode
                ? '当前状态：已自定义独立开仓参数（仅对该带单员生效）'
                : '当前状态：沿用「② 筛选与编排」全局默认开仓参数'}
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white cursor-pointer shrink-0"
            title="关闭"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 custom-scrollbar text-xs">
          {/* 1 区执行 API 安全校验拦截提示 */}
          {mode === 'LIVE_CONFIRM' && !hasTargetExecApi && (
            <div className="p-3.5 rounded-xl bg-rose-950/60 border border-rose-500/55 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 text-rose-200 min-w-0 flex-1">
                <ShieldAlert size={18} className="text-rose-400 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-black text-rose-100">
                    ⛔ 实盘安全拦截：尚未配置「{targetExecExchangeLabel}」执行主账户 API
                  </div>
                  <div className="text-[11px] text-rose-200/90 leading-relaxed">
                    启动实盘跟单前必须先在「① 账户与基建」完成 {targetExecExchangeLabel} 主账户合约交易 API 配置。
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onGoToInfraZone();
                }}
                className="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-black flex items-center gap-1.5 cursor-pointer shrink-0 shadow"
              >
                前往 ① 账户与基建配置 <ArrowRight size={13} />
              </button>
            </div>
          )}

          {/* 授权到期或无实盘席位提示 */}
          {mode === 'LIVE_CONFIRM' && hasTargetExecApi && licenseBlocked && (
            <div className="p-3.5 rounded-xl bg-amber-950/60 border border-amber-500/50 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 text-amber-200 min-w-0 flex-1">
                <Crown size={18} className="text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-black text-amber-100">
                    {licenseStatus?.isExpired
                      ? '当前授权已到期，无法启动实盘跟单'
                      : `当前【${licenseStatus?.tierName || '免费试用版'}】实盘席位为 ${maxLiveScouts} 路`}
                  </div>
                  <div className="text-[11px] text-amber-200/90">
                    请先续费或升级授权版本解锁实盘跟单席位（模拟跟单仍可无限次试跑）。
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenTierModal(maxLiveScouts <= 0 ? 'BASIC' : 'ADVANCED', false);
                }}
                className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-black cursor-pointer shrink-0"
              >
                ⚡ 升级/激活实盘席位
              </button>
            </div>
          )}

          {/* 参数来源切换栏 + 恢复全局默认 */}
          <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-slate-950/80 border border-slate-800">
            <div className="flex items-center gap-2">
              <Settings2 size={14} className="text-cyan-400" />
              <span className="font-bold text-slate-200">开仓参数来源：</span>
              <span
                className={`px-2 py-0.5 rounded text-[11px] font-black ${
                  isCustomMode
                    ? 'bg-amber-500/20 border border-amber-500/45 text-amber-300'
                    : 'bg-cyan-500/15 border border-cyan-500/35 text-cyan-300'
                }`}
              >
                {isCustomMode ? '已自定义 (仅当前带单员)' : '沿用全局默认'}
              </span>
            </div>

            <button
              type="button"
              onClick={handleResetToGlobal}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <RotateCcw size={12} /> 恢复为全局默认
            </button>
          </div>

          {resetNotice && (
            <div className="px-3 py-2 rounded-xl bg-cyan-950/40 border border-cyan-500/40 text-cyan-200 text-[11px] font-semibold">
              已还原为 2 区「跟单号实盘开仓设置」参数，点击下方按钮保存后该带单员将显示「沿用全局」。
            </div>
          )}

          {/* 4 项独立开仓参数表单 */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 p-4 rounded-xl bg-slate-950/60 border border-slate-800">
            {/* 1. 跟单金额方式 */}
            <div>
              <label className="text-slate-300 font-bold mb-1.5 flex items-center gap-1">
                <span>跟单金额方式</span>
                <ScoutTermTooltip text="固定保证金按每笔固定 USDT 下单；按带单员仓位比例跟随则按倍率缩放" />
              </label>
              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-900 border border-slate-800 mb-2">
                <button
                  type="button"
                  onClick={() => updateDraft({ sizingMode: 'FIXED_NOTIONAL' as ScoutOpenSizingMode })}
                  className={`py-1.5 rounded-lg font-bold cursor-pointer transition-colors ${
                    draft.sizingMode === 'FIXED_NOTIONAL'
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  固定保证金 (USDT)
                </button>
                <button
                  type="button"
                  onClick={() => updateDraft({ sizingMode: 'PROPORTIONAL' as ScoutOpenSizingMode })}
                  className={`py-1.5 rounded-lg font-bold cursor-pointer transition-colors ${
                    draft.sizingMode === 'PROPORTIONAL'
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  按比例跟随
                </button>
              </div>

              {draft.sizingMode === 'FIXED_NOTIONAL' ? (
                <div className="flex items-center gap-2">
                  <EditableNumberInput
                    min={5}
                    max={100000}
                    step={5}
                    fallbackValue={20}
                    value={draft.fixedMarginUsdt}
                    onValueChange={(v) =>
                      updateDraft({
                        fixedMarginUsdt: Math.max(5, v),
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
                  />
                  <span className="text-slate-400 font-mono shrink-0">USDT</span>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <EditableNumberInput
                    min={0.05}
                    max={20}
                    step={0.1}
                    fallbackValue={1}
                    value={draft.sizeRatio}
                    onValueChange={(v) =>
                      updateDraft({
                        sizeRatio: Math.max(0.05, v),
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
                  />
                  <span className="text-slate-400 font-mono shrink-0">x 倍率</span>
                </div>
              )}
            </div>

            {/* 2. 杠杆控制 */}
            <div>
              <label className="text-slate-300 font-bold mb-1.5 flex items-center gap-1">
                <span>杠杆控制</span>
                <ScoutTermTooltip text="可选择跟随带单员杠杆或强制锁定固定杠杆倍数（所有盈亏%与止盈止损一律按真实币价变动%计算，不乘杠杆）" />
              </label>
              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-900 border border-slate-800 mb-2">
                <button
                  type="button"
                  onClick={() => updateDraft({ leverageMode: 'FOLLOW_TRADER' as ScoutLeverageMode })}
                  className={`py-1.5 rounded-lg font-bold cursor-pointer transition-colors ${
                    draft.leverageMode === 'FOLLOW_TRADER'
                      ? 'bg-cyan-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  跟随带单员
                </button>
                <button
                  type="button"
                  onClick={() => updateDraft({ leverageMode: 'FIXED' as ScoutLeverageMode })}
                  className={`py-1.5 rounded-lg font-bold cursor-pointer transition-colors ${
                    draft.leverageMode === 'FIXED'
                      ? 'bg-cyan-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  强制锁定固定杠杆
                </button>
              </div>

              <div className="flex items-center gap-2">
                <EditableNumberInput
                  min={1}
                  max={125}
                  step={1}
                  integer
                  fallbackValue={10}
                  disabled={draft.leverageMode === 'FOLLOW_TRADER'}
                  value={draft.leverage}
                  onValueChange={(v) =>
                    updateDraft({
                      leverage: Math.min(125, Math.max(1, v)),
                    })
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-cyan-300 font-bold disabled:opacity-50"
                />
                <span className="text-slate-400 font-mono shrink-0">
                  {draft.leverageMode === 'FOLLOW_TRADER' ? '跟随' : 'x 杠杆'}
                </span>
              </div>
            </div>

            {/* 3. 单人预算上限 (USDT) */}
            <div>
              <label className="text-slate-300 font-bold mb-1.5 flex items-center gap-1">
                <span>单人预算上限 (USDT)</span>
                <ScoutTermTooltip text="限制该带单员最多同时占用的总保证金规模，达到上限后只跟平仓、不开新仓" />
              </label>
              <div className="flex items-center gap-2">
                <EditableNumberInput
                  min={10}
                  max={500000}
                  step={50}
                  fallbackValue={300}
                  value={draft.maxTotalCapitalUsdt}
                  onValueChange={(v) =>
                    updateDraft({
                      maxTotalCapitalUsdt: Math.max(10, v),
                    })
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
                />
                <span className="text-slate-400 font-mono shrink-0">USDT</span>
              </div>
            </div>

            {/* 4. 单人最大同时持仓币种数 */}
            <div>
              <label className="text-slate-300 font-bold mb-1.5 flex items-center gap-1">
                <span>单人最大同时持仓币种数</span>
                <ScoutTermTooltip text="限制单个带单员最多同时持有的币种数量，防止极端行情并发满仓踩踏" />
              </label>
              <div className="flex items-center gap-2">
                <EditableNumberInput
                  min={1}
                  max={50}
                  step={1}
                  integer
                  fallbackValue={3}
                  value={draft.maxConcurrentPositions}
                  onValueChange={(v) =>
                    updateDraft({
                      maxConcurrentPositions: Math.min(50, Math.max(1, v)),
                    })
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
                />
                <span className="text-slate-400 font-mono shrink-0">币种</span>
              </div>
            </div>
          </div>

          {/* 实盘确认模式专属：本次实盘核心参数摘要（含主账号总控与防爆仓接管状态） */}
          {mode === 'LIVE_CONFIRM' && (
            <div className="p-4 rounded-xl bg-slate-950/90 border border-emerald-500/35 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="font-black text-emerald-300 flex items-center gap-1.5">
                  <ShieldCheck size={15} />
                  <span>本次实盘核心参数摘要</span>
                </div>
                <span className="text-[11px] font-mono text-cyan-300">
                  执行主平台：{targetExecExchangeLabel}
                </span>
              </div>

              <div className="text-[11px] text-slate-200 font-mono bg-slate-900/90 border border-slate-800 rounded-lg px-3 py-2 space-y-1">
                <div>单人策略：{formatOpenParamsSummary(draft)}</div>
                <div className="text-cyan-300">
                  主账号总控：{formatMainControlSummary(mainControl)} ·{' '}
                  {mainControl.orderType === 'LIMIT' ? '限价单' : '市价单'} ·{' '}
                  {mainControl.marginMode === 'ISOLATED' ? '逐仓' : '全仓'} · 双向持仓(Hedge)
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="text-slate-300">
                  防爆仓接管状态：
                  {antiLiqActive ? (
                    <strong className="text-emerald-300 ml-1">
                      🛡️ 已开启护航（价格反向浮亏触及 {scout.rescueTriggerLossPct}% 自动移交主防爆仓引擎）
                    </strong>
                  ) : (
                    <strong className="text-amber-300 ml-1">
                      ⚠️ {antiLiqUnlocked ? '已在 ③ 区关闭护航' : '当前授权未解锁防爆仓'}（按基础止盈止损执行）
                    </strong>
                  )}
                </span>
              </div>
              <div className="text-[10.5px] text-slate-400 flex items-center gap-1.5">
                <AlertTriangle size={12} className="text-amber-400 shrink-0" />
                <span>
                  实盘将使用 ① 区「{targetExecExchangeLabel}」执行主账户真实保证金自动跟单；止盈/平仓与防爆仓阈值仍读取 ③ 区策略设定。
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-slate-950 border-t border-slate-800 flex flex-wrap items-center justify-end gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-300 cursor-pointer"
          >
            取消
          </button>

          {mode === 'PARAMS_EDIT' ? (
            <button
              type="button"
              onClick={handleSaveOnly}
              className="px-5 py-2 rounded-xl bg-gradient-to-r from-indigo-600 to-cyan-600 hover:from-indigo-500 hover:to-cyan-500 text-xs font-black text-white flex items-center gap-1.5 shadow cursor-pointer"
            >
              <Save size={14} /> 保存独立开仓参数
            </button>
          ) : (
            <button
              type="button"
              disabled={!canStartLive}
              onClick={() => void handleConfirmLive()}
              className="px-5 py-2 rounded-xl bg-gradient-to-r from-rose-600 to-amber-600 hover:from-rose-500 hover:to-amber-500 text-xs font-black text-white flex items-center gap-1.5 shadow cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              🚀 {isSubmitting ? '正在校验启动实盘...' : '确认启动实盘'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default ScoutOpenParamsModal;
