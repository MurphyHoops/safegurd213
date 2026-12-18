import React, { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Crown,
  KeyRound,
  Lock,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Wifi,
  Zap,
} from 'lucide-react';
import { copySignalStore } from '../../src/copySignal/copySignalStore';
import {
  CopySignalPersistedState,
  ExitStrategyMode,
  formatScoutDisplayLabel,
  ScoutAccountConfig,
} from '../../src/copySignal/copySignalTypes';
import {
  BEGINNER_PRESETS,
  ConnectionMode,
  DirectionFilter,
  getBoundLeadTraderDisplay,
  HiddenApiChannelStatusCard,
  LiveBridgeStateData,
  MonitorSnapshotData,
  MonitorTaskStatusData,
  resolveHiddenApiChannelDisplay,
  ScoutProExtraConfig,
  SimEngineReportData,
} from '../ScoutConfigPanel';
import { ScoutLicenseStatusData, ScoutTier } from '../TierAndActivationModal';
import { ReadOnlyApiPoolAccount } from './scoutInfraStorage';
import { ScoutTermTooltip, TermWithTooltip } from './ScoutTermTooltip';
import { DualExchangeWsDiagnosticsBar } from './DualExchangeWsDiagnosticsBar';
import { ScoutRealtimePanoramaPanel } from './ScoutRealtimePanoramaPanel';
import { OkxWhitelistIpAlert } from './OkxWhitelistIpAlert';

export interface ScoutVerifyState {
  testing: boolean;
  ok?: boolean;
  text?: string;
  okxSeenIp?: string | null;
  expectedEgressIp?: string | null;
}

export interface ScoutExecutionZoneProps {
  storeState: CopySignalPersistedState;
  proExtrasMap: Record<string, ScoutProExtraConfig>;
  activeScout: ScoutAccountConfig;
  activeScoutIndex: number;
  activeExtra: ScoutProExtraConfig;
  readOnlyPool: ReadOnlyApiPoolAccount[];
  activeMonitorTask: MonitorTaskStatusData | null;
  monitorSnapshot: MonitorSnapshotData | null;
  activeRunMode: 'SIMULATION' | 'LIVE';
  licenseStatus: ScoutLicenseStatusData | null;
  maxLiveScouts: number;
  maxHiddenReadOnlyScouts: number;
  hiddenApiScoutCount: number;
  antiLiqUnlocked: boolean;
  isGraduating: boolean;
  verifyState?: ScoutVerifyState;
  onSelectScoutId: (scoutId: string) => void;
  onBatchStartSimulation: () => void;
  onPauseAll: () => void;
  onConnectionModeSwitch: (mode: ConnectionMode) => void;
  onSelectPoolAccount: (accountId: string) => void;
  onExchangeSwitch: (ex: 'OKX' | 'BINANCE') => void;
  onRunModeSwitch: (mode: 'SIMULATION' | 'LIVE') => void;
  onApplyPreset: (preset: (typeof BEGINNER_PRESETS)[number]) => void;
  onVerifyConnection: (scout: ScoutAccountConfig) => void;
  onToggleRun: () => void;
  updateActiveScout: (patch: Partial<ScoutAccountConfig>) => void;
  updateActiveExtra: (patch: Partial<ScoutProExtraConfig>) => void;
  onOpenTierModal: (tier?: ScoutTier, antiLiqAddon?: boolean) => void;
  onGoToInfraZone: () => void;
  onGoToSelectionZone: () => void;
  activeLiveSlotsCount?: number;
  onEmergencyCloseAllLive?: () => Promise<void> | void;
  liveBridgeState?: LiveBridgeStateData | null;
  simEngineReport?: SimEngineReportData | null;
  getMarkPrice?: (symbol: string) => number | undefined;
  onShowToast?: (type: 'success' | 'warn' | 'error', text: string) => void;
  onRetrySync?: () => void;
}

export const ScoutExecutionZone: React.FC<ScoutExecutionZoneProps> = ({
  storeState,
  proExtrasMap,
  activeScout,
  activeScoutIndex,
  activeExtra,
  readOnlyPool,
  activeMonitorTask,
  monitorSnapshot,
  activeRunMode,
  licenseStatus,
  maxLiveScouts,
  maxHiddenReadOnlyScouts,
  hiddenApiScoutCount,
  antiLiqUnlocked,
  isGraduating,
  verifyState,
  onSelectScoutId,
  onBatchStartSimulation,
  onPauseAll,
  onConnectionModeSwitch,
  onSelectPoolAccount,
  onExchangeSwitch,
  onRunModeSwitch,
  onApplyPreset,
  onVerifyConnection,
  onToggleRun,
  updateActiveScout,
  updateActiveExtra,
  onOpenTierModal,
  onGoToInfraZone,
  onGoToSelectionZone,
  activeLiveSlotsCount = 0,
  onEmergencyCloseAllLive,
  liveBridgeState = null,
  simEngineReport = null,
  getMarkPrice,
  onShowToast,
  onRetrySync,
}) => {
  const [inlineApiOpen, setInlineApiOpen] = useState(false);
  const [confirmEmergencyClose, setConfirmEmergencyClose] = useState(false);
  const [isEmergencyClosing, setIsEmergencyClosing] = useState(false);

  const { leadTraderId: boundId, leadTraderName: boundName } = getBoundLeadTraderDisplay(
    activeScout,
    activeExtra
  );

  const slotTagPrefix = `SCOUT_${String(activeScoutIndex + 1).padStart(2, '0')}_${(
    activeScout.name || 'SCOUT'
  )
    .replace(/\s+/g, '')
    .slice(0, 10)}`;

  const enabledCount = storeState.scouts.filter((s) => s.enabled).length;
  const hasSavedSubKeys = Boolean(
    activeScout.apiKey.trim() &&
      activeScout.apiSecret.trim() &&
      (activeExtra.uiExchange !== 'OKX' || (activeScout.passphrase || '').trim())
  );

  const publicCooldownSec =
    activeMonitorTask?.rateLimited && activeMonitorTask?.cooldownRemainingMs
      ? Math.ceil(activeMonitorTask.cooldownRemainingMs / 1000)
      : 0;

  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-5 space-y-5 custom-scrollbar">
      {/* 轻量级引导提示条（置于 ③ 区顶部） */}
      <div className="rounded-xl bg-indigo-950/30 border border-indigo-500/35 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 text-indigo-100 font-semibold">
          <Activity size={14} className="text-indigo-400 shrink-0" />
          <span>
            💡 实盘开仓参数（跟单号默认、主账号总控及单人独立设置）已整合至「② 筛选与编排」
          </span>
        </div>
        <button
          type="button"
          onClick={onGoToSelectionZone}
          className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-[11px] font-black text-white shrink-0 cursor-pointer"
        >
          前往 ② 筛选与编排设置 →
        </button>
      </div>

      {/* =================================================================== */}
      {/* 1. 顶部多路侦察兵快速切换 + 批量启停中控栏                              */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 flex-wrap min-w-0">
            <span className="text-xs font-black text-white shrink-0">策略配置槽位：</span>
            {storeState.scouts.map((scout) => {
              const isSelected = scout.id === activeScout.id;
              const ex = proExtrasMap[scout.id];
              const isLive = (ex?.runMode || storeState.globalConfig.runMode) === 'LIVE';
              const { leadTraderName } = getBoundLeadTraderDisplay(scout, ex);
              return (
                <button
                  key={scout.id}
                  type="button"
                  onClick={() => onSelectScoutId(scout.id)}
                  title={
                    leadTraderName
                      ? `${formatScoutDisplayLabel(scout)} · ${leadTraderName}`
                      : formatScoutDisplayLabel(scout)
                  }
                  className={`px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-all ${
                    isSelected
                      ? 'bg-indigo-600/25 border-indigo-400 text-white shadow'
                      : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      scout.enabled ? 'bg-emerald-400 animate-pulse' : 'bg-slate-600'
                    }`}
                  />
                  {scout.remark ? (
                    <span className="inline-flex items-center gap-1">
                      <span className="text-amber-300">{scout.remark}</span>
                      <span className="text-[10px] text-slate-400">{scout.name}</span>
                    </span>
                  ) : (
                    <span>{scout.name}</span>
                  )}
                  <span
                    className={`text-[10px] px-1.5 py-0.2 rounded ${
                      isLive ? 'bg-rose-500/20 text-rose-300' : 'bg-cyan-500/15 text-cyan-300'
                    }`}
                  >
                    {isLive ? '实盘' : '模拟'}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onBatchStartSimulation}
              className="px-3.5 py-1.5 rounded-xl bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-xs font-black text-white flex items-center gap-1.5 shadow cursor-pointer"
              title="将所有已绑定带单员的模拟槽位一键启动（多槽位自动错峰保护）"
            >
              <Play size={13} /> 一键批量启动模拟
            </button>
            <button
              type="button"
              disabled={enabledCount === 0}
              onClick={onPauseAll}
              className="px-3.5 py-1.5 rounded-xl bg-slate-800 hover:bg-rose-600/30 border border-slate-700 hover:border-rose-500/50 text-xs font-bold text-slate-200 flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
            >
              <Pause size={13} /> 全部暂停 ({enabledCount})
            </button>
            {onEmergencyCloseAllLive &&
              (confirmEmergencyClose ? (
                <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-rose-950/90 border border-rose-500/60 text-xs">
                  <span className="text-rose-200 font-bold">
                    确认全平 {activeLiveSlotsCount} 个实盘仓位？
                  </span>
                  <button
                    type="button"
                    disabled={isEmergencyClosing}
                    onClick={async () => {
                      setIsEmergencyClosing(true);
                      try {
                        await onEmergencyCloseAllLive();
                      } finally {
                        setIsEmergencyClosing(false);
                        setConfirmEmergencyClose(false);
                      }
                    }}
                    className="px-2.5 py-0.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-black cursor-pointer disabled:opacity-50"
                  >
                    {isEmergencyClosing ? '全平中...' : '确认全平'}
                  </button>
                  <button
                    type="button"
                    disabled={isEmergencyClosing}
                    onClick={() => setConfirmEmergencyClose(false)}
                    className="px-2 py-0.5 rounded-lg bg-slate-800 text-slate-300 font-bold cursor-pointer"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={activeLiveSlotsCount === 0}
                  onClick={() => setConfirmEmergencyClose(true)}
                  className="px-3.5 py-1.5 rounded-xl bg-rose-950/70 hover:bg-rose-600/80 border border-rose-500/45 text-xs font-black text-rose-200 hover:text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                  title="紧急市价平掉所有活跃实盘跟单仓位（强制只减仓 reduceOnly）"
                >
                  <ShieldAlert size={13} /> 紧急全平实盘 ({activeLiveSlotsCount})
                </button>
              ))}
          </div>
        </div>

        {/* 当前槽位摘要条 */}
        <div className="px-3.5 py-2.5 rounded-xl bg-slate-900/75 border border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 font-black">
              {activeScout.remark ? (
                <>
                  <span className="text-amber-300">{activeScout.remark}</span>
                  <span className="text-[10px] font-bold text-slate-300">{activeScout.name}</span>
                </>
              ) : (
                <span>{activeScout.name}</span>
              )}
            </span>
            <span className="text-slate-300">
              绑定带单员：
              <strong className="text-cyan-300 ml-1">
                {boundName || (boundId ? `ID:${boundId}` : '尚未绑定')}
              </strong>
            </span>
            {!boundId && !activeScout.apiKey.trim() && (
              <button
                type="button"
                onClick={onGoToSelectionZone}
                className="text-[11px] px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-200 font-bold hover:bg-amber-500/30 cursor-pointer"
              >
                前往 ② 选人绑定
              </button>
            )}
          </div>
          <span className="font-mono text-[11px] text-indigo-300">
            隔离标签：{slotTagPrefix}
          </span>
        </div>
      </section>

      {/* =================================================================== */}
      {/* 2. 信号采集通道与实时健康状态                                          */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3">
          <div>
            <h2 className="text-sm font-black text-white flex items-center gap-2">
              <Wifi size={16} className="text-cyan-400" />
              <span>信号采集通道与实时连接状态</span>
              <ScoutTermTooltip text="公开持仓带单员免 API 直连；若对方关闭公开持仓，可切换为小号只读 API 启用官方私有 WebSocket 毫秒级推流" />
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              支持「公开免 API 直连」与「小号只读 API（私有 WebSocket + REST 自动兜底对账）」动态切换。
            </p>
          </div>

          <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-900 border border-slate-800 text-xs">
            <button
              type="button"
              onClick={() => onConnectionModeSwitch('PUBLIC_DIRECT')}
              className={`px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer ${
                activeExtra.connectionMode === 'PUBLIC_DIRECT'
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              公开免 API 直连
            </button>
            <button
              type="button"
              onClick={() => onConnectionModeSwitch('HIDDEN_API')}
              className={`px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer ${
                activeExtra.connectionMode === 'HIDDEN_API'
                  ? 'bg-amber-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              小号只读 API ({hiddenApiScoutCount}/
              {maxHiddenReadOnlyScouts >= 999 ? '∞' : maxHiddenReadOnlyScouts})
            </button>
          </div>
        </div>

        {/* 通道实时状态展示 */}
        {activeExtra.connectionMode === 'PUBLIC_DIRECT' ? (
          <div className="rounded-xl bg-slate-900/80 border border-slate-800 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`px-2.5 py-1 rounded-lg border font-bold ${
                  publicCooldownSec > 0
                    ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                    : activeScout.enabled && activeMonitorTask?.status === 'RUNNING'
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                      : activeMonitorTask?.status === 'ERROR'
                        ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                        : 'bg-slate-800 border-slate-700 text-slate-300'
                }`}
              >
                {publicCooldownSec > 0
                  ? `🟡 触发币安防限流退避冷却中 (${publicCooldownSec}s)`
                  : activeScout.enabled && activeMonitorTask?.status === 'RUNNING'
                    ? '🟢 公开持仓安全轮询在线（全局错峰防限流）'
                    : activeMonitorTask?.status === 'ERROR'
                      ? '🔴 公域采集异常'
                      : '⚪ 公域直连待启动'}
              </span>
              <span className="text-slate-400 font-mono">
                信号源交易所：{activeExtra.uiExchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <select
                value={activeExtra.uiExchange}
                onChange={(e) =>
                  onExchangeSwitch(e.target.value === 'OKX' ? 'OKX' : 'BINANCE')
                }
                className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white"
              >
                <option value="BINANCE">币安 Binance 公域</option>
                <option value="OKX">欧易 OKX 公域</option>
              </select>
              {activeMonitorTask?.lastSuccessAt && (
                <span className="text-[11px] font-mono text-slate-400">
                  最近同步 {new Date(activeMonitorTask.lastSuccessAt).toLocaleTimeString('zh-CN', { hour12: false })}
                </span>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {/* 已从 ① 侦察兵编制同步的小号只读 API 信息 */}
            <div className="p-3.5 rounded-xl bg-amber-950/20 border border-amber-500/35 space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-bold text-amber-300 flex items-center gap-2">
                  <KeyRound size={14} />
                  <TermWithTooltip
                    label="小号只读采集密钥（同步自 ① 侦察兵编制）"
                    term="Private WS + REST"
                    tip="在 ① 账户与基建的「侦察兵编制管理」配置并保存后，此处自动同步无需重复填写；仅需读取权限，严禁开交易/提现权限"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onGoToInfraZone}
                    className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold cursor-pointer"
                  >
                    前往 ① 侦察兵编制配置
                  </button>
                  <button
                    type="button"
                    onClick={() => setInlineApiOpen((prev) => !prev)}
                    className="px-2.5 py-1 rounded-lg bg-amber-600/25 hover:bg-amber-600/40 border border-amber-500/40 text-amber-200 font-bold cursor-pointer"
                  >
                    {inlineApiOpen ? '收起密钥微调框' : '微调密钥'}
                  </button>
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-slate-950/80 border border-slate-800 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold ${
                      activeExtra.uiExchange === 'OKX'
                        ? 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
                        : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                    }`}
                  >
                    {activeExtra.uiExchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                  </span>
                  {hasSavedSubKeys ? (
                    <span className="text-emerald-300 font-semibold">
                      ✅ 已同步 ① 区密钥：
                      <span className="font-mono ml-1 text-slate-200">
                        {activeScout.apiKey.slice(0, 6)}...{activeScout.apiKey.slice(-4)}
                      </span>
                      （可直接启动模拟/实盘，无需重复填写）
                    </span>
                  ) : (
                    <span className="text-amber-300 font-semibold">
                      ⚠️ 「{formatScoutDisplayLabel(activeScout)}」尚未在 ① 区保存只读 API 密钥，请前往 ① 区补全或点击右侧微调
                    </span>
                  )}
                </div>

                {readOnlyPool.length > 0 && (
                  <select
                    value=""
                    onChange={(e) => {
                      if (e.target.value) onSelectPoolAccount(e.target.value);
                    }}
                    className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-[11px] text-slate-300"
                    title="快速导入历史保存的小号密钥"
                  >
                    <option value="">快捷导入历史小号...</option>
                    {readOnlyPool.map((p) => (
                      <option key={p.id} value={p.id}>
                        [{p.exchange}] {p.label} ({p.apiKey.slice(0, 6)}...)
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {inlineApiOpen && (
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 pt-1">
                  <div>
                    <label className="block text-slate-400 mb-1">信号源平台</label>
                    <select
                      value={activeExtra.uiExchange}
                      onChange={(e) =>
                        onExchangeSwitch(e.target.value === 'OKX' ? 'OKX' : 'BINANCE')
                      }
                      className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white"
                    >
                      <option value="OKX">欧易 OKX (Private WS)</option>
                      <option value="BINANCE">币安 Binance (User Data Stream)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-slate-400 mb-1">只读 API Key</label>
                    <input
                      type="text"
                      value={activeScout.apiKey}
                      onChange={(e) => updateActiveScout({ apiKey: e.target.value })}
                      placeholder="填入小号只读 API Key"
                      className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-400 mb-1">只读 Secret Key</label>
                    <input
                      type="password"
                      value={activeScout.apiSecret}
                      onChange={(e) => updateActiveScout({ apiSecret: e.target.value })}
                      placeholder="••••••••••••"
                      className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white"
                    />
                  </div>
                  {activeExtra.uiExchange === 'OKX' && (
                    <div>
                      <label className="block text-amber-300 mb-1">欧易 Passphrase</label>
                      <input
                        type="password"
                        value={activeScout.passphrase || ''}
                        onChange={(e) => updateActiveScout({ passphrase: e.target.value })}
                        placeholder="API 密码"
                        className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-amber-500/40 font-mono text-white"
                      />
                    </div>
                  )}
                </div>
              )}

              {/* 实时私有 WS / REST 状态卡片 */}
              <HiddenApiChannelStatusCard
                task={activeMonitorTask}
                enabled={activeScout.enabled}
                exchange={activeExtra.uiExchange}
              />
            </div>
          </div>
        )}

        <DualExchangeWsDiagnosticsBar
          title="全覆盖实时推送矩阵（主账号 + 全部跟单号 · 币安 / 欧易）"
          defaultExpanded={false}
          showEventsFeed={true}
          focusScoutId={activeScout.id}
          onRetryBackendSync={onRetrySync}
        />

        <ScoutRealtimePanoramaPanel
          scouts={storeState.scouts}
          proExtrasMap={proExtrasMap}
          storeState={storeState}
          monitorSnapshot={monitorSnapshot}
          liveBridgeState={liveBridgeState}
          simEngineReport={simEngineReport}
          getMarkPrice={getMarkPrice}
          onShowToast={onShowToast}
          onRetrySync={onRetrySync}
          onGoToInfraZone={onGoToInfraZone}
        />
      </section>

      {/* =================================================================== */}
      {/* 3. 运行模式（模拟 vs 实盘）、目标下单交易所 & 一键预设包                 */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3">
          <div>
            <h2 className="text-sm font-black text-white flex items-center gap-2">
              <Zap size={16} className="text-amber-400" />
              <span>运行模式与目标下单通道</span>
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              可先用「模拟沙盒」搭配一键预设包验证，跑赢后再单路升级为「实盘正式执行」。
            </p>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <label className="text-slate-400">实盘目标下单所：</label>
            <select
              value={activeScout.targetExchange || 'ACTIVE'}
              onChange={(e) =>
                updateActiveScout({
                  targetExchange: e.target.value as 'ACTIVE' | 'BINANCE' | 'OKX',
                })
              }
              className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-cyan-200 font-bold"
            >
              <option value="ACTIVE">跟随 ① 主平台设置</option>
              <option value="BINANCE">强制下单到币安 Binance</option>
              <option value="OKX">强制下单到欧易 OKX</option>
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => void onRunModeSwitch('SIMULATION')}
            className={`p-4 rounded-2xl border-2 text-left transition-all cursor-pointer flex items-start justify-between gap-3 ${
              activeRunMode === 'SIMULATION'
                ? 'bg-emerald-950/35 border-emerald-500 shadow'
                : 'bg-slate-900/70 border-slate-800 hover:border-slate-600'
            }`}
          >
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-black text-white">🧪 模拟沙盒 (Simulation)</span>
                <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold">
                  0 资金试跑
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-1">
                按真实盘口、Slippage 与手续费双轨对照记账，绝不向主账户下单。
              </p>
            </div>
            <div
              className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                activeRunMode === 'SIMULATION'
                  ? 'border-emerald-400 bg-emerald-500 text-slate-950'
                  : 'border-slate-600'
              }`}
            >
              {activeRunMode === 'SIMULATION' && <Check size={12} strokeWidth={3} />}
            </div>
          </button>

          <button
            type="button"
            disabled={isGraduating}
            onClick={() => void onRunModeSwitch('LIVE')}
            className={`p-4 rounded-2xl border-2 text-left transition-all cursor-pointer flex items-start justify-between gap-3 disabled:opacity-60 ${
              activeRunMode === 'LIVE'
                ? 'bg-rose-950/35 border-rose-500 shadow'
                : 'bg-slate-900/70 border-slate-800 hover:border-slate-600'
            }`}
          >
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-black text-white flex items-center gap-1.5">
                  {maxLiveScouts <= 0 && <Lock size={13} className="text-amber-400" />}
                  🚀 {isGraduating ? '实盘校验中...' : '实盘正式执行 (Live)'}
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded bg-slate-800 text-slate-300 font-mono">
                  席位 {maxLiveScouts >= 999 ? '∞' : maxLiveScouts} 路
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-1">
                使用 ① 区执行主账户真金白银自动跟单，支持独立止盈止损与防爆仓接管。
              </p>
            </div>
            <div
              className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                activeRunMode === 'LIVE'
                  ? 'border-rose-400 bg-rose-500 text-white'
                  : 'border-slate-600'
              }`}
            >
              {activeRunMode === 'LIVE' && <Check size={12} strokeWidth={3} />}
            </div>
          </button>
        </div>

        {/* 新手一键预设包 + 双轨对照开关 */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {BEGINNER_PRESETS.map((preset) => {
            const isActive = activeExtra.activePreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => onApplyPreset(preset)}
                className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                  isActive
                    ? 'bg-indigo-600/20 border-indigo-400 shadow'
                    : 'bg-slate-900/80 border-slate-800 hover:border-slate-600'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-black text-white">{preset.title}</span>
                  <span className="text-[10px] px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/35">
                    {preset.badge}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400 mt-1 leading-relaxed">{preset.desc}</div>
              </button>
            );
          })}
        </div>

        <label className="p-3 rounded-xl bg-slate-900/80 border border-slate-800 flex items-center justify-between gap-3 cursor-pointer text-xs">
          <div>
            <div className="font-bold text-slate-200 flex items-center gap-1.5">
              开启「原版照搬 vs 防爆仓护航」双轨 A/B 模拟对照
              <ScoutTermTooltip text="同一批信号同时对比无保护原版跟单与叠加本系统防爆仓救赎后的回撤与收益差异" />
            </div>
          </div>
          <input
            type="checkbox"
            checked={activeExtra.dualTrackCompareEnabled}
            onChange={(e) =>
              updateActiveExtra({ dualTrackCompareEnabled: e.target.checked })
            }
            className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-cyan-500 shrink-0"
          />
        </label>
      </section>

      {/* =================================================================== */}
      {/* 4. 防爆仓接管参数、出场三选一、过滤与熔断风控                             */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
          <h2 className="text-sm font-black text-white flex items-center gap-2">
            <Sliders size={16} className="text-cyan-400" />
            <span>出场策略、防爆仓接管与信号风控</span>
          </h2>
          <span className="text-[11px] text-slate-400">
            所有信号过滤、防抖、滑点熔断与非对称防爆仓均在后台精准执行
          </span>
        </div>

        {/* 出场模式三选一 */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          {([
            {
              mode: 'STRICT_FOLLOW' as ExitStrategyMode,
              title: '1. 随信号平仓 (Strict Follow)',
              desc: '带单员什么时候平仓，你就完全同步跟着平仓出场。',
            },
            {
              mode: 'RESCUE_ONLY' as ExitStrategyMode,
              title: '2. 自主止盈止损 (Rescue Only)',
              desc: '只借带单员的开仓方向，何时止盈止损全按你主系统规则执行。',
            },
            {
              mode: 'ASYMMETRIC_RESCUE' as ExitStrategyMode,
              title: '3. 混合移动止盈+防爆仓（推荐）',
              desc: '赚钱时跟随锁利；亏到红线立即交由主防爆仓引擎对冲救盘。',
            },
          ]).map((item) => {
            const selected = activeScout.exitStrategy === item.mode;
            return (
              <button
                key={item.mode}
                type="button"
                onClick={() => updateActiveScout({ exitStrategy: item.mode })}
                className={`p-3.5 rounded-xl border-2 text-left transition-all cursor-pointer ${
                  selected
                    ? 'bg-cyan-600/20 border-cyan-400 shadow'
                    : 'bg-slate-900/75 border-slate-800 hover:border-slate-600'
                }`}
              >
                <div className="font-black text-white flex items-center justify-between gap-2">
                  <span>{item.title}</span>
                  {selected && <Check size={14} className="text-cyan-300 shrink-0" />}
                </div>
                <div className="text-[11px] text-slate-400 mt-1 leading-relaxed">{item.desc}</div>
              </button>
            );
          })}
        </div>

        {/* 防爆仓保护红线 */}
        <div
          className={`p-4 rounded-xl border space-y-3 text-xs ${
            antiLiqUnlocked
              ? 'bg-emerald-950/20 border-emerald-500/35'
              : 'bg-amber-950/20 border-amber-500/35'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-black text-white">
              {antiLiqUnlocked ? (
                <ShieldCheck size={16} className="text-emerald-400" />
              ) : (
                <Lock size={16} className="text-amber-400" />
              )}
              <span>防爆仓接管保护开关</span>
              <ScoutTermTooltip text="当跟单仓位原始币价反向亏损（不含杠杆）触及红线时，自动屏蔽带单员割肉指令并移交主防爆仓引擎" />
            </div>

            {antiLiqUnlocked ? (
              <label className="inline-flex items-center gap-2 cursor-pointer px-3 py-1 rounded-lg bg-slate-950/80 border border-slate-800">
                <span className="font-bold text-emerald-300">
                  {activeExtra.antiLiqTakeoverEnabled ? '已开启护航' : '已关闭'}
                </span>
                <input
                  type="checkbox"
                  checked={activeExtra.antiLiqTakeoverEnabled}
                  onChange={(e) =>
                    updateActiveExtra({ antiLiqTakeoverEnabled: e.target.checked })
                  }
                  className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-emerald-500"
                />
              </label>
            ) : (
              <button
                type="button"
                onClick={() =>
                  onOpenTierModal(
                    licenseStatus?.tier === 'INTERMEDIATE' ? 'INTERMEDIATE' : 'BASIC',
                    true
                  )
                }
                className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-black flex items-center gap-1 cursor-pointer"
              >
                <Crown size={12} /> 解锁防爆仓权益
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
            <div className="sm:col-span-4">
              <label className="text-slate-300 mb-1 flex items-center gap-1">
                <span>接管触发浮亏红线 (% · 原始价差)</span>
                <ScoutTermTooltip text="填负数如 -8，按标的真实价格反向变动百分比计算，不乘杠杆倍数" />
              </label>
              <input
                type="number"
                max={-1}
                min={-50}
                step={1}
                disabled={antiLiqUnlocked && !activeExtra.antiLiqTakeoverEnabled}
                value={activeScout.rescueTriggerLossPct}
                onChange={(e) =>
                  updateActiveScout({
                    rescueTriggerLossPct: Math.min(-1, Number(e.target.value) || -8),
                  })
                }
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 font-mono text-white disabled:opacity-50"
              />
            </div>
            <div className="sm:col-span-8 text-[11px] text-slate-300 leading-relaxed">
              {antiLiqUnlocked
                ? '单笔仓位原始价格亏损触及该百分比时，立刻切断带单员割肉权限并由主防爆仓对冲引擎介入救盘。'
                : `当前【${licenseStatus?.tierName || '免费试用版'}】未解锁实盘防爆仓联动（模拟沙盒仍可照常对比防爆仓护航收益）。`}
            </div>
          </div>
        </div>

        {/* 平仓跟随开关（开仓/加仓/老仓规则统一在 ② 区总控配置） */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs items-center">
          <label className="p-3 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 cursor-pointer">
            <span className="font-bold text-slate-200 flex items-center gap-1">
              <span>跟随平仓</span>
              <ScoutTermTooltip text="在混合或严格模式下，带单员平仓时同步减仓/平仓（开仓/加仓/老仓映射规则请在 ② 主账号总控设置）" />
            </span>
            <input
              type="checkbox"
              checked={activeExtra.followClose}
              onChange={(e) => updateActiveExtra({ followClose: e.target.checked })}
              className="w-4 h-4 rounded"
            />
          </label>
          <div className="md:col-span-2 px-3.5 py-2.5 rounded-xl bg-slate-900/60 border border-slate-800/80 text-[11px] text-slate-400 flex flex-wrap items-center justify-between gap-2">
            <span>老仓位处理、加仓策略与滑点/超时熔断已整合至「② 筛选与编排 · 主账号实盘开仓总控」。</span>
            <button
              type="button"
              onClick={onGoToSelectionZone}
              className="text-indigo-300 hover:text-indigo-200 font-bold underline cursor-pointer shrink-0"
            >
              前往调整 →
            </button>
          </div>
        </div>

        {/* 防抖、方向、黑白名单、熔断 */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
          <div>
            <label className="text-slate-400 mb-1 flex items-center gap-1">
              <span>信号防抖延迟 (秒)</span>
              <ScoutTermTooltip text="观察信号稳定数秒后再跟单，拦截带单员秒开秒平试单毛刺" />
            </label>
            <input
              type="number"
              min={0}
              max={60}
              step={1}
              value={activeExtra.debounceSeconds}
              onChange={(e) =>
                updateActiveExtra({
                  debounceSeconds: Math.max(0, Number(e.target.value) || 0),
                })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>

          <div>
            <label className="text-slate-400 mb-1 block">跟单方向过滤</label>
            <select
              value={activeExtra.directionFilter}
              onChange={(e) =>
                updateActiveExtra({ directionFilter: e.target.value as DirectionFilter })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
            >
              <option value="BOTH">双向跟随 (多空都跟)</option>
              <option value="LONG">仅做多 (LONG Only)</option>
              <option value="SHORT">仅做空 (SHORT Only)</option>
            </select>
          </div>

          <div>
            <label className="text-slate-400 mb-1 block">币种白名单 (留空不限)</label>
            <input
              type="text"
              value={activeExtra.symbolAllowlistText}
              onChange={(e) => updateActiveExtra({ symbolAllowlistText: e.target.value })}
              placeholder="如：BTCUSDT,ETHUSDT"
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>

          <div>
            <label className="text-slate-400 mb-1 block">全局屏蔽黑名单</label>
            <input
              type="text"
              value={storeState.globalConfig.symbolBlacklist.join(',')}
              onChange={(e) => {
                const list = e.target.value
                  .split(/[,，\s]+/)
                  .map((s) => s.trim().toUpperCase())
                  .filter(Boolean);
                copySignalStore.updateGlobalConfig({ symbolBlacklist: list });
              }}
              placeholder="如：LUNCUSDT"
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>

          <div>
            <label className="text-slate-400 mb-1 flex items-center gap-1">
              <span>断连超时熔断 (秒)</span>
              <ScoutTermTooltip text="信号源连续掉线超过该秒数时暂停新开仓，存量仓位仍受护盘保护" />
            </label>
            <input
              type="number"
              min={10}
              max={300}
              step={5}
              value={activeExtra.disconnectFuseSeconds}
              onChange={(e) =>
                updateActiveExtra({
                  disconnectFuseSeconds: Math.max(10, Number(e.target.value) || 30),
                })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>

          <div>
            <label className="text-slate-400 mb-1 flex items-center gap-1">
              <span>异常回撤熔断 (%)</span>
              <ScoutTermTooltip text="单路累计净值回撤达到该阈值时自动停跟并告警" />
            </label>
            <input
              type="number"
              min={3}
              max={80}
              step={1}
              value={activeExtra.abnormalDrawdownFusePct}
              onChange={(e) =>
                updateActiveExtra({
                  abnormalDrawdownFusePct: Math.max(3, Number(e.target.value) || 15),
                })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
        </div>

        {/* 沙盒虚拟本金与仿真滑点/手续费 */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs pt-1">
          <div>
            <label className="text-slate-400 mb-1 flex items-center gap-1">
              <span>模拟初始本金 (U)</span>
              <ScoutTermTooltip text="用于沙盒核算该路侦察兵收益率、回撤与毕业资格的虚拟本金（币安默认 10,000U / 欧易默认 5,000U，亦可直接在 ② 区卡片快捷修改）" />
            </label>
            <input
              type="number"
              min={100}
              step={100}
              value={activeExtra.virtualCapitalUsdt}
              onChange={(e) =>
                updateActiveExtra({
                  virtualCapitalUsdt: Math.max(100, Number(e.target.value) || 5000),
                  virtualCapitalCustomized: true,
                })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
          <div>
            <label className="text-slate-400 mb-1 block">沙盒仿真滑点 (%)</label>
            <input
              type="number"
              min={0}
              max={5}
              step={0.05}
              value={activeExtra.simSlippagePct}
              onChange={(e) =>
                updateActiveExtra({ simSlippagePct: Math.max(0, Number(e.target.value) || 0) })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
          <div>
            <label className="text-slate-400 mb-1 block">沙盒仿真 Taker 手续费 (%)</label>
            <input
              type="number"
              min={0}
              max={1}
              step={0.01}
              value={activeExtra.simFeePct}
              onChange={(e) =>
                updateActiveExtra({ simFeePct: Math.max(0, Number(e.target.value) || 0) })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
        </div>
      </section>

      {/* =================================================================== */}
      {/* 6. 单路验证连接与启动/暂停按钮区                                       */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/90 border border-slate-800 p-4 space-y-3">
        {verifyState?.text && (
          <div className="space-y-1.5">
            <div
              className={`px-3.5 py-2.5 rounded-xl border text-xs font-medium flex items-center gap-2 ${
                verifyState.ok
                  ? 'bg-emerald-950/45 border-emerald-500/40 text-emerald-300'
                  : 'bg-rose-950/45 border-rose-500/40 text-rose-300'
              }`}
            >
              {verifyState.ok ? (
                <CheckCircle2 size={15} className="text-emerald-400 shrink-0" />
              ) : (
                <ShieldAlert size={15} className="text-rose-400 shrink-0" />
              )}
              <span>{verifyState.text}</span>
            </div>
            {!verifyState.ok && (
              <OkxWhitelistIpAlert
                errorText={verifyState.text}
                okxSeenIp={verifyState.okxSeenIp}
                expectedEgressIp={verifyState.expectedEgressIp}
                onCopied={(ip) => onShowToast?.('success', `已复制 IP：${ip}`)}
              />
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-slate-400">
            建议先点击「验证连接」确认带单员信号通道畅通，再点右侧启动「{formatScoutDisplayLabel(activeScout)}」。
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={Boolean(verifyState?.testing)}
              onClick={() => onVerifyConnection(activeScout)}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-100 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw size={13} className={verifyState?.testing ? 'animate-spin' : ''} />
              {verifyState?.testing ? '验证中...' : '验证连接'}
            </button>

            <button
              type="button"
              onClick={onToggleRun}
              className={`px-5 py-2 rounded-xl text-xs font-black text-white flex items-center gap-1.5 shadow cursor-pointer ${
                activeScout.enabled
                  ? 'bg-amber-600 hover:bg-amber-500'
                  : 'bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500'
              }`}
            >
              {activeScout.enabled ? (
                <>
                  <Pause size={14} /> 暂停监听
                </>
              ) : (
                <>
                  <Play size={14} /> 启动监听
                </>
              )}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
};

export default ScoutExecutionZone;
